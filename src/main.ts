#!/usr/bin/env node
/**
 * Daemon entrypoint.
 *   orchestrator [--repo <path>] [--config orchestrator.yaml] [--reap-on-exit] [--mode m] [--default-mode m] [--default-confirm-profile on|off] [--set key=value]...
 * SIGTERM/SIGINT: graceful stop (agents keep running for adoption) unless --reap-on-exit.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ApiServer, isLoopbackBind } from './agent/server.js';
import { SlotValidator } from './brief/template.js';
import { checkCommandForTask, type Config, loadConfig, redactedStore, remoteAccessError, remoteVerifierError, storeConfigError, storeSchemaOf, storeUrlSource, urlSecrets } from './config.js';
import { FileGraphSource, StoreGraphSource } from './graph/source.js';
import type { Logger } from './loop/core.js';
import { Orchestrator } from './loop/orchestrator.js';
import { registerOperatorRoutes } from './operator/routes.js';
import { authEnabled, tokensFromEnv } from './agent/auth.js';
import { ClaudeCodeRunner } from './runner/claude-code.js';
import { CodexRunner } from './runner/codex.js';
import { DEFAULT_CODEX_COMMAND, DEFAULT_OPENCODE_COMMAND } from './runner/command.js';
import { MultiRunner } from './runner/multi.js';
import { OpenCodeRunner } from './runner/opencode.js';
import { composeAllowedTools } from './toolchain/tools.js';
import { openStore, type OpenedStore, otherSchemasWarning } from './state/open.js';
import { RemoteVerifierBackend } from './verify/remote.js';
import { GitVerifierBackend } from './verify/verifier.js';
import { chooseRunId, CONFIG_FILE, DAEMON_PID, ensureRunDir, repoRunId, type RunIdChoice, runIdInputOf, runIdWarning, type ShutdownCaller, readRepoConfigRaw, resolveFileConfig, resolveRepoPath, resolveRunConfig, type ResolveOptions, trackedInRepo, writeConfigJson, writeDaemonJson, writeExitRecord, type ExitRecord, exitStoreFields } from './runs/runDir.js';
import { databaseVariablesIn, postgresInputsWithoutKind, setEnvPolicy, setStoreWithholding,storeWithholding, storeWithholdingFor, withholdStoreUrl } from './runs/childEnv.js';
import { applyOverridePatch, configSummary, type Overrides, parseSetFlags, readOverrides, reportOf, type Resolved, resolveLayers, stuckPairProblem } from './runs/resolve.js';
import { digestOf } from './operator/routes.js';
import { readDestination, selectDestination, modeForDestination } from './runs/destination.js';
import { runIdOf, setRunId } from './state/store.js';
import { randomUUID } from 'node:crypto';
import { git, revParse } from './workspace/git.js';
import { GitWorkspace } from './workspace/git-workspace.js';
import { isEntrypoint } from './entry.js';
import { logFormatOf, makeStderrLogger } from './log.js';
import { realpathSync } from 'node:fs';

/** Strings never written to a log line: the database password, in every form it may be printed in. */
const secrets = new Set<string>();

/** Register a database URL's password for scrubbing. See specs/state-backend "Database URL redaction". */
export function scrubSecretsOf(url: string | undefined): void {
  for (const p of urlSecrets(url)) {
    secrets.add(p);
    secrets.add(encodeURIComponent(p));
    secrets.add(JSON.stringify(p).slice(1, -1));
  }
}

export function scrub(line: string): string {
  let out = line;
  for (const s of secrets) if (s) out = out.split(s).join('***');
  return out;
}

/** Text by default; one JSON object per line with ORCH_LOG_FORMAT=json. Every line is scrubbed of the database password. */
export const stderrLogger: Logger = makeStderrLogger(logFormatOf(), (line) => process.stderr.write(scrub(line)));

/** How long a signalled shutdown may wait for the in-flight tick and verifier job before exiting anyway. */
const SHUTDOWN_GRACE_MS = 8_000;
/**
 * How long, from the signal, a shutdown waits for the API requests already dispatched to be answered before it cuts
 * them. Inside SHUTDOWN_GRACE_MS, so the store's close still has time. See specs/operator-control "Container mode: in-flight requests drained".
 */
const SHUTDOWN_DRAIN_MS = 5_000;

export const USAGE = `orchestrator: the daemon.

  orchestrator [--repo <path>] [--config orchestrator.yaml] [--reap-on-exit] [--mode spawn|pull|mixed] [--default-mode spawn|pull|mixed] [--default-confirm-profile on|off] [--set key=value]...

With --repo (or inside a repository), run data lives under ORCH_HOME
(~/.orchestrator) keyed by the repository path, and <repo>/orchestrator.yaml is
read when present. With --config, the file's dataDir and graphPath are used.

No file is needed: the check command, the integration branch, and the tools
agents may run are detected from the repository root, and every value records
where it came from (argument, file, pinned, detected, default) in
<runDir>/config.json and in status. --set key=value stores a durable override
for the run before resolving; keys: checkCommand, integrationBranch (start-only),
capacity, allowedTools (a JSON array, or one rule per flag), runnerCommand,
runnerKind (claude-code or codex), model and effort (bound to the kind in
force), and the per-kind keys claude.model, claude.effort, claude.commit,
codex.model, codex.effort, codex.sandbox, codex.commit, codex.command,
codex.networkAccess (exactly true or false; applies to launches spawned or
claimed after the change), and the limits budgets.maxLaunchMs, health.stuckAfterMs and health.stuckFailAfterMs
(milliseconds as decimal digits; 0 disables the limit; with both stuck limits
above 0, health.stuckFailAfterMs must be above health.stuckAfterMs), and
profileEquivalence (the complete provider profile equivalence policy as one JSON
object; it replaces runner.profileEquivalence whole and is off by default). An
unknown key or a bad value is a usage error (exit 2). While checkCommand is
unresolved, submitted work is held until it is set (orchestrator-ctl config).

Runs one orchestration for one repository: loads the graph file, launches
agents up to capacity, verifies and publishes their work, and serves the agent
and operator APIs on loopback. SIGTERM stops it gracefully; agents keep running
and are adopted on the next start unless --reap-on-exit is set. Start or resume
with orchestrator-ctl run and runner.destination. The deprecated --mode selects
a legacy scheduler policy. --default-mode applies only when neither the store nor
orchestrator.yaml chose one. --default-confirm-profile on|off sets the run's
profile hold (runner.confirmProfile) only when the store holds no choice and
orchestrator.yaml states none; a value in the file overwrites the stored choice
at every start. The daemon exits on its own after daemon.idleExitMs
of quiet and records why in daemon.json; start revives it.
`;

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: 'string', short: 'c' },
      repo: { type: 'string' },
      'reap-on-exit': { type: 'boolean', default: false },
      mode: { type: 'string' },
      'await-destination': { type: 'boolean' },
      'default-mode': { type: 'string' },
      'default-confirm-profile': { type: 'string' },
      set: { type: 'string', multiple: true },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const holdDefault = values['default-confirm-profile'];
  if (holdDefault !== undefined && holdDefault !== 'on' && holdDefault !== 'off') {
    throw new Error(`--default-confirm-profile must be on or off, not ${holdDefault}`);
  }
  let flags: Overrides;
  try {
    flags = parseSetFlags(values.set ?? []);
  } catch (err) {
    // The usage text first and the refusal last: a caller that reads the tail of the log sees the refusal whole.
    process.stderr.write(`${USAGE}\n${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
  let runId: string | undefined;
  let fileSetsMode = false;
  let dataDir: string;
  let resolveWith: (opts: ResolveOptions) => Promise<Resolved>;
  // The store block comes from the file and the environment, before the store (and its override document) is open.
  let early: Config;
  // A Postgres run needs its id before the store opens: the lock and the rows are keyed by it. See specs/state-backend "Run id per deployment".
  let choice: RunIdChoice | undefined;
  let configFile: string;
  let fileRaw: Record<string, unknown> | undefined;
  if (values.config) {
    const file = values.config;
    configFile = path.resolve(file);
    early = await loadConfig(file);
    fileRaw = rawConfig(file);
    dataDir = early.dataDir;
    fileSetsMode = rawRunnerMode(file) !== undefined;
    resolveWith = (opts) => resolveFileConfig(file, opts);
    if (early.store.kind === 'postgres') choice = runIdOrExit(() => chooseRunId(runIdInputOf(early, realpathOr(early.repoPath))));
  } else {
    const repo = await resolveRepoPath({ repo: values.repo });
    configFile = path.join(repo, CONFIG_FILE);
    fileRaw = readRepoConfigRaw(repo);
    // The run directory follows the run id (the path hash for SQLite, as always).
    choice = runIdOrExit(() => repoRunId(repo));
    ensureRunDir(repo);
    early = (await resolveRunConfig(repo, process.env, { detect: false })).config;
    dataDir = early.dataDir;
    fileSetsMode = (fileRaw?.['runner'] as { mode?: unknown } | undefined)?.mode !== undefined;
    resolveWith = (opts) => resolveRunConfig(repo, process.env, opts);
  }
  runId = choice?.runId;
  const runIdWarn = choice ? runIdWarning(early.store.kind, choice) : undefined;
  if (runIdWarn) stderrLogger.warn(runIdWarn, { runId });
  await mkdir(dataDir, { recursive: true });
  scrubSecretsOf(early.store.url);
  // No child gets the store's connection: not by DATABASE_URL, not by any variable holding the URL. See specs/state-backend "No store URL in child environments".
  withholdStoreUrl(early.store.url);
  // A store URL written in a tracked config file would be checked out into every worktree.
  if (storeUrlSource(early, fileRaw) === 'file' && trackedInRepo(early.repoPath, configFile)) {
    const msg = `${configFile} sets store.url and is tracked by git, so every worktree would carry the database URL: set DATABASE_URL instead, or keep the file untracked`;
    stderrLogger.error('store configuration refused', { error: msg });
    throw new Error(msg);
  }
  // Startup refuses a store block that cannot work: no URL, or a lease without the margin above the flush deadline. See specs/state-backend "Lease margin above the flush deadline".
  const storeError = storeConfigError(early);
  if (storeError) {
    stderrLogger.error('store configuration refused', { error: storeError, leaseTtlMs: early.leaseTtlMs, flushDeadlineMs: early.store.flushDeadlineMs });
    throw new Error(storeError);
  }
  let opened: OpenedStore;
  /** Set once a shutdown begins: writes the exit record for a journal that turns fatal before the close returns. */
  let fatalDuringShutdown: ((unflushedBatches: number) => void) | undefined;
  try {
    opened = await openStore({
      store: early.store,
      dataDir,
      runId: runId ?? '',
      // A journal that cannot flush exits non-zero: the deadline passed, or the run lock was lost. See specs/state-backend "Fatal flush".
      onFatal: (info) => {
        stderrLogger.error('store fatal: exiting', { reason: info.reason, unflushedBatches: info.unflushedBatches, ...(info.error !== undefined ? { error: String(info.error) } : {}) });
        // A shutdown already under way still leaves its exit record, with the batches lost; otherwise it is a crash.
        fatalDuringShutdown?.(info.unflushedBatches);
        process.exit(1);
      },
      log: stderrLogger,
    });
  } catch (err) {
    stderrLogger.error('could not open the store', {
      kind: early.store.kind,
      url: redactedStore(early.store).url,
      ...(early.store.kind === 'postgres' ? { schema: storeSchemaOf(early.store) } : {}),
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
  const store = opened.store;
  stderrLogger.info('store opened', {
    kind: opened.kind,
    ...(opened.kind === 'postgres' ? { url: redactedStore(early.store).url, schema: storeSchemaOf(early.store), runId, backendPid: opened.sink?.backendPid } : {}),
  });
  if (opened.otherSchemas) {
    // An empty run while other schemas hold orchestrator tables: the first start of a run only, since this start writes rows. See specs/state-backend "Empty run beside tables in another schema".
    const schema = storeSchemaOf(early.store);
    const message = otherSchemasWarning(schema, opened.otherSchemas, runId ?? '');
    stderrLogger.warn(message, { schema, otherSchemas: opened.otherSchemas, runId });
    store.appendEvent({ kind: 'config.warning', payload: { code: 'tablesInOtherSchema', message, schemas: opened.otherSchemas } }, Date.now());
  }
  // Children get the database variables back only on a SQLite store; a Postgres input without store.kind keeps them withheld. See specs/state-backend "Withholding follows the store".
  const postgresInputs = postgresInputsWithoutKind(fileRaw, process.env);
  setStoreWithholding(storeWithholdingFor(opened.kind, postgresInputs));
  if (opened.kind === 'sqlite' && postgresInputs.length > 0) {
    // Withheld by value too: the SQLite store block never reads DATABASE_URL, so nothing else registers it.
    withholdStoreUrl(process.env['DATABASE_URL']);
    const message = postgresInputsWarning(postgresInputs);
    stderrLogger.warn(message, { inputs: postgresInputs });
    store.appendEvent({ kind: 'config.warning', payload: { code: 'postgresInputsUnderSqlite', message, inputs: postgresInputs } }, Date.now());
  }
  const databaseNames = databaseVariablesIn(process.env);
  if (databaseNames.length > 0) stderrLogger.info('database variables for children', { withholds: storeWithholding(), storeKind: opened.kind, names: databaseNames });
  // The run id names this run in tracker comments; by repository under a run directory, otherwise once per store.
  if (runId) setRunId(store, runId);
  else if (!runIdOf(store)) setRunId(store, randomUUID().slice(0, 16));
  const destination = readDestination(store);
  const heldAtBoot = store.listLaunches({ status: ['preparing', 'claimable', 'launching', 'live'] }).length > 0;
  // Existing workers need recovery and their lease endpoints even if the caller
  // requesting a restart chooses a conflicting destination or abandons setup.
  const deferScheduler = values['await-destination'] && !heldAtBoot;
  if (early.runner.destination && values.mode && modeForDestination(early.runner.destination) !== values.mode) throw new Error('runner mode conflicts with the configured destination');
  if (destination && values.mode && modeForDestination(destination.value) !== values.mode) throw new Error('runner mode conflicts with the persisted run destination');
  if (values.mode) {
    if (!['spawn', 'pull', 'mixed'].includes(values.mode)) throw new Error(`--mode must be spawn, pull, or mixed, not ${values.mode}`);
    const priorMode = store.getKv('runner.mode') ?? early.runner.mode;
    if ((early.runner.access === 'remote' && values.mode !== 'pull') ||
        (values.mode !== priorMode && heldAtBoot)) {
      await opened.close();
      throw new Error('Cannot switch this run to the requested mode at startup. Resume its existing workers or choose a separate run.');
    }
    store.setKv('runner.mode', values.mode);
  } else if (values['default-mode']) {
    // The plugin's default: adopted only when nothing chose a mode before. See specs/operator-control "Daemon lifecycle and discovery".
    const mode = values['default-mode'];
    if (!['spawn', 'pull', 'mixed'].includes(mode)) throw new Error(`--default-mode must be spawn, pull, or mixed, not ${mode}`);
    if (!store.getKv('runner.mode') && !fileSetsMode && !early.runner.destination && !heldAtBoot && !store.getSnapshot()) store.setKv('runner.mode', mode);
  }
  // The profile hold belongs to the run: a value in the file overwrites the stored choice at every start; the default is adopted only when nothing chose. See specs/operator-control "Profile hold default for a spawned daemon".
  const fileConfirmProfile = (fileRaw?.['runner'] as { confirmProfile?: unknown } | undefined)?.confirmProfile;
  if (typeof fileConfirmProfile === 'boolean') {
    store.setKv('runner.confirmProfile', fileConfirmProfile ? 'on' : 'off');
  } else if (holdDefault !== undefined && !store.getKv('runner.confirmProfile')) {
    store.setKv('runner.confirmProfile', holdDefault);
  }

  // Arguments are durable overrides: merged over the store's document for resolution and persisted once the start is accepted, so a restart without flags keeps them and a refused start leaves nothing behind. See specs/toolchain-discovery "Resolution order and provenance".
  // The flat model and effort bind to the kind in force once the flags apply. See specs/toolchain-discovery "Runtime overrides and start-only keys".
  const current = readOverrides(store);
  const pinned = store.getKv('integrationBranch') || undefined;
  const first = await resolveWith({ overrides: current, pinned });
  const patched = applyOverridePatch(first.inputs, current, flags);
  if (!patched.ok) {
    await opened.close();
    process.stderr.write(`${USAGE}\n--set ${patched.key}: ${patched.error}\n`);
    process.exit(2);
  }
  const overrides = patched.next;
  // Nothing past this point holds the database password: the report, status, config.json and the orchestrator see it removed.
  const resolved = withoutPassword(resolveLayers(first.inputs, overrides));
  const config = resolved.config;
  // Children take only allowlisted variables from the daemon's environment; set before anything is spawned. See specs/agent-protocol "Agent environment allowlist".
  setEnvPolicy({ runner: config.runner.env, verifier: config.verifier.env, git: config.git.env, sshKeyFile: config.git.sshKeyFile, knownHostsFile: config.git.knownHostsFile });
  stderrLogger.info('child environment allowlists', { runner: config.runner.env, verifier: config.verifier.env, git: config.git.env, sshKeyFile: config.git.sshKeyFile ?? null });

  // Remote access needs a pull run with origin as the source of truth and no prepare command; refused before anything listens. See specs/pull-runner "Access modes".
  const accessError = remoteAccessError(config, deferScheduler && config.runner.access === 'remote' ? 'pull' : store.getKv('runner.mode') || config.runner.mode);
  if (accessError) {
    stderrLogger.error(accessError, { access: config.runner.access, mode: store.getKv('runner.mode') || config.runner.mode, pushIntegration: config.git.pushIntegration, prepareCommand: config.prepareCommand !== undefined });
    await opened.close();
    throw new Error(accessError);
  }
  // Remote verification needs remote access; refused before anything listens. See specs/verifier-pool "Verifier mode: start refusal".
  const verifierError = remoteVerifierError(config);
  if (verifierError) {
    stderrLogger.error(verifierError, { mode: config.verifier.mode, access: config.runner.access });
    await opened.close();
    throw new Error(verifierError);
  }

  // Direct daemon deployments have no client handshake. Apply their configured destination
  // before a scheduler can prepare or spawn its first launch.
  if (!deferScheduler && config.runner.destination) {
    const hasOrigin = config.runner.access !== 'remote' || Boolean(config.git.originUrl) ||
      (await git(config.repoPath, ['remote', 'get-url', 'origin'], { allowFail: true })).code === 0;
    const selection = selectDestination(store, config, { repo: config.repoPath, runId: runIdOf(store)! }, undefined, hasOrigin, fileSetsMode);
    if (selection.status !== 200) {
      await opened.close();
      throw new Error('Run destination refused: ' + JSON.stringify(selection.body));
    }
  }

  // The branch the run first used is pinned; only an explicit layer can name another one, and only on an untouched run. See specs/toolchain-discovery "Integration branch detection and pinning".
  if (pinned && config.integrationBranch !== pinned) {
    const launches = store.listLaunches().length;
    const jobs = store.listJobs().length;
    if (launches || jobs) {
      const msg = `integration branch change refused: this run is pinned to ${pinned} and ${resolved.provenance.integrationBranch === 'file' ? 'orchestrator.yaml' : 'an argument'} names ${config.integrationBranch}; keep ${pinned} for this run (start without --set integrationBranch, or remove the key from orchestrator.yaml), or start from a fresh run directory to use ${config.integrationBranch}`;
      stderrLogger.error(msg, { pinned, requested: config.integrationBranch, source: resolved.provenance.integrationBranch, launches, jobs });
      await opened.close();
      throw new Error(msg);
    }
    stderrLogger.info('integration branch re-pinned on an untouched run', { from: pinned, to: config.integrationBranch, source: resolved.provenance.integrationBranch });
    store.setKv('integrationBranch', config.integrationBranch);
    store.setKv('baselineHead', await revParse(config.repoPath, config.integrationBranch));
  } else {
    if (!pinned) store.setKv('integrationBranch', config.integrationBranch);
    if (!store.getKv('baselineHead')) store.setKv('baselineHead', await revParse(config.repoPath, config.integrationBranch));
  }
  if (Object.keys(flags).length) store.setKv('config.overrides', JSON.stringify(overrides));
  const report = reportOf(resolved, Date.now());
  writeConfigJson(dataDir, report);
  store.appendEvent({ kind: 'config.resolved', payload: configSummary(report) }, Date.now());
  stderrLogger.info('configuration resolved', configSummary(report));
  // A pair in force that breaks the stuck pair rule is warned about, not refused: a patch that touches neither key never evaluates it. See specs/toolchain-discovery "Runtime limit overrides".
  const pairProblem = stuckPairProblem(resolved.health);
  if (pairProblem) stderrLogger.warn(`stuck limits: ${pairProblem}`, { stuckAfterMs: resolved.health.stuckAfterMs, stuckFailAfterMs: resolved.health.stuckFailAfterMs });

  // The runner command, its allow list, and the check command are read from the effective configuration at every spawn and at every job start. See specs/toolchain-discovery "Runtime overrides and start-only keys".
  // One runner per kind; each launch is dispatched by the kind fixed on its row. The codex template, sandbox, and MCP keys are likewise read at every spawn. See specs/worker-runners "Runner dispatch by launch kind".
  let orch!: Orchestrator;
  const runner = new MultiRunner({
    'claude-code': new ClaudeCodeRunner({
      command: () => orch.effective().config.runnerCommand,
      allowedTools: () => orch.effective().allowedTools.value,
      logDir: path.join(config.dataDir, 'logs'),
      retryWindowMs: config.retryWindowMs,
    }),
    codex: new CodexRunner({
      command: () => orch.effective().config.runner.codex.command ?? DEFAULT_CODEX_COMMAND,
      settings: () => orch.effective().config.runner.codex,
      maxWaitMs: config.maxWaitMs,
      logDir: path.join(config.dataDir, 'logs'),
      retryWindowMs: config.retryWindowMs,
    }),
    // The permission ruleset is derived from the composed allow list; under an opencode run, where none is composed, from the detected toolchain and the claude file rules. See specs/toolchain-discovery "Derived allowed tools".
    opencode: new OpenCodeRunner({
      command: () => orch.effective().config.runner.opencode.command ?? DEFAULT_OPENCODE_COMMAND,
      settings: () => orch.effective().config.runner.opencode,
      allowedTools: () => {
        const eff = orch.effective();
        if (eff.allowedTools.value.length) return eff.allowedTools.value;
        const claude = eff.config.runner.claude;
        return composeAllowedTools({ record: eff.toolchain, deriveTools: claude.deriveTools, fileRules: claude.allowedTools, argumentRules: eff.overrides.allowedTools ?? [] }).value;
      },
      maxWaitMs: config.maxWaitMs,
      logDir: path.join(config.dataDir, 'logs'),
      retryWindowMs: config.retryWindowMs,
    }),
  });
  const worktreesRoot = process.env['ORCH_WORKTREES_DIR'];
  if (worktreesRoot !== undefined && !path.isAbsolute(worktreesRoot)) throw new Error('ORCH_WORKTREES_DIR must be an absolute directory for this run');
  const workspace = new GitWorkspace(config.repoPath, config.integrationBranch, worktreesRoot ?? path.join(config.dataDir, 'worktrees'));
  const verifierOptions = {
    repo: config.repoPath,
    integrationBranch: config.integrationBranch,
    tempRoot: path.join(config.dataDir, 'verify'),
    checkCommand: (taskId: string) => checkCommandForTask(orch.effective().config, taskId),
    checkTimeoutMs: config.checkTimeoutMs,
    prepareCommand: config.prepareCommand,
    prepareTimeoutMs: config.prepareTimeoutMs,
    baselineSha: store.getKv('baselineHead'),
  };
  // Under verifier.mode remote the daemon offers each job to a verifier and runs neither the check nor the prepare command. See specs/verifier-pool.
  const verifier =
    config.verifier.mode === 'remote'
      ? new RemoteVerifierBackend({ ...verifierOptions, now: () => orch.now(), log: stderrLogger })
      : new GitVerifierBackend(verifierOptions);
  orch = new Orchestrator({
    store,
    config,
    resolved,
    // Under Postgres the graph lives in the store: PUT /v1/graph writes the proposed slot. See specs/graph-import.
    graphSource: opened.kind === 'postgres' ? new StoreGraphSource(store) : new FileGraphSource(config.graphPath),
    runner,
    workspace,
    verifier,
    briefValidator: new SlotValidator(config.briefSlots),
    log: stderrLogger,
  });
  orch.onConfigChanged = (r) => {
    try {
      writeConfigJson(dataDir, r);
    } catch (err) {
      stderrLogger.warn('could not write config.json', { err: String(err) });
    }
  };
  // The static operator and worker tokens, supplied from Secrets through the environment. None set: every route is
  // open, the laptop mode. See specs/operator-control "API authentication".
  const tokens = tokensFromEnv(process.env);
  if (!authEnabled(tokens) && !isLoopbackBind(config.apiBind)) {
    stderrLogger.warn('the API binds a non-loopback address with no ORCH_OPERATOR_TOKEN or ORCH_WORKER_TOKEN: every route is open to whoever reaches it', { bind: config.apiBind });
  } else if (authEnabled(tokens) && (!tokens.operator || !tokens.worker)) {
    stderrLogger.warn('only one API token is set: the routes of the other class refuse every request', { operatorToken: Boolean(tokens.operator), workerToken: Boolean(tokens.worker), metricsToken: Boolean(tokens.metrics) });
  }
  const server = new ApiServer(orch, { tokens });
  let starting: Promise<void> | undefined;
  const startScheduler = () => starting ??= orch.start();
  registerOperatorRoutes(server, orch, deferScheduler ? startScheduler : undefined);
  // Reuse the recorded port when the config does not pin one, so agents launched before a restart reconnect.
  const recorded = Number(store.getKv('apiPort') ?? 0);
  // The advertised URL is apiBaseUrl when set (a cluster Service), else the bind address. See specs/cluster-runtime.
  const listenOpts = { bind: config.apiBind, baseUrl: config.apiBaseUrl };
  let url: string;
  try {
    url = await server.listen(config.apiPort || recorded, listenOpts);
  } catch (err) {
    if (config.apiPort) throw err;
    stderrLogger.warn('recorded port unavailable, picking a new one', { recorded, err: String(err) });
    url = await server.listen(0, listenOpts);
  }
  store.setKv('apiBaseUrl', url);
  store.setKv('apiPort', String(server.port));
  // The daemon writes its own pid file as well, so a run directory nobody spawned from (a container) carries both files; in a container they are inert. See specs/operator-control "Container mode".
  writeFileSync(path.join(config.dataDir, DAEMON_PID), `${process.pid}\n`, 'utf8');
  writeDaemonJson(config.dataDir, { pid: process.pid, url, port: server.port, startedAt: Date.now(), repo: config.repoPath });
  stderrLogger.info('listening', { url, pid: process.pid, dataDir: config.dataDir });

  let stopping = false;
  const shutdown = async (cause: 'SIGTERM' | 'SIGINT' | 'route' | 'idle', by?: ShutdownCaller) => {
    if (stopping) return;
    stopping = true;
    const reap = Boolean(values['reap-on-exit']);
    // The exit record says why the daemon is gone; a dead pid without one is a crash. See specs/operator-control "Exit record".
    const reason = cause === 'idle' ? 'idle' : cause === 'route' ? 'stop' : 'signal';
    // The exit record is written once the store's close says what was lost: a clean record only after the store
    // closed with nothing unflushed. The digest reads the store, so it is taken before the close. See specs/operator-control "Exit record".
    let digest: Record<string, unknown> | undefined;
    const takeDigest = () => {
      try {
        digest = digestOf(orch);
      } catch (err) {
        stderrLogger.warn('could not take the exit digest', { err: String(err) });
      }
      return digest ?? {};
    };
    let recorded = false;
    const recordExit = (store: { closed: boolean; unflushedBatches: number; rejected?: ExitRecord['rejected'] }) => {
      if (recorded) return;
      recorded = true;
      try {
        writeExitRecord(config.dataDir, { at: Date.now(), reason, reap, digest: digest ?? takeDigest(), ...(by ? { by } : {}), ...exitStoreFields(store) });
      } catch (err) {
        stderrLogger.warn('could not write the exit record', { err: String(err) });
      }
    };
    fatalDuringShutdown = (n) => recordExit({ closed: false, unflushedBatches: n });
    stderrLogger.info('shutting down', { cause, reap, ...(by ? { by } : {}) });
    // A container runtime kills the process after its grace period; a check still running past ours is abandoned and restarts from queued on the next start. See specs/crash-recovery.
    // Committed batches a shutdown leaves behind are lost records: they are counted and the exit is non-zero, as on the fatal path. See specs/state-backend "Shutdown with unflushed batches".
    const exitLosing = (unflushedBatches: number, msg: string) => {
      stderrLogger.error(msg, { cause, unflushedBatches });
      process.exit(1);
    };
    setTimeout(() => {
      // Pending batches are read first: the record carries the count, and is never a clean one before the store closed.
      const pending = store.durability().pendingBatches;
      recordExit({ closed: false, unflushedBatches: pending });
      if (pending > 0) exitLosing(pending, 'shutdown grace elapsed with unflushed batches; their records are lost');
      stderrLogger.warn('shutdown grace elapsed; exiting with work in flight', { graceMs: SHUTDOWN_GRACE_MS });
      process.exit(0);
    }, SHUTDOWN_GRACE_MS).unref();
    // Drain: no new connection from here on, while the requests already dispatched (and their writes' durability) are
    // answered during the stop and after it, up to SHUTDOWN_DRAIN_MS from the signal. A block waiting for its answer
    // does not hold the drain; the close cuts it, and anything still running at the bound. See specs/operator-control "Container mode: in-flight requests drained".
    const drainUntil = Date.now() + SHUTDOWN_DRAIN_MS;
    server.beginDrain();
    await orch.stop({ reap });
    const drain = await server.drain(drainUntil - Date.now());
    if (drain.drained) stderrLogger.info('drained', { cause });
    else stderrLogger.warn('drain bound elapsed; cutting the requests still in flight', { cause, busy: drain.busy, drainMs: SHUTDOWN_DRAIN_MS });
    await server.close();
    takeDigest();
    const { unflushedBatches, rejected } = await opened.close();
    recordExit({ closed: true, unflushedBatches, ...(rejected ? { rejected } : {}) });
    if (unflushedBatches > 0) exitLosing(unflushedBatches, 'stopped with unflushed batches; their records are lost');
    stderrLogger.info('stopped', { cause, reason });
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  orch.requestShutdown = (reason, reap, by) => {
    values['reap-on-exit'] = Boolean(reap) || Boolean(values['reap-on-exit']);
    void shutdown(reason === 'idle' ? 'idle' : 'route', by);
  };

  if (deferScheduler) {
    // The initiating client can disappear between daemon discovery and destination selection.
    // Leave the scheduler stopped and release the run lock once that handshake is abandoned.
    setTimeout(() => { if (!starting && !stopping) void shutdown('idle'); }, 60_000).unref();
  } else {
    await startScheduler();
  }
}

/** The startup warning of a SQLite store opened while a Postgres input is set and the config file leaves store.kind unwritten. */
function postgresInputsWarning(inputs: readonly string[]): string {
  return (
    `store.kind is not set, so this run uses SQLite, but ${inputs.join(', ')} ${inputs.length === 1 ? 'is' : 'are'} set, which only Postgres uses: ` +
    'the daemon keeps withholding DATABASE_URL, DATABASE_URL_FILE and the libpq variables from check commands, agents and git hooks; ' +
    'set store.kind: postgres to run on Postgres, or store.kind: sqlite to stay on SQLite and pass those variables to children'
  );
}

/** A resolution whose store URL (config, base, and file layer) has its password removed. */
function withoutPassword(r: Resolved): Resolved {
  const fileStore = r.inputs.fileRaw?.['store'];
  const fileRaw = r.inputs.fileRaw && fileStore && typeof fileStore === 'object' ? { ...r.inputs.fileRaw, store: { ...(fileStore as Record<string, unknown>), ...(typeof (fileStore as { url?: unknown }).url === 'string' ? { url: redactedStore({ ...r.config.store, url: (fileStore as { url: string }).url }).url } : {}) } } : r.inputs.fileRaw;
  return {
    ...r,
    config: { ...r.config, store: redactedStore(r.config.store) },
    inputs: { ...r.inputs, base: { ...r.inputs.base, store: redactedStore(r.inputs.base.store) }, fileRaw },
  };
}

function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** The run id, or a logged refusal naming the invalid id. */
function runIdOrExit(pick: () => RunIdChoice): RunIdChoice {
  try {
    return pick();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderrLogger.error('run id refused', { error: msg });
    throw err;
  }
}

/** A config file as parsed, without defaults; undefined when unreadable. */
function rawConfig(file: string): Record<string, unknown> | undefined {
  try {
    const raw = parseYaml(readFileSync(file, 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** `runner.mode` as written in a config file, without defaults. */
function rawRunnerMode(file: string): unknown {
  try {
    const raw = parseYaml(readFileSync(file, 'utf8')) as { runner?: { mode?: unknown } } | null;
    return raw?.runner?.mode;
  } catch {
    return undefined;
  }
}

const isEntry = isEntrypoint(import.meta.url);
if (isEntry) {
  main().catch((err) => {
    stderrLogger.error('fatal', { err: String(err instanceof Error ? err.stack : err) });
    process.exit(1);
  });
}

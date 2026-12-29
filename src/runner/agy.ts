/**
 * Google Antigravity (`agy`) runner: per-launch external `--add-dir` MCP shim registration,
 * `--orch-env-file` secret isolation, derived `--settings` permissions, stdin stream-json brief envelope,
 * and deterministic scratch cleanup.
 * See specs/worker-runners "Antigravity (`agy`) runner command, shim registration, permissions, and exit classification".
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Launch } from '../state/store.js';
import { AdapterRunner, type HarnessAdapter, type HarnessSpawnPreparation } from './adapter-runner.js';
import {
  AGY_SERVING_PROVIDER,
  type AgyEffort,
  type AgyFailureReason,
  agyKnownAuthorOf,
  classifyAgyFailure,
  parseAgyUsage,
  type ResolvedAgySelection,
  resolveAgySelection,
  UnsupportedAgySelectionError,
} from './agy-parse.js';
import { DEFAULT_AGY_COMMAND, fixedSlots, substitute } from './command.js';
import type { RunnerFailure, Usage } from './runner.js';
import { withProviderLimit } from '../limits/provider-limit.js';
import type { CommitPolicy, Effort } from './selection.js';
import { bashPatterns, checkCommandPatterns } from './shell-patterns.js';
import { formatEnvFile, isAnnouncingShim, shimCommand, shimEnv, type ShimSpec } from './shim-command.js';
import { logPath, type SubprocessRunnerOptions } from './subprocess.js';

export {
  AGY_SERVING_PROVIDER,
  type AgyEffort,
  type AgyFailureReason,
  agyKnownAuthorOf,
  classifyAgyFailure,
  parseAgyUsage,
  type ResolvedAgySelection,
  resolveAgySelection,
  UnsupportedAgySelectionError,
};

export interface AgySettings {
  command?: string;
  model?: string;
  effort?: Effort;
  commit?: CommitPolicy;
  printTimeoutSec?: number;
}

export interface AgyScratchPaths {
  addRoot: string;
  stateRoot: string;
  addDir: string;
  stateDir: string;
  mcpConfigFile: string;
  envFile: string;
  briefFile: string;
}

/**
 * Compute external per-launch directories for `agy`:
 * - `<runDir>/zz-agy/<launchId>` for `<runDir>/worktrees/<launchId>`
 * - `<cloneDir>_zz_agy/<launchId>` for remote clones or standalone directories
 * Both sort lexicographically AFTER `worktree` so `agy` keeps `worktree` as the primary root (`R2-C1b/c`).
 * Secrets (`shim.env`) and the stdin JSONL brief live in `stateDir`, outside both `worktree` and `addDir`.
 */
export function agyScratchPaths(worktree: string, launchId: string): AgyScratchPaths {
  const resolved = path.resolve(worktree);
  const parent = path.dirname(resolved);
  const isWorktreesLayout = path.basename(parent) === 'worktrees';
  const addRoot = isWorktreesLayout ? path.join(path.dirname(parent), 'zz-agy') : `${resolved}_zz_agy`;
  const stateRoot = isWorktreesLayout ? path.join(path.dirname(parent), 'agy-state') : `${resolved}_agy_state`;
  const addDir = path.join(addRoot, launchId);
  const stateDir = path.join(stateRoot, launchId);
  return {
    addRoot,
    stateRoot,
    addDir,
    stateDir,
    mcpConfigFile: path.join(addDir, '.agents', 'mcp_config.json'),
    envFile: path.join(stateDir, 'shim.env'),
    briefFile: path.join(stateDir, 'brief.jsonl'),
  };
}

/** Shell single-quote a string safely for `/bin/sh -c`. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Per-tool MCP timeout in seconds, above `ceil(maxWaitMs / 1000)` with a 60 s margin (`3660` at default 1 h). */
export function agyToolTimeoutSec(maxWaitMs: number): number {
  return Math.max(120, Math.ceil(maxWaitMs / 1000) + 60);
}

function withTrailingSlash(dir: string): string {
  return dir.endsWith('/') ? dir : `${dir}/`;
}

function resolveLinkedGitCommonDir(worktree: string): string | undefined {
  const dotGit = path.join(worktree, '.git');
  try {
    const raw = readFileSync(dotGit, 'utf8').trim();
    if (!raw.startsWith('gitdir:')) return undefined;
    const gitDir = path.resolve(worktree, raw.slice('gitdir:'.length).trim());
    const commonFile = path.join(gitDir, 'commondir');
    const commonDir = existsSync(commonFile)
      ? path.resolve(gitDir, readFileSync(commonFile, 'utf8').trim())
      : gitDir;
    return existsSync(commonDir) ? commonDir : undefined;
  } catch {
    return undefined;
  }
}

export interface AgyPermissions {
  permissions: {
    allow: string[];
    deny: string[];
  };
}

/**
 * Derive `agy --settings` permission rules for a launch.
 * File rules MUST end with `/` and contain no `*` so macOS Seatbelt `(subpath ...)` accepts `run_command`.
 */
export function agyPermissions(opts: {
  worktree: string;
  allowedTools?: readonly string[];
  checkCommand?: string;
  homeDir?: string;
}): AgyPermissions {
  const dirs = new Set<string>();
  const absWorktree = path.resolve(opts.worktree);
  dirs.add(withTrailingSlash(absWorktree));
  try {
    const real = realpathSync(absWorktree);
    dirs.add(withTrailingSlash(real));
  } catch (err) {
    void err;
  }
  const gitCommon = resolveLinkedGitCommonDir(absWorktree);
  if (gitCommon) {
    dirs.add(withTrailingSlash(gitCommon));
    try {
      dirs.add(withTrailingSlash(realpathSync(gitCommon)));
    } catch (err) {
      void err;
    }
  }

  const cmdPatterns = [
    ...new Set([
      'git *',
      ...bashPatterns(opts.allowedTools ?? []),
      ...checkCommandPatterns(opts.checkCommand),
    ]),
  ];

  const allow: string[] = [
    ...cmdPatterns.map((p) => `command(${p})`),
    ...[...dirs].flatMap((d) => [`write_file(${d})`, `read_file(${d})`]),
    'mcp(orchestrator/*)',
    'read_file(~/.gemini/antigravity-cli/mcp/orchestrator/)',
  ];
  if (opts.homeDir) {
    allow.push(`read_file(${withTrailingSlash(path.join(opts.homeDir, '.gemini', 'antigravity-cli', 'mcp', 'orchestrator'))})`);
  }

  const deny: string[] = [
    'mcp(orchestrator_operator/*)',
    'mcp(*_orchestrator_operator/*)',
    'read_file(~/.gemini/antigravity-cli/mcp/orchestrator_operator/)',
  ];

  return { permissions: { allow: [...new Set(allow)], deny } };
}

/** Wrap a Markdown brief into the single newline-terminated stream-json user message `agy` reads from stdin. */
export function formatAgyBriefEnvelope(markdown: string): string {
  return `${JSON.stringify({ event: 'user', message: { role: 'user', content: markdown } })}\n`;
}

export interface AgyPreparedLaunch {
  paths: AgyScratchPaths;
  selection: ResolvedAgySelection;
  settingsJson: string;
  env: Record<string, string>;
}

/**
 * Validate selection and write per-launch external `0700`/`0600` files for `agy`.
 * Never puts the launch token in `mcp_config.json`; passes `--orch-env-file` instead.
 */
export async function prepareAgyLaunch(opts: {
  launch: Pick<Launch, 'worktree' | 'launchId' | 'taskId' | 'token' | 'model' | 'effort'>;
  env: Record<string, string>;
  retryWindowMs: number;
  maxWaitMs: number;
  allowedTools?: readonly string[];
  checkCommand?: string;
  briefMarkdown?: string;
  shim?: ShimSpec;
  extraShimEnv?: Record<string, string>;
  effortExplicit?: boolean;
}): Promise<AgyPreparedLaunch> {
  const selection = resolveAgySelection(opts.launch.model, opts.launch.effort, {
    ...(opts.effortExplicit !== undefined ? { effortExplicit: opts.effortExplicit } : {}),
  });
  const paths = agyScratchPaths(opts.launch.worktree, opts.launch.launchId);
  const shim = opts.shim ?? shimCommand();

  await mkdir(path.dirname(paths.mcpConfigFile), { recursive: true, mode: 0o700 });
  await chmod(paths.addRoot, 0o700).catch(() => undefined);
  await chmod(paths.addDir, 0o700);
  await chmod(path.dirname(paths.mcpConfigFile), 0o700);

  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
  await chmod(paths.stateRoot, 0o700).catch(() => undefined);
  await chmod(paths.stateDir, 0o700);

  const envPayload = formatEnvFile(shimEnv(opts.launch, opts.env, opts.retryWindowMs, opts.extraShimEnv));
  await writeFile(paths.envFile, envPayload, { encoding: 'utf8', mode: 0o600 });
  await chmod(paths.envFile, 0o600);

  const markdown =
    opts.briefMarkdown ??
    (await readFile(path.join(opts.launch.worktree, '.orchestrator', 'brief.md'), 'utf8').catch(() => ''));
  await writeFile(paths.briefFile, formatAgyBriefEnvelope(markdown), { encoding: 'utf8', mode: 0o600 });
  await chmod(paths.briefFile, 0o600);

  const mcpConfig = {
    mcpServers: {
      orchestrator: {
        command: shim.command,
        args: [...shim.args, '--orch-env-file', paths.envFile],
        timeoutSeconds: agyToolTimeoutSec(opts.maxWaitMs),
      },
    },
  };
  await writeFile(paths.mcpConfigFile, `${JSON.stringify(mcpConfig, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await chmod(paths.mcpConfigFile, 0o600);

  const settingsObj = agyPermissions({
    worktree: opts.launch.worktree,
    allowedTools: opts.allowedTools,
    checkCommand: opts.checkCommand,
    homeDir: opts.env['HOME'] || process.env['HOME'],
  });
  const settingsJson = JSON.stringify(settingsObj);

  const childEnv: Record<string, string> = {
    ...opts.env,
    AGY_CLI_DISABLE_AUTO_UPDATE: opts.env['AGY_CLI_DISABLE_AUTO_UPDATE'] || '1',
    ORCH_TOKEN: '',
  };

  return { paths, selection, settingsJson, env: childEnv };
}

/** Remove per-launch external `--add-dir` and private state directories, pruning empty parents. */
export async function cleanupAgyLaunch(worktree: string, launchId: string): Promise<void> {
  const paths = agyScratchPaths(worktree, launchId);
  await rm(paths.addDir, { recursive: true, force: true }).catch(() => undefined);
  await rm(paths.stateDir, { recursive: true, force: true }).catch(() => undefined);
  await rmdir(paths.addRoot).catch(() => undefined);
  await rmdir(paths.stateRoot).catch(() => undefined);
}

/** Sweep inactive per-launch entries under `<runDir>/zz-agy` and `<runDir>/agy-state` (or `<cacheDir>/<clone>_zz_agy` and `<clone>_agy_state`). */
export async function sweepAgyScratch(baseDir: string, activeLaunchIds: ReadonlySet<string> = new Set()): Promise<void> {
  for (const sub of ['zz-agy', 'agy-state']) {
    const root = path.join(baseDir, sub);
    const entries = await readdir(root).catch(() => [] as string[]);
    for (const id of entries) {
      if (!activeLaunchIds.has(id)) await rm(path.join(root, id), { recursive: true, force: true }).catch(() => undefined);
    }
    await rmdir(root).catch(() => undefined);
  }
  const siblings = await readdir(baseDir).catch(() => [] as string[]);
  for (const name of siblings) {
    if (!name.endsWith('_zz_agy') && !name.endsWith('_agy_state')) continue;
    const root = path.join(baseDir, name);
    const entries = await readdir(root).catch(() => [] as string[]);
    for (const id of entries) {
      if (!activeLaunchIds.has(id)) await rm(path.join(root, id), { recursive: true, force: true }).catch(() => undefined);
    }
    await rmdir(root).catch(() => undefined);
  }
}

export interface AgyCommandPolicy {
  template?: string;
  settings?: AgySettings;
  paths: Pick<AgyScratchPaths, 'addDir' | 'briefFile'>;
  settingsJson: string;
  selection?: ResolvedAgySelection;
}

/** Compose the `agy` shell command for a prepared launch. */
export function composeAgyCommand(
  launch: Pick<Launch, 'worktree' | 'launchId' | 'taskId' | 'model' | 'effort'>,
  policy: AgyCommandPolicy,
): string {
  const selection = policy.selection ?? resolveAgySelection(launch.model ?? policy.settings?.model, launch.effort ?? policy.settings?.effort);
  const printTimeoutSec = policy.settings?.printTimeoutSec ?? 0;
  const printTimeout = printTimeoutSec <= 0 ? '0' : `${printTimeoutSec}s`;
  return substitute(policy.template ?? policy.settings?.command ?? DEFAULT_AGY_COMMAND, {
    ...fixedSlots(launch),
    model: selection.effective.cliModel,
    effort: selection.effective.effort ?? '',
    agyEffort: selection.effective.effortArg,
    printTimeout,
    agyAddDir: shQuote(policy.paths.addDir),
    agySettings: shQuote(policy.settingsJson),
    agyBrief: shQuote(policy.paths.briefFile),
  });
}

export interface AgyRunnerOptions extends Omit<SubprocessRunnerOptions, 'compose' | 'command' | 'allowedTools'> {
  command?: string | (() => string);
  settings: () => AgySettings;
  allowedTools: () => readonly string[];
  checkCommand?: (launch: Launch) => string | undefined;
  maxWaitMs: number;
  retryWindowMs: number;
  shim?: ShimSpec;
}

export class AgyRunner extends AdapterRunner {
  constructor(opts: AgyRunnerOptions) {
    const prepared = new Map<string, AgyPreparedLaunch>();
    let swept = false;
    const adapter: HarnessAdapter = {
      kind: 'agy',
      async prepare(launch: Launch, env: Record<string, string>): Promise<HarnessSpawnPreparation> {
        if (!swept) {
          swept = true;
          const parent = path.dirname(path.resolve(launch.worktree));
          const sweepRoot = path.basename(parent) === 'worktrees' ? path.dirname(parent) : parent;
          await sweepAgyScratch(sweepRoot, new Set([launch.launchId]));
        }
        const prep = await prepareAgyLaunch({
          launch,
          env,
          retryWindowMs: opts.retryWindowMs,
          maxWaitMs: opts.maxWaitMs,
          allowedTools: opts.allowedTools(),
          checkCommand: opts.checkCommand?.(launch),
          shim: opts.shim,
        });
        prepared.set(launch.launchId, prep);
        return { env: prep.env, shimAnnounces: isAnnouncingShim(opts.shim) };
      },
      compose(launch: Launch): string {
        const prep = prepared.get(launch.launchId);
        if (!prep) throw new Error(`agy launch ${launch.launchId} was not prepared before compose`);
        const template = typeof opts.command === 'function' ? opts.command() : opts.command;
        return composeAgyCommand(launch, {
          template,
          settings: opts.settings(),
          paths: prep.paths,
          settingsJson: prep.settingsJson,
          selection: prep.selection,
        });
      },
      async readUsage(launch: Launch): Promise<Usage | undefined> {
        const text = await readFile(logPath(opts.logDir, launch.launchId), 'utf8').catch(() => '');
        return parseAgyUsage(text);
      },
      async readFailure(launch: Launch): Promise<RunnerFailure | undefined> {
        const text = await readFile(logPath(opts.logDir, launch.launchId), 'utf8').catch(() => undefined);
        return text === undefined ? undefined : withProviderLimit(text, classifyAgyFailure(text));
      },
      async cleanup(launch: Launch): Promise<void> {
        prepared.delete(launch.launchId);
        await cleanupAgyLaunch(launch.worktree, launch.launchId);
      },
    };
    const { allowedTools: _agyTools, checkCommand: _agyCheck, maxWaitMs: _maxWait, settings: _settings, retryWindowMs: _retryWindow, ...subOpts } = opts;
    super(adapter, subOpts);
  }
}

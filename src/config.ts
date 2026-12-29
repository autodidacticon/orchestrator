/**
 * Orchestrator configuration with defaults. Loaded from a YAML/JSON file by main.ts.
 */
import { z } from 'zod';
import { renewEveryMsOf } from './brief/compose.js';
import { DEFAULT_CLAUDE_COMMAND } from './runner/command.js';
import { profileEquivalenceConfigSchema } from './runner/equivalence-config.js';
import { descriptorOf } from './runner/registry.js';
import { anyModelSchema, CODEX_SANDBOXES, type CommitPolicy, COMMIT_POLICIES, DEFAULT_EFFORT, DEFAULT_MODEL_BY_KIND, effortSchemaFor, modelSchemaFor, OPENCODE_DATA_DIRS, OPENCODE_PERMISSIONS, RUNNER_KINDS } from './runner/selection.js';
import { isSafeRule } from './toolchain/tools.js';
import { ENV_PATTERN } from './runs/childEnv.js';

/** Admission ordering stages. See specs/scheduling-policy "Ordering chain". */
export const stageNames = ['criticalPath', 'priority', 'fifo'] as const;
export type StageName = (typeof stageNames)[number];

/** `health.contendedRetries` when unset. */
export const DEFAULT_CONTENDED_RETRIES = 3;

/** `limits.defaultResetMs` when unset: how long a pool is held when the limit's log line names no reset. See specs/scheduling-policy "Provider limit pools". */
export const DEFAULT_LIMIT_RESET_MS = 15 * 60_000;

/** `health.gapAfterMs` when unset: two notes of the clock further apart than this are a gap. See specs/health-monitoring "Gap in the daemon's clock". */
export const DEFAULT_GAP_AFTER_MS = 60_000;

/** `health.gapHoldMs` when unset: how long nothing starts after a gap. See specs/health-monitoring "Hold after a gap". */
export const DEFAULT_GAP_HOLD_MS = 60_000;

export const LEGACY_RUNNER_MODES = ['spawn', 'pull', 'mixed'] as const;
export const modeForDestination = (value: 'headless' | 'remote-pool' | 'this-session') => value === 'headless' ? 'spawn' : 'pull';

/** Where a run's workers run. See specs/pull-runner "Access modes". */
export const RUNNER_ACCESSES = ['local', 'remote'] as const;
export type RunnerAccess = (typeof RUNNER_ACCESSES)[number];

/** Where verify jobs are checked. See specs/verifier-pool "Verifier mode". */
export const VERIFIER_MODES = ['local', 'remote'] as const;
export type VerifierMode = (typeof VERIFIER_MODES)[number];

/** An environment allowlist key: variable names or `*` patterns (letters, digits, `_` and `*`), default empty. */
function envListSchema(key: string) {
  return z.array(z.string().regex(ENV_PATTERN, { message: `${key}: an entry must be a variable name or a pattern of letters, digits, _ and *` })).default([]);
}

/** Token rates in USD per million tokens. Optional rates use the fallbacks in `priceUsage`. */
const rate = z.number().nonnegative();
export const priceSchema = z
  .object({
    inputPerMTok: rate,
    cachedInputPerMTok: rate.optional(),
    cacheWriteInputPerMTok: rate.optional(),
    outputPerMTok: rate,
    reasoningOutputPerMTok: rate.optional(),
  })
  .strict();
export type Price = z.infer<typeof priceSchema>;

export const configSchema = z.object({
  /** Repository the orchestrator integrates into (the primary clone). */
  repoPath: z.string().default('.'),
  integrationBranch: z.string().default('main'),
  /** Graph file (JSON or YAML). */
  graphPath: z.string().default('graph.yaml'),
  /** Directory for the SQLite store, worktrees, logs. */
  dataDir: z.string().default('.orchestrator-run'),
  /** The per-user run directory when started by repository; reported in status. */
  runDir: z.string().optional(),
  capacity: z.number().int().positive().default(2),
  maxWaiting: z.number().int().nonnegative().default(4),
  leaseTtlMs: z.number().int().positive().default(10 * 60_000),
  maxWaitMs: z.number().int().positive().default(60 * 60_000),
  maxAttempts: z.number().int().positive().default(2),
  integrationRetries: z.number().int().nonnegative().default(3),
  tickIntervalMs: z.number().int().positive().default(5_000),
  /** Run on every rebased submission. Detected from the repository when the file does not set it; unresolved holds verification. See specs/toolchain-discovery. */
  checkCommand: z.string().min(1).optional(),
  /** Operator-supplied verification commands keyed by task ID. Other tasks use checkCommand. */
  taskCheckCommands: z.record(z.string().min(1)).optional(),
  checkTimeoutMs: z.number().int().positive().default(15 * 60_000),
  /**
   * Run by the daemon in each worktree it prepares, off the tick, before the launch is parked or spawned. Read at start;
   * not an override, never detected. Unset: nothing runs. See specs/pull-runner "Prepare command".
   */
  prepareCommand: z.string().min(1).optional(),
  prepareTimeoutMs: z.number().int().positive().default(10 * 60_000),
  /**
   * Prepare failures in a row after which the task is blocked as `prepareFailed`, and the base wait before the next
   * launch, doubled per earlier failure (factor capped at 32). Read at start; not overrides. See specs/pull-runner
   * "Prepare failure limit".
   */
  prepareFailureLimit: z.number().int().positive().default(3),
  prepareRetryBackoffMs: z.number().int().nonnegative().default(30_000),
  /** Loopback API port; 0 picks a free port. */
  apiPort: z.number().int().nonnegative().default(0),
  /** Address the API binds to; `0.0.0.0` in a cluster. See specs/cluster-runtime. */
  apiBind: z.string().min(1).default('127.0.0.1'),
  /** The URL the daemon advertises (kv, daemon.json, briefs, claims) instead of `http://<apiBind>:<port>`. */
  apiBaseUrl: z.string().url().optional(),
  /** Agent retry window before falling back to the report file. */
  retryWindowMs: z.number().int().positive().default(120_000),
  /** The Claude Code runner's command template; {brief}, {worktree}, {launchId}, {mcpConfig}, and {allowedTools} are substituted at every spawn. */
  runnerCommand: z.string().default(DEFAULT_CLAUDE_COMMAND),
  validateAt: z.enum(['ready', 'ingest']).default('ready'),
  onInsufficient: z.enum(['block', 'remediate']).default('block'),
  remediateMode: z.enum(['review', 'auto']).default('review'),
  cancelReleasesDependentsDefault: z.boolean().default(false),
  /** Who executes launches. See specs/pull-runner "Runner modes". */
  runner: z
    .object({
      /** spawn: the daemon spawns a process; pull: launches wait for a worker; mixed: parked for claimWindowMs, then spawned. */
      mode: z.enum(LEGACY_RUNNER_MODES).optional(),
      destination: z.enum(['this-session', 'headless', 'remote-pool']).optional(),
      /**
       * Where workers run: `local` workers use a worktree the daemon prepares; `remote` workers get the brief from the
       * launch row and clone for themselves. Read at start only, never an override. See specs/pull-runner "Access modes".
       */
      access: z.enum(RUNNER_ACCESSES, { errorMap: () => ({ message: `runner.access must be one of ${RUNNER_ACCESSES.join(', ')}` }) }).default('local'),
      claimWindowMs: z.number().int().nonnegative().default(60_000),
      /** The agent CLI launches run under. See specs/worker-runners "Runner kinds and defaults". */
      kind: z.enum(RUNNER_KINDS).default('claude-code'),
      /**
       * Hold a task at admission while its model or effort would come from a built-in default; the stored
       * choice (kv `runner.confirmProfile`) is read first. See specs/model-selection "Profile hold at admission".
       */
      confirmProfile: z.boolean().default(false),
      /**
       * Variable names (or `*` patterns) an agent takes from the daemon's environment, added to the built-in runner
       * allowlist (`DEFAULT_ENV_ALLOW.runner`); nothing else is inherited. Read at start. See specs/agent-protocol
       * "Agent environment allowlist".
       */
      env: envListSchema('runner.env'),
      /** The allow list of spawned Claude Code agents. See specs/toolchain-discovery "Derived allowed tools". */
      claude: z
        .object({
          /** Rules appended to the derived list, in the documented prefix form such as `Bash(docker:*)`. */
          allowedTools: z.array(z.string().refine(isSafeRule, { message: 'a rule must not contain a double quote, backslash, dollar sign, or backtick' })).default([]),
          /** Derive rules from the toolchains found in the repository root. */
          deriveTools: z.boolean().default(true),
          /** The worker model and effort for launches prepared under this run. See specs/model-selection. */
          model: modelSchemaFor('claude-code').default(DEFAULT_MODEL_BY_KIND['claude-code']),
          effort: effortSchemaFor('claude-code').default(DEFAULT_EFFORT),
          /** Who commits the work: the agent, or the daemon when the agent submits. See specs/worker-runners "Sandbox and commit policy". */
          commit: z.enum(COMMIT_POLICIES).default('agent'),
        })
        .default({}),
      /** The Codex runner: model, effort, command template, and policies. The policies' semantics belong to the Codex runner and the sandbox and commit policy. */
      codex: z
        .object({
          /** Command template; unset uses the runner's built-in one, which carries the model and effort slots. */
          command: z.string().min(1).optional(),
          model: modelSchemaFor('codex').default(DEFAULT_MODEL_BY_KIND.codex),
          effort: effortSchemaFor('codex').default(DEFAULT_EFFORT),
          /** The Codex sandbox; workspace-write cannot write a linked worktree's gitdir. See specs/worker-runners "Sandbox and commit policy". */
          sandbox: z.enum(CODEX_SANDBOXES).default('workspace-write'),
          /** Who commits the work; unset derives `daemon`, or `agent` under danger-full-access (see `defaultCodexCommit`). */
          commit: z.enum(COMMIT_POLICIES).optional(),
          networkAccess: z.boolean().optional(),
          ignoreUserConfig: z.boolean().default(true),
          ephemeral: z.boolean().default(true),
          mcpApproval: z.string().optional(),
          toolTimeoutSec: z.number().int().positive().optional(),
          startupTimeoutSec: z.number().int().positive().optional(),
        })
        .default({}),
      /** The OpenCode runner: a `provider/model` model, effort as `--variant`, command template, and policies. The policies' semantics belong to the OpenCode runner. */
      opencode: z
        .object({
          /** Command template; unset uses the runner's built-in one. */
          command: z.string().min(1).optional(),
          model: modelSchemaFor('opencode').default(DEFAULT_MODEL_BY_KIND.opencode),
          effort: effortSchemaFor('opencode').default(DEFAULT_EFFORT),
          /** Who commits the work; `agent` by default, since no sandbox stands between the agent and git. */
          commit: z.enum(COMMIT_POLICIES).default('agent'),
          /** The tool permission rules: derived from the launch, or allow every tool. */
          permission: z.enum(OPENCODE_PERMISSIONS).default('derived'),
          /** The user's shared data directory, or one per launch. */
          dataDir: z.enum(OPENCODE_DATA_DIRS).default('shared'),
          ignoreUserConfig: z.boolean().default(false),
          pure: z.boolean().default(true),
          snapshots: z.boolean().default(false),
        })
        .default({}),
      /** The Google Antigravity (`agy`) runner: base model or effort-suffixed slug, effort, command template, commit policy, and print timeout. */
      agy: z
        .object({
          command: z.string().min(1).optional(),
          model: modelSchemaFor('agy').default(DEFAULT_MODEL_BY_KIND.agy),
          effort: effortSchemaFor('agy').default(DEFAULT_EFFORT),
          commit: z.enum(COMMIT_POLICIES).default('agent'),
          printTimeoutSec: z.number().int().nonnegative().default(0),
        })
        .default({}),
      /**
       * The provider profile equivalence policy: mode `off` (the default) or `pull-equivalent`, a bundled matrix
       * revision, allowed targets, endpoint policies, aliases, selected cells and exact rules. A durable override
       * (`profileEquivalence` on the configuration route, MCP start/configure, and `--set`) replaces the whole object;
       * null restores this layer. Reported with its source, revision and content digest. Nothing reads it to translate
       * a launch yet. See openspec/changes/provider-profile-equivalence design §4.
       */
      profileEquivalence: profileEquivalenceConfigSchema.default({}),
    })
    .superRefine((runner, ctx) => {
      if (runner.destination && runner.mode && modeForDestination(runner.destination) !== runner.mode) {
        ctx.addIssue({ code: 'custom', path: ['mode'], message: 'runner.mode conflicts with runner.destination. Remove the deprecated mode or choose a compatible destination.' });
      }
    })
    .transform(runner => ({ ...runner, mode: runner.mode ?? modeForDestination(runner.destination ?? 'headless') }))
    .default({}),
  /** Who checks verify jobs. Read from the file at start only, never an override. See specs/verifier-pool "Verifier mode". */
  verifier: z
    .object({
      /** `local`: the daemon checks each job in process; `remote`: the daemon offers each job to a verifier over its API. */
      mode: z.enum(VERIFIER_MODES, { errorMap: () => ({ message: `verifier.mode must be one of ${VERIFIER_MODES.join(', ')}` }) }).default('local'),
      /**
       * Variable names (or `*` patterns) the check and prepare commands take from the daemon's environment, added to
       * the built-in verifier allowlist; a name in `CHECK_DENIED_ENV` (model, operator and git credentials) is never
       * passed. Read at start. See specs/integration-pipeline "Check environment".
       */
      env: envListSchema('verifier.env'),
      /**
       * Globs, relative to the repository root, of files a green job may not modify or delete without an operator's
       * accept. Read at start. See specs/integration-pipeline "Protected paths hold a green job".
       */
      protectedPaths: z.array(z.string().trim().min(1)).default([]),
    })
    .default({}),
  /** The integration branch's remote. See specs/integration-pipeline "Origin as source of truth". */
  git: z
    .object({
      /** The URL of the clone's `origin` remote; set, the remote is added or re-pointed to it. Unset, the clone's existing `origin` is used. The remote is set only while pushIntegration is on, but under store.kind postgres the URL is also hashed for the run id whatever pushIntegration says (see src/runs/runDir.ts chooseRunId). */
      originUrl: z.string().min(1).optional(),
      /** The URL a remote worker clones and pushes to, given as `repoUrl` in a remote claim; unset, `originUrl` is given, else the URL of the clone's `origin` remote. Passed through as written (user information included). Read at start; never hashed for the run id. See specs/pull-runner "Claim". */
      workerOriginUrl: z.string().min(1).optional(),
      /** Origin is the source of truth: the verifier fetches before each job and pushes each publication with a lease, base selection reads origin's head, and milestone tags are pushed. Off, no git command contacts a remote. */
      pushIntegration: z.boolean().default(false),
      /** How often base selection and milestone pinning may fetch origin; 0 fetches on every read. The verifier fetches at every job. */
      fetchIntervalMs: z.number().int().nonnegative().default(30_000),
      /** Every git command that talks to origin (fetch, push, ls-remote) is killed after this long; 0 never kills. See specs/integration-pipeline "Remote commands are bounded". */
      remoteTimeoutMs: z.number().int().nonnegative().default(120_000),
      /** A publication push origin refuses (not a lost lease) this many times blocks its task with origin's message. See specs/integration-pipeline "Push refusal limit". */
      pushRefusalLimit: z.number().int().positive().default(5),
      /** The first wait before a refused or unreachable push is tried again; it doubles per retry, up to 32 times this. */
      pushRetryBackoffMs: z.number().int().nonnegative().default(30_000),
      /**
       * Variable names (or `*` patterns) every git subprocess (and the hooks it runs) takes from the daemon's
       * environment, added to the built-in git allowlist. Read at start. See specs/integration-pipeline "Git
       * environment allowlist".
       */
      env: envListSchema('git.env'),
      /**
       * A mounted private key (a Secret file); set, every git subprocess runs with `GIT_SSH_COMMAND` naming it, so the
       * key is never a value in any environment. Read at start. See specs/cluster-runtime "Git credentials".
       */
      sshKeyFile: z.string().min(1).optional(),
      /** A mounted known_hosts file; set with `sshKeyFile`, origin's host key is checked strictly against it. */
      knownHostsFile: z.string().min(1).optional(),
    })
    .default({}),
  /**
   * Where the run's state lives. Read from the file and the environment only, never from the stored override
   * document, which lives in the store being selected. See specs/state-backend "Store selection".
   */
  store: z
    .object({
      /** sqlite: `<dataDir>/store.sqlite`; postgres: a journaled memory image flushed to the database at `url`. */
      kind: z.enum(['sqlite', 'postgres']).default('sqlite'),
      /** The Postgres connection URL; under postgres, `DATABASE_URL` when unset (under sqlite the environment never fills it). Printed only with its password removed. */
      url: z.string().min(1).optional(),
      /**
       * A file holding the Postgres connection URL (a mounted secret), read once at startup; `DATABASE_URL_FILE`
       * when unset. Used when `url` is unset; then the URL is never in the daemon's environment. A relative path
       * resolves against the daemon's working directory. See specs/state-backend "Store URL from a file".
       */
      urlFile: z.string().min(1).optional(),
      /**
       * postgres only: the run id, which keys the rows and the run lock. Unset: `ORCH_RUN_ID`, else a hash of
       * git.originUrl (or of the clone's origin while git.pushIntegration is on), else the repository path hash.
       * Checked at startup against 1 to 64 characters of [A-Za-z0-9_-]. See specs/state-backend "Run id per deployment".
       */
      runId: z.string().optional(),
      /**
       * postgres only: the schema that holds the store's tables, created at start when absent. Unset: `orchestrator`
       * (see `storeSchemaOf`). Read from the config file at start only; no environment variable or flag sets it, and
       * it is never a runtime override. Checked at startup against the name rule (`storeSchemaError`). A changed value
       * starts an empty run in the new schema. Ignored under sqlite. See specs/state-backend "Store schema key".
       */
      schema: z.string().optional(),
      /** The oldest unflushed batch may be this old before the daemon exits. A worker lease must outlast it by the margin of leaseCoversFlushDeadline. */
      flushDeadlineMs: z.number().int().positive().default(120_000),
    })
    .default({}),
  /** Graph reload behaviour. See specs/agent-protocol "Payload change notice". */
  graph: z
    .object({
      /** Notify a live launch when a compatible reload changed its task's payload. */
      payloadChangedNotice: z.boolean().default(true),
    })
    .default({}),
  /** Agent proposals. See specs/operator-control "Proposals". */
  proposals: z
    .object({
      /** An accepted proposal joins every gated milestone whose closure contains the proposer. */
      joinMilestone: z.boolean().default(true),
    })
    .default({}),
  /** Stuck detection and the base-moved notice. See specs/health-monitoring. */
  health: z
    .object({
      /** Idle time before a launch is flagged stuck and nudged; 0 disables. */
      stuckAfterMs: z.number().int().nonnegative().default(15 * 60_000),
      /** Idle time before a stuck launch is failed; 0 disables. */
      stuckFailAfterMs: z.number().int().nonnegative().default(45 * 60_000),
      /** How long a submitted task's process may keep running so the runner can write its usage; 0 reaps at once. See specs/health-monitoring "Usage accounting". */
      reportGraceMs: z.number().int().nonnegative().default(120_000),
      baseMovedNotice: z.boolean().default(true),
      /** Launches per task that died of `startupContended` and are relaunched without charging a retry; later ones count. Unset is DEFAULT_CONTENDED_RETRIES. See specs/task-lifecycle "Retry and exhaustion". */
      contendedRetries: z.number().int().nonnegative().optional(),
      /** Two notes of the daemon's clock further apart than this are a gap, left out of the stuck limits, the launch time budget and leases; 0 turns the rule off. Read at start. Unset is DEFAULT_GAP_AFTER_MS. See specs/health-monitoring "Gap in the daemon's clock". */
      gapAfterMs: z.number().int().nonnegative().optional(),
      /** How long after a gap nothing is admitted, resumed, spawned or verified; 0 turns the hold off. Read at start. Unset is DEFAULT_GAP_HOLD_MS. See specs/health-monitoring "Hold after a gap". */
      gapHoldMs: z.number().int().nonnegative().optional(),
    })
    .default({}),
  /**
   * Launches that share a provider account or API limit draw from a named pool. A launch belongs to the first pool whose
   * `runners` and `models` it matches (an omitted list matches all), else to a pool named by its runner kind.
   * See specs/scheduling-policy "Provider limit pools".
   */
  limits: z
    .object({
      pools: z
        .array(
          z.object({
            name: z.string().min(1),
            runners: z.array(z.enum(RUNNER_KINDS)).optional(),
            models: z.array(z.string().min(1)).optional(),
          }),
        )
        .default([])
        .refine((pools) => new Set(pools.map((p) => p.name)).size === pools.length, { message: 'limits.pools names must be unique' })
        // INVARIANT: a runner-kind name is the fallback pool of launches no configured pool matches; a configured pool of that name would absorb them.
        .refine((pools) => pools.every((p) => !(RUNNER_KINDS as readonly string[]).includes(p.name)), { message: 'limits.pools names must not be a runner kind; those name the fallback pools' }),
      /** Hold applied when a limit failure names no reset time; 0 holds nothing. Unset is DEFAULT_LIMIT_RESET_MS. */
      defaultResetMs: z.number().int().nonnegative().optional(),
    })
    .default({}),
  /** Wall time per launch and cost per run. */
  budgets: z
    .object({
      /** 0 disables. */
      maxLaunchMs: z.number().int().nonnegative().default(2 * 3600_000),
      /** 0 means unlimited. */
      maxRunCostUsd: z.number().nonnegative().default(0),
      /** USD per million tokens by model, for launches whose runner reports tokens but no cost. See specs/health-monitoring "Run cost budget". */
      prices: z.record(anyModelSchema, priceSchema).default({}),
    })
    .default({}),
  /** Cuts of the review index, read at daemon start; a request parameter overrides each for one call. See specs/operator-control "Review bundle". */
  review: z
    .object({
      /** File lines of the diff stat the index keeps; the totals line is always kept. */
      statLines: z.number().int().nonnegative().default(40),
      /** UTF-16 units of each task summary the index keeps. */
      summaryChars: z.number().int().nonnegative().default(400),
    })
    .default({}),
  /** Tracker mirroring policy. See specs/tracker-sync. */
  tracker: z
    .object({
      /** auto: only when a tracker was recorded at import; always; never. */
      enabled: z.enum(['auto', 'always', 'never']).default('auto'),
      /** Drainer rejections before an effect is marked failed. */
      maxAttempts: z.number().int().positive().default(3),
      /** The parent issue goes in progress when its first child task starts. */
      parentInProgress: z.boolean().default(true),
      commentOnDone: z.boolean().default(false),
      commentOnFail: z.boolean().default(false),
      /** When a task's issue becomes done: at publication, or when its gated milestone is accepted. */
      doneAt: z.enum(['integration', 'milestoneAccepted']).default('integration'),
      /** The run skill relays human comments under a question as the answer. */
      answersFromComments: z.boolean().default(true),
      /** Tracker identities whose comments may be relayed as answers; empty means the account recorded as `tracker.assignee`. */
      answerAuthors: z.array(z.string().trim().min(1)).default([]),
      /** Daemon-clock time after the last tracker read when the wait digest reports a refresh as due; 0 never reports one. */
      refreshMs: z.number().int().nonnegative().default(0),
    })
    .default({}),
  /** Admission order and the scope filter. See specs/scheduling-policy. */
  scheduling: z
    .object({
      /** Stages applied as one stable lexicographic sort over ready candidates; ties keep graph file order. */
      order: z.array(z.enum(stageNames)).default(['criticalPath', 'priority', 'fifo']),
      /** Defer a candidate whose declared scope overlaps the scope of a task holding a slot. */
      scopes: z.boolean().default(true),
    })
    .default({}),
  /** The daemon's own life. See specs/operator-control "Idle exit" and specs/pull-runner "Release". */
  daemon: z
    .object({
      /** Quiet time, with no session attached unless exitWhileAttached, before the daemon exits on its own; 0 disables. */
      idleExitMs: z.number().int().nonnegative().default(600_000),
      /** Count an attached session as activity (false) or let the daemon exit while one is attached (true). */
      exitWhileAttached: z.boolean().default(false),
      /** Kept releases a task may absorb before a release with keep spends an attempt; 0 means unlimited. */
      maxKeptReleases: z.number().int().nonnegative().default(3),
    })
    .default({}),
  /** Brief template slots: name -> { source, required, minLength }. */
  briefSlots: z
    .record(
      z.object({
        source: z.string(),
        required: z.boolean().default(true),
        minLength: z.number().int().nonnegative().default(1),
      }),
    )
    .default({
      description: { source: 'description', required: true, minLength: 1 },
      acceptanceCriteria: { source: 'acceptanceCriteria', required: true, minLength: 1 },
    }),
});

export type Config = z.infer<typeof configSchema>;

export function checkCommandForTask(config: Pick<Config, 'checkCommand' | 'taskCheckCommands'>, taskId: string): string | undefined {
  const commands = config.taskCheckCommands;
  return commands && Object.hasOwn(commands, taskId) ? commands[taskId] : config.checkCommand;
}

/**
 * Why `runner.access: remote` cannot run under this configuration and runner mode: one line per unmet condition, empty
 * when it can (or under `local`). See specs/pull-runner "Access modes".
 */
export function remoteAccessProblems(cfg: Pick<Config, 'runner' | 'git' | 'prepareCommand' | 'apiBaseUrl'>, mode: string = cfg.runner.mode): string[] {
  if (cfg.runner.access !== 'remote') return [];
  const problems: string[] = [];
  if (mode !== 'pull') problems.push(`runner.mode must be pull, not ${mode}`);
  if (!cfg.git.pushIntegration) problems.push('git.pushIntegration must be true');
  if (cfg.prepareCommand !== undefined) problems.push('prepareCommand must be unset');
  // A remote brief names apiBaseUrl as the API: the bind address is not reachable from another machine. See specs/agent-protocol "Standalone brief".
  if (!cfg.apiBaseUrl) problems.push('apiBaseUrl must be set to the URL remote workers reach the daemon at');
  // A remote worker commits and pushes its own work: no daemon holds its tree to commit it. See specs/pull-runner "Remote run requirements".
  const kind = cfg.runner.kind;
  if (commitPolicyOfKind(cfg, kind) === 'daemon') problems.push(`the commit policy of runner.kind ${kind} must be agent, not daemon (set ${commitKey(kind)}: agent)`);
  return problems;
}

/** The commit policy a runner kind's configuration gives: each kind's descriptor derives its default when unset. See specs/worker-runners "Sandbox and commit policy". */
export function commitPolicyOfKind(cfg: Pick<Config, 'runner'>, kind: (typeof RUNNER_KINDS)[number]): CommitPolicy {
  const d = descriptorOf(kind);
  const block: Record<string, unknown> = { ...cfg.runner[d.namespace] };
  const raw = block['commit'];
  return raw === 'agent' || raw === 'daemon' ? raw : d.defaultCommit(block);
}

const commitKey = (kind: (typeof RUNNER_KINDS)[number]): string => `runner.${descriptorOf(kind).namespace}.commit`;

/** The startup refusal for `remoteAccessProblems`, naming each unmet condition; undefined when there are none. */
export function remoteAccessError(cfg: Pick<Config, 'runner' | 'git' | 'prepareCommand' | 'apiBaseUrl'>, mode?: string): string | undefined {
  const problems = remoteAccessProblems(cfg, mode);
  return problems.length ? `runner.access remote refused: ${problems.join('; ')}` : undefined;
}

/**
 * The startup refusal of `verifier.mode: remote`: it needs `runner.access: remote` (which itself needs a pull run,
 * `git.pushIntegration`, no prepare command and `apiBaseUrl`). Undefined when the mode can run. See specs/verifier-pool
 * "Verifier mode: start refusal".
 */
export function remoteVerifierError(cfg: Pick<Config, 'runner'> & { verifier?: Config['verifier'] }): string | undefined {
  if (cfg.verifier?.mode !== 'remote') return undefined;
  return cfg.runner.access === 'remote' ? undefined : 'verifier.mode remote refused: runner.access must be remote';
}

/** What a caller may pass before defaults apply: every defaulted key optional, nested blocks partial. */
export type ConfigInput = z.input<typeof configSchema>;

export function defaultConfig(overrides: ConfigInput = {}): Config {
  return configSchema.parse(overrides);
}

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  clearStoreUrlFileCache,
  leaseCoversFlushDeadline,
  minLeaseTtlMs,
  readStoreUrlFile,
  redactedStore,
  redactUrl,
  storeDurabilityWarning,
  StoreUrlError,
  storeUrlSource,
  type StoreUrlSource,
  urlSecrets,
  withStoreEnv,
} from './config-store.js';
import { DEFAULT_STORE_SCHEMA, storeSchemaError } from './state/pg/schema.js';

export {
  clearStoreUrlFileCache,
  leaseCoversFlushDeadline,
  minLeaseTtlMs,
  readStoreUrlFile,
  redactedStore,
  redactUrl,
  storeDurabilityWarning,
  StoreUrlError,
  storeUrlSource,
  type StoreUrlSource,
  urlSecrets,
  withStoreEnv,
};

/** The schema in force for the Postgres store's tables: `store.schema`, else `DEFAULT_STORE_SCHEMA`. */
export function storeSchemaOf(store: Pick<Config['store'], 'schema'>): string {
  return store.schema ?? DEFAULT_STORE_SCHEMA;
}

/** Load a YAML/JSON config file; relative paths resolve against the file's directory. Under `store.kind: postgres` the URL sources of `withStoreEnv` fill `store.url`. */
export async function loadConfig(file: string, env: NodeJS.ProcessEnv = process.env): Promise<Config> {
  const text = await readFile(file, 'utf8');
  const raw = (parseYaml(text) ?? {}) as Record<string, unknown>;
  const cfg = withStoreEnv(configSchema.parse(raw), env);
  const base = path.dirname(path.resolve(file));
  const abs = (p: string) => (path.isAbsolute(p) ? p : path.resolve(base, p));
  return { ...cfg, repoPath: abs(cfg.repoPath), graphPath: abs(cfg.graphPath), dataDir: abs(cfg.dataDir) };
}

/**
 * Why the store block cannot start, or undefined. Under `postgres` the schema name must follow the rule
 * (`storeSchemaError`), a URL is required, and the worker lease must outlast the flush deadline by a stated margin
 * (`minLeaseTtlMs`): a lease may not run out while the records that granted or renewed it are still unflushed.
 * Under `sqlite` nothing is checked, `store.schema` included. See specs/state-backend "Lease margin above the flush
 * deadline" and "Store schema key".
 */
export function storeConfigError(cfg: Pick<Config, 'store' | 'leaseTtlMs'>): string | undefined {
  if (cfg.store.kind !== 'postgres') return undefined;
  const schemaError = cfg.store.schema !== undefined ? storeSchemaError(cfg.store.schema) : undefined;
  if (schemaError) return schemaError;
  if (!cfg.store.url) return 'store.kind is postgres but no database URL is set: set store.url, store.urlFile, DATABASE_URL_FILE or DATABASE_URL';
  if (!leaseCoversFlushDeadline(cfg.leaseTtlMs, cfg.store.flushDeadlineMs)) {
    const min = minLeaseTtlMs(cfg.store.flushDeadlineMs);
    const every = renewEveryMsOf(cfg.leaseTtlMs);
    return (
      `leaseTtlMs (${cfg.leaseTtlMs}) is too short for store.flushDeadlineMs (${cfg.store.flushDeadlineMs}): ` +
      `a worker renews every ${every}ms, so a stall may begin with ${cfg.leaseTtlMs - every}ms of lease left, and the lease must outlast the deadline by one more renewal interval; ` +
      `raise leaseTtlMs to at least ${min} (three times the deadline) or lower store.flushDeadlineMs`
    );
  }
  return undefined;
}

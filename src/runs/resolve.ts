/**
 * Layered configuration: argument, file, pinned (the integration branch only),
 * detected, default. Scalars take the first layer; the allow list composes.
 * Every value carries its provenance. See specs/toolchain-discovery
 * "Resolution order and provenance".
 */
import { z } from 'zod';
import { type Config, configSchema, redactUrl, storeSchemaOf, storeUrlSource, type StoreUrlSource } from '../config.js';
import { hasAllowedToolsSlot, hasEffortSlot, hasModelSlot } from '../runner/command.js';
import { storeWithholding } from './childEnv.js';
import { DEFAULT_PROFILE_EQUIVALENCE_DIGEST, matrixDigestOf, policyDigestOf, profileEquivalenceConfigSchema } from '../runner/equivalence-config.js';
import type { ProfileEquivalencePolicy } from '../runner/equivalence.js';
import { RUNNER_NAMESPACES, type RunnerNamespace } from '../runner/registry.js';
import {
  anyModelSchema,
  CODEX_SANDBOXES,
  COMMIT_POLICIES,
  type CodexSandbox,
  type CommitPolicy,
  defaultCodexCommit,
  type Effort,
  effortSchema,
  effortSchemaFor,
  isModelNameFor,
  modelSchemaFor,
  OPENCODE_DATA_DIRS,
  OPENCODE_PERMISSIONS,
  type OpenCodeDataDir,
  type OpenCodePermission,
  RUNNER_KINDS,
  type RunnerKind,
} from '../runner/selection.js';
import type { ToolchainRecord } from '../toolchain/detect.js';
import { type AllowedToolsParts, composeAllowedTools, isSafeRule } from '../toolchain/tools.js';

export const OVERRIDABLE_KEYS = [
  'checkCommand',
  'integrationBranch',
  'capacity',
  'allowedTools',
  'runnerCommand',
  'runnerKind',
  'model',
  'effort',
  ...RUNNER_NAMESPACES,
  'budgets',
  'health',
  'profileEquivalence',
] as const;
export type OverridableKey = (typeof OVERRIDABLE_KEYS)[number];
export const START_ONLY_KEYS: readonly OverridableKey[] = ['integrationBranch'];

type LimitBlock = 'budgets' | 'health';

/** A limit in milliseconds: an integer from 0 to Number.MAX_SAFE_INTEGER; 0 disables it. */
const limitMs = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const rule = z.string().refine(isSafeRule, (r) => ({ message: `rule ${JSON.stringify(r)} must not be empty or contain a double quote, backslash, dollar sign, or backtick` }));

const claudeOverridesSchema = z
  .object({
    model: modelSchemaFor('claude-code').nullable().optional(),
    effort: effortSchemaFor('claude-code').nullable().optional(),
    commit: z.enum(COMMIT_POLICIES).nullable().optional(),
  })
  .strict();

const codexOverridesSchema = z
  .object({
    model: modelSchemaFor('codex').nullable().optional(),
    effort: effortSchemaFor('codex').nullable().optional(),
    sandbox: z.enum(CODEX_SANDBOXES).nullable().optional(),
    commit: z.enum(COMMIT_POLICIES).nullable().optional(),
    command: z.string().min(1).nullable().optional(),
    networkAccess: z.boolean().nullable().optional(),
  })
  .strict();

const opencodeOverridesSchema = z
  .object({
    model: modelSchemaFor('opencode').nullable().optional(),
    effort: effortSchemaFor('opencode').nullable().optional(),
    commit: z.enum(COMMIT_POLICIES).nullable().optional(),
    command: z.string().min(1).nullable().optional(),
    permission: z.enum(OPENCODE_PERMISSIONS).nullable().optional(),
    dataDir: z.enum(OPENCODE_DATA_DIRS).nullable().optional(),
  })
  .strict();

const agyOverridesSchema = z
  .object({
    model: modelSchemaFor('agy').nullable().optional(),
    effort: effortSchemaFor('agy').nullable().optional(),
    commit: z.enum(COMMIT_POLICIES).nullable().optional(),
    command: z.string().min(1).nullable().optional(),
    printTimeoutSec: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();

/**
 * An override document: a value sets the key, null clears it. The stored document
 * keeps model and effort per kind under `claude`, `codex` and `opencode`; the flat
 * `model` and `effort` are accepted in a patch and bound to the kind in force when
 * it is written. An unbound flat `model` takes any kind's shape and applies only to
 * a kind whose shape it has.
 */
export const overridesSchema = z
  .object({
    checkCommand: z.string().min(1).nullable().optional(),
    integrationBranch: z.string().min(1).nullable().optional(),
    capacity: z.number().int().positive().nullable().optional(),
    allowedTools: z.array(rule).nullable().optional(),
    runnerCommand: z.string().min(1).nullable().optional(),
    runnerKind: z.enum(RUNNER_KINDS).nullable().optional(),
    model: anyModelSchema.nullable().optional(),
    effort: effortSchema.nullable().optional(),
    claude: claudeOverridesSchema.nullable().optional(),
    codex: codexOverridesSchema.nullable().optional(),
    opencode: opencodeOverridesSchema.nullable().optional(),
    agy: agyOverridesSchema.nullable().optional(),
    budgets: z.object({ maxLaunchMs: limitMs.nullable().optional() }).strict().nullable().optional(),
    health: z.object({ stuckAfterMs: limitMs.nullable().optional(), stuckFailAfterMs: limitMs.nullable().optional() }).strict().nullable().optional(),
    /** The whole provider profile equivalence policy: never merged per leaf, so a value replaces the object and null restores the file or the default. */
    profileEquivalence: profileEquivalenceConfigSchema.nullable().optional(),
  })
  .strict();
export type Overrides = z.infer<typeof overridesSchema>;

export type Source = 'argument' | 'file' | 'pinned' | 'detected' | 'default' | 'unresolved' | 'composed';

export interface Provenance {
  checkCommand: Source;
  integrationBranch: Source;
  capacity: Source;
  runnerCommand: Source;
  runnerKind: Source;
  allowedTools: Source;
  model: Source;
  effort: Source;
}

export interface ResolveInputs {
  /** The parsed configuration (file plus defaults, paths already absolute). */
  base: Config;
  /** The file as written, without defaults; absent when there is no file. */
  fileRaw?: Record<string, unknown>;
  detected?: { toolchain?: ToolchainRecord; integrationBranch?: string };
  /** The integration branch pinned in the store for the run. */
  pinned?: string;
}

export interface ConfigLeaf<T> {
  value: T;
  source: Source;
}

/** The Claude Code runner's policy leaves, resolved whichever kind is in force. */
export interface ClaudeLeaves {
  commit: ConfigLeaf<CommitPolicy>;
}

/** The Codex runner's leaves, resolved whichever kind is in force. */
export interface CodexLeaves {
  model: ConfigLeaf<string>;
  effort: ConfigLeaf<Effort>;
  command: ConfigLeaf<string | undefined>;
  sandbox: ConfigLeaf<CodexSandbox>;
  /** Unset in the file and the overrides, derived from the resolved sandbox (`defaultCodexCommit`). */
  commit: ConfigLeaf<CommitPolicy>;
  networkAccess: ConfigLeaf<boolean | undefined>;
  ignoreUserConfig: ConfigLeaf<boolean>;
  ephemeral: ConfigLeaf<boolean>;
}

/** The OpenCode runner's leaves, resolved whichever kind is in force. */
export interface OpenCodeLeaves {
  model: ConfigLeaf<string>;
  effort: ConfigLeaf<Effort>;
  command: ConfigLeaf<string | undefined>;
  /** `agent` by default: no sandbox stands between the agent and git. */
  commit: ConfigLeaf<CommitPolicy>;
  permission: ConfigLeaf<OpenCodePermission>;
  dataDir: ConfigLeaf<OpenCodeDataDir>;
  ignoreUserConfig: ConfigLeaf<boolean>;
  pure: ConfigLeaf<boolean>;
  snapshots: ConfigLeaf<boolean>;
}

/** The Antigravity (`agy`) runner's leaves, resolved whichever kind is in force. */
export interface AgyLeaves {
  model: ConfigLeaf<string>;
  effort: ConfigLeaf<Effort>;
  command: ConfigLeaf<string | undefined>;
  commit: ConfigLeaf<CommitPolicy>;
  printTimeoutSec: ConfigLeaf<number>;
}

export interface Resolved {
  config: Config;
  provenance: Provenance;
  /** The runner kind in force. See specs/worker-runners. */
  kind: ConfigLeaf<RunnerKind>;
  /** The allow list; composed for claude-code only, empty and not applied for the other kinds. */
  allowedTools: { value: string[]; parts: AllowedToolsParts; applied: boolean };
  /** The run default model and effort of the kind in force; `applied` is whether that kind's template carries the slot. See specs/model-selection. */
  model: { value: string; applied: boolean };
  effort: { value: Effort; applied: boolean };
  claude: ClaudeLeaves;
  codex: CodexLeaves;
  opencode: OpenCodeLeaves;
  agy: AgyLeaves;
  /** The launch time budget in force. See specs/toolchain-discovery "Limit leaves in the resolved configuration record". */
  budgets: BudgetLeaves;
  /** The stuck limits in force. */
  health: HealthLeaves;
  /** The provider profile equivalence policy in force, with its source, matrix revision and digests. */
  profileEquivalence: ProfileEquivalenceLeaf;
  toolchain: ToolchainRecord | undefined;
  needsConfig: OverridableKey[];
  overrides: Overrides;
  inputs: ResolveInputs;
}

export interface BudgetLeaves {
  maxLaunchMs: ConfigLeaf<number>;
}

export interface HealthLeaves {
  stuckAfterMs: ConfigLeaf<number>;
  stuckFailAfterMs: ConfigLeaf<number>;
}

/**
 * `runner.profileEquivalence` as resolved: one whole object from one layer (argument, else file, else default), never
 * merged per field. `revision` is the matrix revision it names, `digest` the content digest of the defaults-filled
 * policy (key order ignored), and `matrixDigest` the content digest of that bundled matrix revision.
 */
export interface ProfileEquivalenceLeaf extends ConfigLeaf<ProfileEquivalencePolicy> {
  revision: string;
  digest: string;
  matrixDigest: string | undefined;
}

/** The policy leaf: argument over file over default, compared by digest when an in-memory config stands for the file. */
function profileEquivalenceLeaf(argument: ProfileEquivalencePolicy | null | undefined, fileSets: boolean, base: ProfileEquivalencePolicy, noFile: boolean): ProfileEquivalenceLeaf {
  const value = argument ?? base;
  const digest = policyDigestOf(value);
  const source: Source = argument !== undefined && argument !== null ? 'argument' : fileSets || (noFile && digest !== DEFAULT_PROFILE_EQUIVALENCE_DIGEST) ? 'file' : 'default';
  return { value, source, revision: value.matrix, digest, matrixDigest: matrixDigestOf(value.matrix) };
}

const DEFAULTS = configSchema.parse({});

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fileHas(raw: Record<string, unknown> | undefined, key: string): boolean {
  return raw !== undefined && raw[key] !== undefined && raw[key] !== null;
}

/** The file's `runner` block as written. */
function fileRunnerBlock(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const runner = raw?.['runner'];
  return isObject(runner) ? runner : {};
}

/** The file's `runner.<namespace>` block as written. */
function fileRunner(raw: Record<string, unknown> | undefined, ns: RunnerNamespace): Record<string, unknown> {
  const block = fileRunnerBlock(raw)[ns];
  return isObject(block) ? block : {};
}

/** The file's `budgets` or `health` block as written. */
function fileLimits(raw: Record<string, unknown> | undefined, block: LimitBlock): Record<string, unknown> {
  const b = raw?.[block];
  return isObject(b) ? b : {};
}

/** A scalar leaf: argument over file over default; an in-memory config with no file stands for the file layer. */
function leaf<T>(argument: T | null | undefined, fileSets: boolean, base: T, fallback: T, noFile: boolean): ConfigLeaf<T> {
  if (argument !== undefined && argument !== null) return { value: argument, source: 'argument' };
  return { value: base, source: fileSets || (noFile && base !== fallback) ? 'file' : 'default' };
}

const EMPTY_PARTS: AllowedToolsParts = { default: [], detected: [], file: [], argument: [] };

export function resolveLayers(inputs: ResolveInputs, overrides: Overrides = {}): Resolved {
  const { base, fileRaw, detected, pinned } = inputs;
  const provenance = {} as Provenance;
  const noFile = fileRaw === undefined;

  // An in-memory config with no file (the harnesses) stands for the file layer.
  const fileCheck = fileRaw === undefined || fileHas(fileRaw, 'checkCommand') ? base.checkCommand : undefined;
  const checkCommand = overrides.checkCommand ?? fileCheck ?? detected?.toolchain?.checkCommand;
  provenance.checkCommand = overrides.checkCommand ? 'argument' : fileCheck !== undefined ? 'file' : detected?.toolchain?.checkCommand ? 'detected' : 'unresolved';

  let integrationBranch: string;
  if (overrides.integrationBranch) {
    integrationBranch = overrides.integrationBranch;
    provenance.integrationBranch = 'argument';
  } else if (fileHas(fileRaw, 'integrationBranch')) {
    integrationBranch = base.integrationBranch;
    provenance.integrationBranch = 'file';
  } else if (pinned) {
    integrationBranch = pinned;
    provenance.integrationBranch = 'pinned';
  } else if (detected?.integrationBranch) {
    integrationBranch = detected.integrationBranch;
    provenance.integrationBranch = 'detected';
  } else if (fileRaw === undefined && base.integrationBranch !== DEFAULTS.integrationBranch) {
    integrationBranch = base.integrationBranch;
    provenance.integrationBranch = 'file';
  } else {
    integrationBranch = base.integrationBranch;
    provenance.integrationBranch = 'default';
  }

  const capacity = overrides.capacity ?? base.capacity;
  provenance.capacity = overrides.capacity ? 'argument' : fileHas(fileRaw, 'capacity') || (fileRaw === undefined && base.capacity !== DEFAULTS.capacity) ? 'file' : 'default';

  const runnerCommand = overrides.runnerCommand ?? base.runnerCommand;
  provenance.runnerCommand = overrides.runnerCommand ? 'argument' : fileHas(fileRaw, 'runnerCommand') || (fileRaw === undefined && base.runnerCommand !== DEFAULTS.runnerCommand) ? 'file' : 'default';

  const kind = leaf(overrides.runnerKind, fileHas(fileRunnerBlock(fileRaw), 'kind'), base.runner.kind, DEFAULTS.runner.kind, noFile);
  provenance.runnerKind = kind.source;

  // Model and effort per kind; a flat key in an unbound document stands for the kind in force.
  // A flat model of another kind's shape (an unbound `provider/model` under claude-code) does not apply.
  const flat = (k: RunnerKind) => (k === kind.value ? { model: isModelNameFor(k, overrides.model) ? overrides.model : undefined, effort: overrides.effort } : {});
  const claudeFile = fileRunner(fileRaw, 'claude');
  const codexFile = fileRunner(fileRaw, 'codex');
  const opencodeFile = fileRunner(fileRaw, 'opencode');
  const agyFile = fileRunner(fileRaw, 'agy');
  const claudeModel = leaf(flat('claude-code').model ?? overrides.claude?.model, fileHas(claudeFile, 'model'), base.runner.claude.model, DEFAULTS.runner.claude.model, noFile);
  const claudeEffort = leaf<Effort>(flat('claude-code').effort ?? overrides.claude?.effort, fileHas(claudeFile, 'effort'), base.runner.claude.effort, DEFAULTS.runner.claude.effort, noFile);
  const c = base.runner.codex;
  const d = DEFAULTS.runner.codex;
  const o = overrides.codex ?? {};
  const claude: ClaudeLeaves = {
    commit: leaf(overrides.claude?.commit, fileHas(claudeFile, 'commit'), base.runner.claude.commit, DEFAULTS.runner.claude.commit, noFile),
  };
  const sandbox = leaf(o.sandbox, fileHas(codexFile, 'sandbox'), c.sandbox, d.sandbox, noFile);
  // Derived from the sandbox in force, so a sandbox override moves the default with it. See specs/worker-runners "Sandbox and commit policy".
  const derivedCommit = defaultCodexCommit(sandbox.value);
  const codex: CodexLeaves = {
    model: leaf(flat('codex').model ?? o.model, fileHas(codexFile, 'model'), c.model, d.model, noFile),
    effort: leaf<Effort>(flat('codex').effort ?? o.effort, fileHas(codexFile, 'effort'), c.effort, d.effort, noFile),
    command: leaf(o.command, fileHas(codexFile, 'command'), c.command, d.command, noFile),
    sandbox,
    commit: leaf<CommitPolicy>(o.commit, fileHas(codexFile, 'commit'), c.commit ?? derivedCommit, derivedCommit, noFile),
    networkAccess: leaf(o.networkAccess, fileHas(codexFile, 'networkAccess'), c.networkAccess, d.networkAccess, noFile),
    ignoreUserConfig: leaf(undefined, fileHas(codexFile, 'ignoreUserConfig'), c.ignoreUserConfig, d.ignoreUserConfig, noFile),
    ephemeral: leaf(undefined, fileHas(codexFile, 'ephemeral'), c.ephemeral, d.ephemeral, noFile),
  };
  const oc = base.runner.opencode;
  const od = DEFAULTS.runner.opencode;
  const oo = overrides.opencode ?? {};
  const opencode: OpenCodeLeaves = {
    model: leaf(flat('opencode').model ?? oo.model, fileHas(opencodeFile, 'model'), oc.model, od.model, noFile),
    effort: leaf<Effort>(flat('opencode').effort ?? oo.effort, fileHas(opencodeFile, 'effort'), oc.effort, od.effort, noFile),
    command: leaf(oo.command, fileHas(opencodeFile, 'command'), oc.command, od.command, noFile),
    commit: leaf<CommitPolicy>(oo.commit, fileHas(opencodeFile, 'commit'), oc.commit, od.commit, noFile),
    permission: leaf<OpenCodePermission>(oo.permission, fileHas(opencodeFile, 'permission'), oc.permission, od.permission, noFile),
    dataDir: leaf<OpenCodeDataDir>(oo.dataDir, fileHas(opencodeFile, 'dataDir'), oc.dataDir, od.dataDir, noFile),
    ignoreUserConfig: leaf(undefined, fileHas(opencodeFile, 'ignoreUserConfig'), oc.ignoreUserConfig, od.ignoreUserConfig, noFile),
    pure: leaf(undefined, fileHas(opencodeFile, 'pure'), oc.pure, od.pure, noFile),
    snapshots: leaf(undefined, fileHas(opencodeFile, 'snapshots'), oc.snapshots, od.snapshots, noFile),
  };
  const ag = base.runner.agy;
  const agd = DEFAULTS.runner.agy;
  const ago = overrides.agy ?? {};
  const agy: AgyLeaves = {
    model: leaf(flat('agy').model ?? ago.model, fileHas(agyFile, 'model'), ag.model, agd.model, noFile),
    effort: leaf<Effort>(flat('agy').effort ?? ago.effort, fileHas(agyFile, 'effort'), ag.effort, agd.effort, noFile),
    command: leaf(ago.command, fileHas(agyFile, 'command'), ag.command, agd.command, noFile),
    commit: leaf<CommitPolicy>(ago.commit, fileHas(agyFile, 'commit'), ag.commit, agd.commit, noFile),
    printTimeoutSec: leaf(ago.printTimeoutSec, fileHas(agyFile, 'printTimeoutSec'), ag.printTimeoutSec, agd.printTimeoutSec, noFile),
  };
  // The limits: argument over file over default. The file's nested blocks are read as written, and an override of 0 is an argument.
  const healthFile = fileLimits(fileRaw, 'health');
  const budgetsFile = fileLimits(fileRaw, 'budgets');
  const health: HealthLeaves = {
    stuckAfterMs: leaf(overrides.health?.stuckAfterMs, fileHas(healthFile, 'stuckAfterMs'), base.health.stuckAfterMs, DEFAULTS.health.stuckAfterMs, noFile),
    stuckFailAfterMs: leaf(overrides.health?.stuckFailAfterMs, fileHas(healthFile, 'stuckFailAfterMs'), base.health.stuckFailAfterMs, DEFAULTS.health.stuckFailAfterMs, noFile),
  };
  const budgets: BudgetLeaves = {
    maxLaunchMs: leaf(overrides.budgets?.maxLaunchMs, fileHas(budgetsFile, 'maxLaunchMs'), base.budgets.maxLaunchMs, DEFAULTS.budgets.maxLaunchMs, noFile),
  };
  const profileEquivalence = profileEquivalenceLeaf(overrides.profileEquivalence, fileHas(fileRunnerBlock(fileRaw), 'profileEquivalence'), base.runner.profileEquivalence, noFile);
  const isCodex = kind.value === 'codex';
  const isOpenCode = kind.value === 'opencode';
  const isAgy = kind.value === 'agy';
  const model = isCodex ? codex.model : isOpenCode ? opencode.model : isAgy ? agy.model : claudeModel;
  const effort = isCodex ? codex.effort : isOpenCode ? opencode.effort : isAgy ? agy.effort : claudeEffort;
  provenance.model = model.source;
  provenance.effort = effort.source;

  // Allow-list composition is claude-code only. The Codex and OpenCode built-in templates carry the model and effort slots; a template from the file or an argument is read for them.
  const allowedTools = kind.value !== 'claude-code'
    ?{ value: [], parts: EMPTY_PARTS, applied: false }
    : {
        ...composeAllowedTools({
          record: detected?.toolchain,
          deriveTools: typeof claudeFile['deriveTools'] === 'boolean' ? claudeFile['deriveTools'] : base.runner.claude.deriveTools,
          fileRules: Array.isArray(claudeFile['allowedTools']) ? claudeFile['allowedTools'].map(String) : base.runner.claude.allowedTools,
          argumentRules: overrides.allowedTools ?? [],
        }),
        applied: hasAllowedToolsSlot(runnerCommand),
      };
  provenance.allowedTools = 'composed';
  const template = isCodex ? codex.command.value : isOpenCode ? opencode.command.value : isAgy ? agy.command.value : runnerCommand;
  const modelApplied = template === undefined ? true : hasModelSlot(template);
  const effortApplied = template === undefined ? true : hasEffortSlot(template);

  const needsConfig: OverridableKey[] = checkCommand === undefined ? ['checkCommand'] : [];
  return {
    config: {
      ...base,
      checkCommand,
      integrationBranch,
      capacity,
      runnerCommand,
      runner: {
        ...base.runner,
        kind: kind.value,
        claude: { ...base.runner.claude, model: claudeModel.value, effort: claudeEffort.value, commit: claude.commit.value },
        codex: { ...c, model: codex.model.value, effort: codex.effort.value, command: codex.command.value, sandbox: codex.sandbox.value, commit: codex.commit.value, networkAccess: codex.networkAccess.value },
        opencode: {
          ...oc,
          model: opencode.model.value,
          effort: opencode.effort.value,
          command: opencode.command.value,
          commit: opencode.commit.value,
          permission: opencode.permission.value,
          dataDir: opencode.dataDir.value,
        },
        agy: {
          ...ag,
          model: agy.model.value,
          effort: agy.effort.value,
          command: agy.command.value,
          commit: agy.commit.value,
          printTimeoutSec: agy.printTimeoutSec.value,
        },
        profileEquivalence: profileEquivalence.value,
      },
      health: { ...base.health, stuckAfterMs: health.stuckAfterMs.value, stuckFailAfterMs: health.stuckFailAfterMs.value },
      budgets: { ...base.budgets, maxLaunchMs: budgets.maxLaunchMs.value },
    },
    provenance,
    kind,
    allowedTools,
    model: { value: model.value, applied: modelApplied },
    effort: { value: effort.value, applied: effortApplied },
    claude,
    codex,
    opencode,
    agy,
    budgets,
    health,
    profileEquivalence,
    toolchain: detected?.toolchain,
    needsConfig,
    overrides,
    inputs,
  };
}

/** The report shape shared by `status`, `GET /v1/config`, the start result, and `config.json`. */
export interface ConfigReport {
  resolvedAt: number;
  repo: string;
  config: {
    checkCommand: ConfigLeaf<string | undefined>;
    integrationBranch: ConfigLeaf<string>;
    capacity: ConfigLeaf<number>;
    runnerCommand: ConfigLeaf<string>;
    runnerKind: ConfigLeaf<RunnerKind>;
    allowedTools: ConfigLeaf<string[]> & { parts: AllowedToolsParts; applied: boolean };
    model: ConfigLeaf<string> & { applied: boolean };
    effort: ConfigLeaf<Effort> & { applied: boolean };
    claude: ClaudeLeaves;
    codex: CodexLeaves;
    opencode: OpenCodeLeaves;
    agy: AgyLeaves;
    budgets: BudgetLeaves;
    health: HealthLeaves;
    profileEquivalence: ProfileEquivalenceLeaf;
  };
  toolchain: ToolchainRecord | undefined;
  overrides: Overrides;
  needsConfig: OverridableKey[];
  /** The store block, file and environment only; the URL without its password. See specs/state-backend "Store selection". */
  store: StoreReport;
}

export interface StoreReport {
  kind: 'sqlite' | 'postgres';
  url?: string;
  urlSource?: StoreUrlSource;
  /** Under postgres only: the schema that holds the tables, `orchestrator` when the file sets none. See specs/state-backend "Store schema key". */
  schema?: string;
  flushDeadlineMs: number;
  /** Whether this process withholds the database variables from its children. See specs/state-backend "Withholding follows the store". */
  withholdsDatabaseVariables: boolean;
}

/** The printed store block of a resolution: never the password. */
export function storeReportOf(resolved: Pick<Resolved, 'config' | 'inputs'>): StoreReport {
  const s = resolved.config.store;
  const source = storeUrlSource(resolved.config, resolved.inputs.fileRaw);
  return {
    kind: s.kind,
    ...(s.url ? { url: redactUrl(s.url) } : {}),
    ...(source ? { urlSource: source } : {}),
    ...(s.kind === 'postgres' ? { schema: storeSchemaOf(s) } : {}),
    flushDeadlineMs:s.flushDeadlineMs, withholdsDatabaseVariables: storeWithholding() };
}

/** The compact form appended as the `config.resolved` event. */
export function configSummary(report: ConfigReport): Record<string, unknown> {
  const c = report.config;
  return {
    checkCommand: c.checkCommand,
    integrationBranch: c.integrationBranch,
    capacity: c.capacity,
    runnerCommand: { source: c.runnerCommand.source },
    runnerKind: c.runnerKind,
    allowedTools: { source: c.allowedTools.source, count: c.allowedTools.value.length, applied: c.allowedTools.applied, parts: Object.fromEntries(Object.entries(c.allowedTools.parts).map(([k, v]) => [k, v.length])) },
    model: c.model,
    effort: c.effort,
    budgets: c.budgets,
    health: c.health,
    profileEquivalence: { mode: c.profileEquivalence.value.mode, revision: c.profileEquivalence.revision, source: c.profileEquivalence.source, digest: c.profileEquivalence.digest, matrixDigest: c.profileEquivalence.matrixDigest },
    toolchain: report.toolchain ? { kinds: report.toolchain.kinds, checkCommand: report.toolchain.checkCommand, checkFrom: report.toolchain.checkFrom, packageManager: report.toolchain.packageManager } : undefined,
    needsConfig: report.needsConfig,
    overrides: Object.keys(report.overrides),
    store: report.store,
  };
}

export {
  type ApplyResult,
  applyOverridePatch,
  foldRunnerArgs,
  mergeOverrides,
  NAMESPACE_OF,
  OVERRIDE_BLOCKS,
  parseOverridePatch,
  parseSetFlags,
  type PatchResult,
  readOverrides,
  stuckPairProblem,
} from './overrides.js';

export type SetConfigResult =
  | { ok: true; applied: OverridableKey[]; report: ConfigReport }
  | { ok: false; status: 400; key: string; error: string }
  | { ok: false; status: 409; startOnly: OverridableKey[]; error: string }
  | { ok: false; status: 409; wouldEnd: WouldEnd[]; error: string };

/** A live launch a limit change would end on the next tick. See specs/operator-control "Configuration route: a change that would end a live launch". */
export type WouldEnd =
  | { taskId: string; launchId: string; limit: 'budgets.maxLaunchMs'; value: number; elapsedMs: number }
  | { taskId: string; launchId: string; limit: 'health.stuckFailAfterMs'; value: number; idleMs: number };

export function reportOf(resolved: Resolved, now: number): ConfigReport {
  return {
    resolvedAt: now,
    repo: resolved.config.repoPath,
    config: {
      checkCommand: { value: resolved.config.checkCommand, source: resolved.provenance.checkCommand },
      integrationBranch: { value: resolved.config.integrationBranch, source: resolved.provenance.integrationBranch },
      capacity: { value: resolved.config.capacity, source: resolved.provenance.capacity },
      runnerCommand: { value: resolved.config.runnerCommand, source: resolved.provenance.runnerCommand },
      runnerKind: resolved.kind,
      allowedTools: { value: resolved.allowedTools.value, source: 'composed', parts: resolved.allowedTools.parts, applied: resolved.allowedTools.applied },
      model: { value: resolved.model.value, source: resolved.provenance.model, applied: resolved.model.applied },
      effort: { value: resolved.effort.value, source: resolved.provenance.effort, applied: resolved.effort.applied },
      claude: resolved.claude,
      codex: resolved.codex,
      opencode: resolved.opencode,
      agy: resolved.agy,
      budgets: resolved.budgets,
      health: resolved.health,
      profileEquivalence: resolved.profileEquivalence,
    },
    toolchain: resolved.toolchain,
    overrides: resolved.overrides,
    needsConfig: resolved.needsConfig,
    store: storeReportOf(resolved),
  };
}

/**
 * The orchestrator: sole writer of the overlay. Agents and humans submit intents
 * (agentCall / operator methods); the tick applies transitions and drives launches.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prerequisiteBodySchema } from '../agent/contract.js';
import { secretEquals, secretHash, secretMatchesHash } from '../agent/auth.js';
import { alwaysValid, type BriefValidator, noRemediation, type Remediator } from '../brief/validate.js';
import { composeBrief, renewEveryMsOf } from '../brief/compose.js';
import { remoteBrief } from '../launch/launch.js';
import { scrubCarry } from '../brief/lost.js';
import { checkSubmission, optionalFullSha, remoteSealedSha } from '../agent/seal.js';
import { crashPoint } from '../crash.js';
import { checkCommandForTask, commitPolicyOfKind, type Config, DEFAULT_CONTENDED_RETRIES, DEFAULT_GAP_AFTER_MS, DEFAULT_LIMIT_RESET_MS, DEFAULT_GAP_HOLD_MS, remoteAccessError, remoteVerifierError, RUNNER_ACCESSES, type RunnerAccess, storeDurabilityWarning } from '../config.js';
import { type Gap, GapClock, noteIntervalMs } from '../health/gaps.js';
import { classifyReload, type ReloadReason } from '../graph/diff.js';
import { GraphValidationError, parseGraph } from '../graph/load.js';
import type { Graph, GraphNode, Id } from '../graph/model.js';
import * as q from '../graph/query.js';
import type { GraphSource } from '../graph/source.js';
import { limitFailureOf, limitResetAt } from '../limits/index.js';
import { activeHolds, type ExhaustedPool, exhaustedPools, markExhausted, poolOf, runnerHold } from '../limits/index.js';
import type { AgentRunner, RunnerFailure, TokenUsage, Usage } from '../runner/runner.js';
import {
  type AttemptContext, failedWorkOf,
  type BlockedReason,
  defaultEntry,
  type Entry,
  type FailedReason,
  type Overlay,
  type PrerequisiteRef,
  type Question,
  type RevisionContext,
  type Status,
  type StatusKind,
  type InterruptedContext,
} from '../state/status.js';
import { git } from '../workspace/git.js';
import { destinationConflict, dispatchSlots, exactInventoryMatch, readTicket, type Consumer } from '../launch/dispatch.js';
import { readDestination } from '../runs/destination.js';
import { accessOf, cachedContext, type Attachment, commitPolicyOf, type Launch, type RunnerMode, runIdOf, runnerOf, setRunId, type Store, type TrackerRecord, trackerOf, type VerifierJob } from '../state/store.js';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { CascadeStep } from '../graph/query.js';
import type { ReloadClassification } from '../graph/diff.js';
import { type Actor, applyTransition } from '../state/transitions.js';
import { NO_CLAIM, type VerifierBackend, VerifierStoppedError, verifyJobEnded } from '../verify/job.js';
import { Origin, OriginConfigError, OriginFetchError } from '../workspace/origin.js';
import { RemoteWorkspace, workspaceByAccess } from '../workspace/remote-workspace.js';
import { gateOnDurable, RUNNER_METHODS, StoreFatalError, storeLag, VERIFIER_METHODS, waitDurable, WORKSPACE_METHODS } from '../state/gate.js';
import type { BriefInput, FallbackReport, SealResult, Workspace } from '../workspace/workspace.js';
import type { Logger, OrchestratorCore } from './core.js';
import { heldField, heldReport, recordHeld, withoutHeld } from './held.js';
import { countByKind } from './usage-facts.js';
import { chainPolicy, type Deferral, claimGated, holdClaims, type Policy, outOfScopeReport, publishJob } from './schedule.js';
import { pidAlive, SubprocessRunner } from '../runner/subprocess.js';
import { MultiRunner } from '../runner/multi.js';
import { DEFAULT_AVAILABILITY_TTL_MS, type ProbeInput, probeRunner, type RunnerAvailability, RunnerAvailabilityCache } from '../runner/availability.js';
import { DEFAULT_CODEX_COMMAND, DEFAULT_OPENCODE_COMMAND } from '../runner/command.js';
import { runTick } from './tick.js';
import { clearPrepareRetry, defaultPrepareRunner, pendingPrepareRetries, type PrepareJob, type PrepareRunner, startPrepareCommand, stopPrepareJobs } from '../launch/prepare.js';
import { deriveEffects } from '../tracker/effects.js';
import { clearOwnership, ownershipPending } from '../tracker/ownership.js';
import { accountBoundUsage, boundAccountingRoute, budgetOverrides, ceilingUsd, costByTask, elapsedMs, exceedsTimeBudget, priceFor, priceUsage, runCostUsd, tokensOf, type UsageDiscrepancy, usageDiscrepancies, type UsageReport, unmeteredLaunches, unpricedLaunches } from '../health/budgets.js';
import { applyFingerprint, recordSignal } from '../health/progress.js';
import { agentIntegerError, announceLaunchShimReady, diagnoseLaunchExit, heartbeatFingerprintError, noteShimContact, workerShimFields } from './shim-ready.js';
import { exceedsStuckFail, humanDiagnoser, idleMsOf, type StuckDiagnoser } from '../health/stuck.js';
import { applyOverridePatch, type ConfigReport, configSummary, type OverridableKey, type Overrides, readOverrides, reportOf, type Resolved, resolveLayers, type SetConfigResult, START_ONLY_KEYS, type WouldEnd } from '../runs/resolve.js';
import { buildAliasRegistry, mapEffort, targetModel } from '../runner/coding-v1.js';
import { captureSource, declaredControl, exactSelection, matchRule, resolveProfile, routeKey, routeOf, type SourceDefault, spawnAlternatives, type SpawnAlternative, type SpawnUnmapped } from '../runner/resolve-profile.js';
import type { ExecutionProfile, ResolutionResult } from '../runner/equivalence.js';
import {
  activeBinding,
  artifactDigest,
  type BindingArtifacts,
  BindingCrash,
  type BindingFailureCode,
  type BindingFaultPoint,
  type BindingRollbackReason,
  backoffFor,
  bindingOf,
  isBindingScratch,
  type ModeChangeBlocker,
  modeChangeBlockers,
  retargetRefusal,
  executionConstraintRefusal,
  targetKeyOf,
  undelivered,
  unexpiredBinding,
  boundFields,
  boundView,
  briefBindingOf,
  launchProfileResolution,
  profileResolutionOf,
  substitutionWarningOf,
  type ProfileResolution,
  type SubstitutionWarning,
  completeBinding,
  omissionRecordProblems,
  omissionSafeSettings,
  checkNegotiation,
  checkRunnerFilter,
  credentialHashOf,
  type NegotiationFields,
  type NegotiationRequest,
  negotiatedRecord,
  ownershipRefusal,
  parseNegotiation,
  parseProfileField,
  type PendingBinding,
  pendingBindingFor,
  publicBinding,
  refusal,
  RUNNER_ARTIFACT_FILES,
  staleArtifactProblems,
  stagedName,
} from '../launch/negotiation.js';
import { codexNetworkAccess, type CommitPolicy, type Effort, isRunnerKind, type OpenCodePermission, RUNNER_KINDS, type RunnerKind, type Selection, zeroByKind } from '../runner/selection.js';
import { allowedEnv, isolationEnv } from '../runs/childEnv.js';
import { bashPatterns, openCodePermission } from '../runner/opencode.js';
import { composeAllowedTools } from '../toolchain/tools.js';
import { sessionEndMatches } from '../runs/ancestry.js';
import type { ShutdownCaller } from '../runs/runDir.js';
import type { ToolchainRecord } from '../toolchain/detect.js';
import { PUSH_REFUSED, pushRetryDue, recordPushRetry } from '../verify/push-retry.js';
import { renewVerifyLeases, verifyJobChanged, wakeVerifyWaiters } from '../verify/claims.js';
import { type KindWork, type WorkCounts, type WorkRunFacts, workByKindOf, workVerdict } from './verdict.js';
import { claimRunnerBlocks, claimSettingsOf, kindDefaultsOf, runnerTemplatesOf, sourceDefaultsOf } from './claim-harness.js';

/** The triggers that remove a task's prepare retry entry. See specs/pull-runner "Prepare failure limit". */
const PREPARE_RETRY_RESETS: ReadonlySet<string> = new Set(['unblock', 'reopen', 'uncancel', 'cascade']);

export const questionSchema = z.object({
  kind: z.enum(['needsDecision', 'needsAccess', 'impossible', 'dependencyCancelled', 'outOfScope', 'insufficientSpec', 'milestoneRejected']),
  message: z.string().min(1),
  options: z.array(z.string()).optional(),
});

/** A follow-up task an agent proposes; a human accepts it into the graph. See specs/agent-protocol "Proposals in the report". */
export const proposalSchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  acceptanceCriteria: z.array(z.string().min(1)).min(1),
  deps: z.array(z.string().min(1)).optional(),
  scope: z.array(z.string()).optional(),
  labels: z.array(z.string()).optional(),
});

export const submitBodySchema = z.object({
  summary: z.string().min(1),
  interfaces: z.array(z.string()).default([]),
  decisions: z.array(z.string()).default([]),
  deviations: z.array(z.string()).default([]),
  followUps: z.array(z.string()).default([]),
  tests: z.array(z.string()).default([]),
  acceptance: z.array(z.object({ criterion: z.string(), evidence: z.string() })).default([]),
  noChanges: z.object({ justification: z.string().min(1) }).optional(),
  proposals: z.array(proposalSchema).default([]),
});

// `.int()` admits 1e30; a count must be a safe integer. See specs/agent-protocol "Integer fields".
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export {
  agentIntegerError, heartbeatFingerprintError,
};

/** A 400 naming the first bad field of a worker usage body, or undefined when it parses. Checked before anything is written. */
export function workerUsageError(body: unknown): ApiResponse | undefined {
  const parsed = workerUsageBodySchema.safeParse(body);
  if (parsed.success) return undefined;
  const first = parsed.error.issues[0]!;
  return { status: 400, body: { ok: false, error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), field: first.path.join('.') } };
}

/** The body of `POST /v1/launches/:id/usage`. See specs/pull-runner "Worker usage". */
export const workerUsageBodySchema = z.object({
  workerId: z.string().min(1),
  usage: z
    .object({
      tokens: z.object({ input: count, cachedInput: count.optional(), cacheWriteInput: count.optional(), output: count, reasoningOutput: count.optional() }).strict(),
      model: z.string().min(1).optional(),
      costUsd: z.number().nonnegative().optional(),
      /** The backend that served it, when the runner or gateway reports one (OpenRouter's provider, a local base URL); checked against a bound endpoint policy. */
      backend: z.object({ endpoint: z.string().min(1).optional(), baseUrl: z.string().url().optional() }).strict().optional(),
    })
    .strict(),
});

export type ReopenResult =
  | { ok: true; reset: CascadeStep[] }
  | { ok: false; reason: string; blockers?: Id[]; publishing?: Id };

/** How often a resolution pass for deferred verifier jobs is tried while origin cannot be fetched. */
const DEFERRED_RETRY_MS = 1000;
/** Failure kinds of a check run that a gap in the daemon's clock may have caused. See specs/integration-pipeline "Failed check across a gap". */
const GAP_REQUEUE_KINDS: ReadonlySet<string> = new Set(['checkFailed', 'checkTimeout']);

/**
 * The answer to a refused seal. A dirty worktree, a launch branch missing from origin, and another tip on origin than
 * the reported one answer 409; origin that cannot be fetched answers 503. See specs/agent-protocol "Submission sealing"
 * and specs/remote-workspace "Seal".
 */
export function sealRefusal(seal: Exclude<SealResult, { ok: true }>): ApiResponse {
  if ('dirty' in seal) return { status: 409, body: { error: 'dirtyWorktree', files: seal.dirty } };
  const { ok: _ok, ...detail } = seal;
  const status = seal.reason === 'branchNotPushed' || seal.reason === 'shaMismatch' ? 409 : 503;
  return { status, body: { error: seal.reason, ...detail } };
}

/** The inbox's answer to a caller that went away during its durable wait: nobody reads it, and nothing was removed. */
const INBOX_CALLER_GONE: ApiResponse = { status: 499, body: { error: 'the caller went away; the notices stay for the next read' } };

export { StoreFatalError };

/** Thrown by the verifier progress callback when its job was dropped mid-flight. */
export class JobDroppedError extends Error {
  constructor(public readonly jobId: string) {
    super(`job ${jobId} was dropped`);
    this.name = 'JobDroppedError';
  }
}

/**
 * Thrown by the remote wait when its job left `checking` without a result, as a job that lost its verifier three
 * times does: the row holds its outcome already. See specs/verifier-pool "Verify lease: cycle cap".
 */
export class JobEndedError extends Error {
  constructor(public readonly jobId: string, public readonly status: string) {
    super(`job ${jobId} ended ${status} while it waited for a result`);
    this.name = 'JobEndedError';
  }
}

export const failBodySchema = z.object({
  tried: z.string().default(''),
  why: z.string().min(1),
  whatWouldUnblock: z.string().default(''),
});

export type AgentOp = 'heartbeat' | 'report' | 'block' | 'prerequisite' | 'inbox' | 'log';

interface ClaimRequest {
  /** Internal grant from the selected Codex batch adapter. Never accepted from a claim HTTP body. */
  codexBatch?: boolean;
  workerId: string;
  taskId?: Id;
  offerId?: string;
  receiptKey?: string;
  access?: string;
  attachment?: string;
  runner?: unknown;
  native?: boolean;
  negotiation?: NegotiationFields;
  /** The bearer credential the request presented (empty or absent in laptop mode); a negotiated binding records its hash. Never logged. */
  credential?: string;
}

export interface ApiResponse {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
  /** Non-JSON content, such as the graph viewer assets or Prometheus metrics. */
  raw?: { contentType: string; text: string };
}

/** The counts behind GET /v1/metrics; see Orchestrator.demandMetrics. */
export interface DemandMetrics {
  paused: boolean;
  /** By runner kind and by launch access: a remote pool's worker claims only remote launches. */
  claimable: Record<RunnerKind, Record<RunnerAccess, number>>;
  held: Record<RunnerKind, Record<RunnerAccess, number>>;
  preparing: Record<RunnerKind, number>;
  workerDemand: Record<RunnerKind, Record<RunnerAccess, number>>;
  verifyQueued: number;
  verifyOffered: number;
  verifyInFlight: number;
  verifierDemand: number;
}

export interface OrchestratorDeps {
  store: Store;
  config: Config;
  graphSource: GraphSource;
  runner: AgentRunner;
  workspace: Workspace;
  verifier: VerifierBackend;
  policy?: Policy;
  briefValidator?: BriefValidator;
  remediator?: Remediator;
  stuckDiagnoser?: StuckDiagnoser;
  clock?: () => number;
  log?: Logger;
  apiBaseUrl?: string;
  /** The boot-time resolution with its inputs; defaults to the config alone with no detection. See specs/toolchain-discovery. */
  resolved?: Resolved;
}

/** A requested spawn profile whose runner is confirmed missing. See docs/spawn-runner-availability.md. */
export interface RunnerUnavailableEntry {
  runner: RunnerKind;
  model: string;
  effort?: Effort;
  reason: RunnerAvailability['reason'];
  detail: string;
  /** Unstarted tasks held before launch (spawn mode). */
  held: number;
  /** Claimable launches the daemon does not spawn while the runner is missing (spawn and mixed). */
  parked: number;
  tasks: number;
  sample: Id[];
  /** Proposals only: none is applied. */
  alternatives: SpawnAlternative[];
  unmapped: SpawnUnmapped[];
}

export interface RunnerAvailabilityReport {
  mode: RunnerMode;
  cacheMs: number;
  runners: RunnerAvailability[];
  unavailable: RunnerUnavailableEntry[];
}

/** Where a task's model or effort comes from: its payload, or the kind's leaf. See specs/model-selection "Profile sources of a task". */
export type ProfileSource = 'task' | 'argument' | 'file' | 'default';
export type ProfileKey = 'model' | 'effort';
const PROFILE_KEYS: readonly ProfileKey[] = ['model', 'effort'];
/** At most this many task ids per `status.profiles` entry. */
const PROFILE_SAMPLE = 5;
type LeafSource = Exclude<ProfileSource, 'task'>;
interface KindFacts {
  modelSource: LeafSource;
  effortSource: LeafSource;
  modelApplied: boolean;
  effortApplied: boolean;
}
export interface ProfileContext {
  hold: boolean;
  mode: RunnerMode;
}
export interface TaskProfile {
  runner: RunnerKind;
  model: string;
  effort: Effort;
  modelSource: ProfileSource;
  effortSource: ProfileSource;
  /** The keys whose value would come from a built-in default while the hold is on; `model` before `effort`. */
  missing: ProfileKey[];
}
export interface ProfileEntry extends TaskProfile {
  held: boolean;
  tasks: number;
  sample: Id[];
}
export interface ProfileHeldEntry {
  runner: RunnerKind;
  missing: ProfileKey[];
  tasks: number;
}

/** A launch's final binding provenance as a spread: `{ profileResolution }`, or nothing for an exact launch (task 5.1). */
function withResolution(l: Launch): { profileResolution?: ProfileResolution } {
  const r = launchProfileResolution(l);
  return r ? { profileResolution: r } : {};
}

/** An exhausted pool with the count of tasks it holds back. */
export interface LimitPoolReport extends ExhaustedPool {
  held: number;
}

export interface StatusReport {
  finished: boolean;
  stalled: boolean;
  paused: boolean;
  graphRev: string | undefined;
  graphRejected: { reasons: string[] } | undefined;
  byStatus: Record<StatusKind, Id[]>;
  external: Array<{ id: Id; done: boolean }>;
  stallRoots: Id[];
  awaitingReview: Id[];
  /** The tasks among `awaitingReview`: submitted and awaiting the verifier, not a human. */
  verifying: Id[];
  openQuestions: Id[];
  liveLaunches: Array<{
    launchId: string;
    taskId: Id;
    pid?: number;
    elapsedMs: number;
    progressAt?: number;
    lastSignal?: string;
    idleMs: number;
    stuck: boolean;
    costUsd?: number;
    tokens?: TokenUsage;
    /** Kept releases the task had absorbed when this launch was created. */
    interruptions: number;
    /** Fixed when the launch was prepared. See specs/model-selection. */
    runner: RunnerKind;
    model?: string;
    effort?: Effort;
    /**
     * A negotiated launch's final provenance (provider-profile-equivalence 5.1); absent for an exact launch. Its
     * `runner`, `model` and `effort` above are the bound ones; an omission binding has no `effort`.
     */
    profileResolution?: ProfileResolution;
  }>;
  /**
   * One entry per launch with a translated binding, live or not, in creation order: the warning id, the effort outcome
   * (`preserved`, `remapped` or `unadjustable`) and the message. See docs/profile-resolution-provenance.md.
   */
  substitutionWarnings: SubstitutionWarning[];
  /** Health: flagged tasks, why admission is paused, cost and the configured budgets. See specs/health-monitoring. */
  stuck: Id[];
  pausedReason: PausedReason | undefined;
  /**
   * `unpricedLaunches`: launches with tokens and no cost, outside `runUsd`. See specs/health-monitoring "Run cost budget".
   * `unmeteredLaunches`: ended or revoked launches that had an agent and hold no usage at all; their cost is unknown.
   * See specs/operator-control "Status report: unmetered launches".
   */
  cost: { runUsd: number; byTask: Record<Id, number>; ceilingUsd: number | undefined; overrides: number; unpricedLaunches: number; unmeteredLaunches: number; usageDiscrepancies?: UsageDiscrepancy[] };
  tokens: { run: TokenUsage; byTask: Record<Id, TokenUsage> };
  budgets: { maxLaunchMs: number; maxRunCostUsd: number; stuckAfterMs: number; stuckFailAfterMs: number };
  foreignCommits: string[];
  runDir: string;
  graphPath: string;
  daemonPid: number;
  daemonUrl: string;
  /** The highest durable event sequence number, the cursor for /v1/events. See specs/state-backend "Durable cursor in the status". */
  latestSeq: number;
  /** How far the durable copy of the state trails the image. See specs/state-backend "Durability". */
  storeLagMs: number;
  storePendingBatches: number;
  /** Pending agent proposals awaiting a human. See specs/operator-control "Status report: proposals". */
  proposals: Array<{ id: string; taskId: Id; title: string }>;
  /** Pull runner: the mode in force, parked launches in claim order, and the workers holding launches. See specs/operator-control "Status report: workers". */
  runner: { mode: RunnerMode; claimWindowMs: number; confirmProfile: boolean };
  /** Every unstarted task's profile, grouped, with the hold's verdict. See specs/operator-control "Status report: profiles". */
  profiles: ProfileEntry[];
  /** Spawn-runner diagnoses and the requested profiles they hold. See docs/spawn-runner-availability.md. */
  runnerAvailability: RunnerAvailabilityReport;
  claimable: Id[];
  /** Parked launches per runner kind, so a worker can tell whether any of them is for a CLI it runs. */
  claimableByKind: Record<RunnerKind, number>;
  /** Tasks whose launch is being prepared (`preparing` or `launching`), oldest first. See specs/operator-control "Status report: launches being prepared". */
  preparing: Id[];
  /** Unstarted tasks with a prepare retry entry, by `retryAt`, then task id. */
  prepareRetry: Array<{ taskId: Id; failures: number; retryAt: number }>;
  /** Per runner kind, the launches being prepared plus the tasks in `prepareRetry`; every kind present. */
  preparingByKind: Record<RunnerKind, number>;
  /** Per runner kind, whether a worker loop has work in sight, with the counts behind it; every kind present. See specs/operator-control "Work verdict". */
  workByKind: Record<RunnerKind, KindWork>;
  workers: Array<{ id: string; launchId: string; taskId: Id; claimedAt: number; native?: { coordinator: string; child?: string }; shimReady?: boolean; shimContacted?: boolean }>;
  /** Tracker sync: the recorded tracker, pending effects, and effects that failed at the retry cap. */
  tracker: TrackerRecord | undefined;
  outboxPending: number;
  trackerErrors: TrackerError[];
  /** Tasks waiting for the tracker to confirm ownership before launch. */
  ownershipPending: Id[]; outOfScope: Array<{ taskId: Id; files: string[] }>;
  heldForAccept?: Array<{ taskId: Id; jobId: string; holdId: string; files: string[] }>;
  /** Candidates skipped by the scope filter in the last admission pass; empty while paused. See specs/operator-control "Status report: deferred candidates". */
  deferred: Deferral[];
  /** Pools held by a provider limit until their reset; see `limitPools`. */
  limitPools: LimitPoolReport[];
  /** The daemon's own life: quiescence, idle time, and the configured window. See specs/operator-control "Idle exit". */
  idle: { quiescent: boolean; idleMs: number; exitAfterMs: number };
  /** Live session attachments and the claimed launches each holds. See specs/operator-control "Session attachments". */
  attachments: Array<Pick<Attachment, 'id' | 'pids' | 'since' | 'session'> & { launches: string[] }>;
  /** The effective configuration with provenance, the detection record, and the keys still unresolved. See specs/operator-control "Status report: configuration". */
  config: ConfigReport['config'];
  toolchain: ToolchainRecord | undefined;
  needsConfig: OverridableKey[];
}

export interface TrackerError {
  id: number;
  taskId: Id;
  kind: string;
  attempts: number;
  error: string | undefined;
}

export type PausedReason = 'operator' | 'costBudget';

const silentLog: Logger = { info() {}, warn() {}, error() {} };

interface Waiter {
  seq: number;
  resolve: (r: ApiResponse) => void;
}

export class Orchestrator implements OrchestratorCore {
  readonly store: Store;
  readonly config: Config;
  readonly runner: AgentRunner;
  readonly workspace: Workspace;
  readonly verifier: VerifierBackend;
  readonly policy: Policy;
  readonly briefValidator: BriefValidator;
  readonly remediator: Remediator;
  readonly stuckDiagnoser: StuckDiagnoser;
  readonly log: Logger;
  readonly graphSource: GraphSource;
  apiBaseUrl: string;
  foreignCommits: string[] = [];
  /** Set by the daemon entrypoint; the shutdown route calls it after responding. */
  requestShutdown: ((reason: 'idle' | 'stop', reap?: boolean, by?: ShutdownCaller) => void) | undefined;
  /** Set by the daemon entrypoint: rewrites config.json after an accepted override. */
  onConfigChanged: ((report: ConfigReport) => void) | undefined;
  /** The boot-time resolution; `effective()` re-applies the durable overrides over its inputs. */
  private readonly boot: Resolved;
  private configMemo: { key: string; resolved: Resolved } | undefined;
  /** Per-kind model and effort facts, keyed on the same override text as `configMemo`. */
  private kindFactsMemo: { key: string; facts: Map<RunnerKind, KindFacts> } | undefined;
  private readonly heldJobsLogged = new Set<string>();
  /**
   * Jobs recovery could not decide because origin could not be fetched: kept off the verifier and decided by a
   * later resolution pass. See specs/crash-recovery "Origin lookup before commit lost".
   */
  readonly deferredJobs = new Set<string>();
  /**
   * Launch ids whose worktree removal after an applied verifier job left it behind; drainVerification retries each on
   * every tick until it is gone. See specs/integration-pipeline "Worktree removal on publish".
   */
  readonly pendingRemovals = new Set<string>();
  /**
   * Launch branches and commits startup recovery found missing from the clone (a fresh clone). No brief names them.
   * See specs/crash-recovery "Context naming lost work".
   */
  readonly lostRefs = new Set<string>();
  private deferredTriedAt = Number.NEGATIVE_INFINITY;
  /** The integration branch's remote when `git.pushIntegration` is on; shared by the workspace and the verifier. */
  readonly origin: Origin | undefined;
  /** Models already warned about as having tokens but no price. */
  private readonly unpricedModelsLogged = new Set<string>();
  /** The inbox read in progress per launch; see `handleInbox`. */
  private readonly inboxReads = new Map<string, Promise<void>>();

  private readonly clock: () => number;
  private _graph: Graph | undefined;
  private _deferred: Deferral[] = [];
  /** Idle exit accounting. See specs/operator-control "Idle exit". */
  private readonly startedAt: number;
  private lastActivityAt: number;
  private inFlightRequests = 0;
  private _graphRejected: { reasons: string[]; codes?: string[] } | undefined;
  private readonly waiters = new Map<string, Waiter[]>();
  private verifierInFlight: Promise<void> | undefined;
  private wakeResolve: (() => void) | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** Gaps in the daemon's clock and the hold after one. See specs/health-monitoring "Gap in the daemon's clock". */
  private readonly gapClock: GapClock;
  private noteTimer: NodeJS.Timeout | undefined;
  /** Set by `stop()` and idle exit; read by the prepare command, which starts nothing once it is set. */
  stopping = false;
  /** Prepare commands running, by launch id; memory only. See specs/pull-runner "Prepare command". */
  readonly prepareJobs = new Map<string, PrepareJob>();
  /** Runs a prepare command; tests replace it. */
  prepareRunner: PrepareRunner;
  /** How long `stop()` waits for the prepare commands it aborted, in all. */
  prepareStopWaitMs = 5000;
  /** Checks one runner kind without executing anything (src/runner/availability.ts); tests replace it. */
  runnerProbe: (input: ProbeInput) => Promise<RunnerAvailability> = (input) => probeRunner(input, { now: () => this.now() });
  /** Spawn-runner diagnoses per kind, cached briefly on adapter, template and PATH. See provider-profile-equivalence task 2.4. */
  readonly runnerAvailability: RunnerAvailabilityCache;
  /** The runner as given, before the durability gate: its adapters say which kinds run a command. */
  private readonly rawRunner: AgentRunner;
  /** Tasks whose runner-unavailable warning was emitted, with the diagnosis it named; memory only. */
  private readonly runnerHoldNoted = new Map<Id, string>();
  private ticking: Promise<void> | undefined;

  constructor(deps: OrchestratorDeps) {
    this.store = deps.store;
    this.config = deps.config;
    // Durability before effects: every call out waits until what was committed before it is durable. See specs/state-backend.
    // Origin as the source of truth: one shared remote for the workspace and the verifier. See specs/integration-pipeline "Origin as source of truth".
    const origin = this.config.git.pushIntegration
      ? new Origin({ repo: this.config.repoPath, integrationBranch: this.config.integrationBranch, url: this.config.git.originUrl, fetchIntervalMs: this.config.git.fetchIntervalMs, remoteTimeoutMs: this.config.git.remoteTimeoutMs })
      : undefined;
    (deps.workspace as { useOrigin?: (o: Origin | undefined) => void }).useOrigin?.(origin);
    (deps.verifier as { useOrigin?: (o: Origin | undefined) => void }).useOrigin?.(origin);
    this.origin = origin;
    this.runner = gateOnDurable(this.store, deps.runner, RUNNER_METHODS);
    this.rawRunner = deps.runner;
    this.runnerAvailability = new RunnerAvailabilityCache({ ttlMs: DEFAULT_AVAILABILITY_TTL_MS, now: () => this.now(), probe: (i) => this.runnerProbe(i) });
    // Launch-side calls go to the workspace of the launch's access; the clone's own workspace keeps the integration branch. See specs/remote-workspace.
    // A remote launch is sealed through origin. See specs/remote-workspace "Seal".
    this.workspace = gateOnDurable(this.store, workspaceByAccess(deps.workspace, new RemoteWorkspace(origin)), WORKSPACE_METHODS);
    this.verifier = gateOnDurable(this.store, deps.verifier, VERIFIER_METHODS);
    this.graphSource = deps.graphSource;
    this.policy = deps.policy ?? chainPolicy(this.config);
    this.briefValidator = deps.briefValidator ?? alwaysValid;
    this.remediator = deps.remediator ?? noRemediation;
    this.stuckDiagnoser = deps.stuckDiagnoser ?? humanDiagnoser;
    this.clock = deps.clock ?? (() => Date.now());
    this.log = deps.log ?? silentLog;
    this.apiBaseUrl = deps.apiBaseUrl ?? 'http://127.0.0.1:0';
    this.boot = deps.resolved ?? resolveLayers({ base: this.config });
    this.prepareRunner = defaultPrepareRunner(this.config.dataDir);
    this.startedAt = this.now();
    this.lastActivityAt = this.startedAt;
    // The gap rule is read at start. Gaps an earlier process wrote count towards awake time from the first reading on;
    // they set no hold. Time during which no daemon process ran is not a gap.
    this.gapClock = new GapClock(this.config.health.gapAfterMs ?? DEFAULT_GAP_AFTER_MS, this.config.health.gapHoldMs ?? DEFAULT_GAP_HOLD_MS);
    if (this.gapClock.enabled) this.gapClock.load(this.store.listEvents({ kind: 'daemon.gap' }).map((e) => ({ from: Number(e.payload?.['from']), to: Number(e.payload?.['to']) })));
    if (!runIdOf(this.store)) setRunId(this.store, randomUUID().slice(0, 16));
  }

  // ---- gaps in the daemon's clock (specs/health-monitoring "Gap in the daemon's clock", "Hold after a gap") ----

  /** Take a note of the clock; memory only. Returns the gap it found, if any. */
  noteClock(): Gap | undefined {
    return this.gapClock.note(this.now());
  }

  /** The time between two instants less the parts inside gaps noted so far, written or not. */
  awakeMs(from: number, to: number): number {
    return this.gapClock.awakeMs(from, to);
  }

  /** Whether nothing may start: inside `health.gapHoldMs` after the end of the latest gap this process noted. Notes the clock first. */
  inHold(): boolean {
    const now = this.now();
    this.gapClock.note(now);
    return this.gapClock.inHold(now);
  }

  /**
   * Write the gaps noted since the last write, in one transaction: one `daemon.gap` event per gap at its end, a fresh
   * lease for every live launch holding a running or waiting task, and the latest gap's end as activity for idle exit.
   * The renewal is not progress: `progressAt`, `lastSignal`, `progressText` and `stuckSince` stay, and no other event
   * is appended. A no-op when nothing is pending. See specs/pull-runner "Lease renewal after a gap".
   */
  recordGaps(): void {
    const pending = [...this.gapClock.pending()];
    if (!pending.length) return;
    this.store.transaction(() => {
      for (const g of pending) this.store.appendEvent({ kind: 'daemon.gap', payload: { from: g.from, to: g.to, gapMs: g.gapMs, holdUntil: g.holdUntil } }, g.to);
      for (const l of this.store.listLaunches({ status: 'live' })) this.renewLease(l);
      renewVerifyLeases(this);
    });
    this.gapClock.written(pending.length);
    this.lastActivityAt = Math.max(this.lastActivityAt, pending.at(-1)!.to);
    for (const g of pending) this.log.warn('the daemon did not run for a while; the gap is left out of limits and leases', { from: g.from, to: g.to, gapMs: g.gapMs, holdUntil: g.holdUntil });
  }

  /** Arm the note timer: every second, or a quarter of `health.gapAfterMs` when shorter. A note that finds a gap wakes the loop. */
  armNoteTimer(): void {
    this.clearNoteTimer();
    if (!this.gapClock.enabled) return;
    this.noteTimer = setInterval(() => {
      if (this.noteClock()) this.wake();
    }, noteIntervalMs(this.gapClock.gapAfterMs));
    this.noteTimer.unref?.();
  }

  clearNoteTimer(): void {
    if (this.noteTimer) clearInterval(this.noteTimer);
    this.noteTimer = undefined;
  }

  // ---- idle exit (specs/operator-control "Idle exit") ----

  /** Nothing a tick would act on: no launch preparing, launching, live, or due to spawn; no verifier job unapplied but one held for the operator; no pending cascade. */
  quiescent(): boolean {
    if (ownershipPending(this).length) return false;
    if (this.store.listLaunches({ status: ['preparing', 'launching', 'live'] }).length) return false;
    // In spawn and mixed modes a parked launch will be spawned by a tick, now or after the window; in pull mode it waits for a worker and is durable.
    if (this.effectiveMode() !== 'pull' && this.store.listLaunches({ status: 'claimable' }).length) return false;
    if (this.store.listJobs({ applied: false }).some((j) => j.status !== 'held')) return false;
    if (this.pendingCascade()) return false;
    // INVARIANT: tasks held by an exhausted pool start at its reset, so the daemon must still be there then.
    if (this.limitPools().some((p) => p.held > 0)) return false;
    // A task waiting out a prepare retry will be launched by a tick, whatever its retryAt says. See specs/pull-runner "Prepare failure limit".
    if (this.config.prepareCommand !== undefined && pendingPrepareRetries(this).length) return false;
    return true;
  }

  requestBegan(): void {
    this.inFlightRequests++;
  }

  /** A probe (`GET /v1/status?probe=1`) never counts as activity. */
  requestEnded(probe: boolean): void {
    this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
    if (!probe) this.lastActivityAt = this.now();
  }

  /** After every tick: a non-quiescent tick, or an attached session while exitWhileAttached is off, is activity. */
  noteTickEnded(): void {
    if (!this.quiescent() || (this.attached() && !this.config.daemon.exitWhileAttached)) this.lastActivityAt = this.now();
  }

  idleMs(): number {
    if (this.inFlightRequests > 0 || !this.quiescent()) return 0;
    if (this.attached() && !this.config.daemon.exitWhileAttached) return 0;
    // A gap is activity, written or not, and nothing is idle while its hold is on. See specs/health-monitoring "Hold after a gap".
    if (this.inHold()) return 0;
    const since = Math.max(this.lastActivityAt, this.gapClock.lastGapEnd() ?? Number.NEGATIVE_INFINITY);
    return Math.max(0, this.now() - since);
  }

  idleExitDue(): boolean {
    const window = this.config.daemon.idleExitMs;
    return window > 0 && this.idleMs() >= window;
  }

  // ---- session attachments (specs/operator-control "Session attachments") ----

  /** Register or refresh a session's attachment; `attachment.started` on first sight or after an end. */
  attach(a: Pick<Attachment, 'id' | 'pids' | 'session'>): ApiResponse {
    const existing = this.store.listAttachments().find((x) => x.id === a.id);
    if (existing?.ended) return { status: 409, body: { error: 'attachment has ended; wait for reconcile before registering again' } };
    if (existing?.session && (a.session?.host !== existing.session.host || a.session.id !== existing.session.id)) {
      return { status: 409, body: { error: 'attachment session identity cannot change or be removed' } };
    }
    const now = this.now();
    this.store.transaction(() => {
      if (!existing || (!existing.session && a.session)) this.store.appendEvent({ kind: 'attachment.started', payload: { ...a } }, now);
      this.store.putAttachment({ ...a, since: existing?.since ?? now });
    });
    return { status: 200, body: { ok: true, ...a, nativeWorkers: 1 } };
  }

  endAttachmentsBySession(session: NonNullable<Attachment['session']>, reason: string): string[] {
    const ended: string[] = [];
    for (const a of this.store.listAttachments()) {
      if (a.session?.host === session.host && a.session.id === session.id && this.endAttachment(a.id, reason)) ended.push(a.id);
    }
    return ended;
  }

  endAttachment(id: string, reason: string): boolean {
    const a = this.store.listAttachments().find((x) => x.id === id);
    if (!a || a.ended) return false;
    this.store.putAttachment({ ...a, ended: { at: this.now(), reason } });
    this.wake();
    return true;
  }

  /**
   * End every live attachment that a session end's chain belongs to. `pids` is the hook's chain: its own pid, then
   * its ancestors. An attachment matches when the nearest posted pid that is also in its chain is the hook's parent or
   * grandparent (`pids[1]` or `pids[2]`); pid 1 never matches. A session nested further down the tree (under a shell
   * or another process) therefore leaves its outer session attached. See specs/operator-control "Session attachments".
   */
  endAttachmentsByPids(pids: number[], reason: string): string[] {
    const ended: string[] = [];
    for (const a of this.store.listAttachments()) {
      if (a.ended || a.session || !sessionEndMatches(pids, a.pids)) continue;
      this.store.putAttachment({ ...a, ended: { at: this.now(), reason } });
      ended.push(a.id);
    }
    if (ended.length) this.wake();
    return ended;
  }

  isLiveAttachment(id: string): boolean {
    const a = this.store.listAttachments().find((x) => x.id === id);
    return Boolean(a && !a.ended);
  }

  /** Live attachments with the claimed launches each holds. */
  attachments(): Array<Pick<Attachment, 'id' | 'pids' | 'since' | 'session'> & { launches: string[] }> {
    const live = this.store.listLaunches({ status: 'live' });
    return this.store
      .listAttachments()
      .filter((a) => !a.ended)
      .map((a) => ({ id: a.id, pids: a.pids, since: a.since, ...(a.session ? { session: a.session } : {}), launches: live.filter((l) => l.worker?.attachment === a.id).map((l) => l.launchId) }));
  }

  /** A session is attached while some live attachment's own process is alive. */
  attached(): boolean {
    return this.store.listAttachments().some((a) => !a.ended && a.pids[0] !== undefined && pidAlive(a.pids[0]));
  }

  /** Attachments found dead or ended: release their launches with keep, then forget them. Runs at reconcile. */
  async sweepAttachments(): Promise<void> {
    const all: Attachment[] = this.store.listAttachments();
    if (!all.length) return;
    for (const a of all) {
      if (!a.ended && !(a.pids[0] !== undefined && pidAlive(a.pids[0]))) this.endAttachment(a.id, 'processDead');
    }
    for (const a of this.store.listAttachments()) {
      if (!a.ended) continue;
      for (const l of this.store.listLaunches({ status: 'live' })) {
        if (l.worker?.attachment !== a.id) continue;
        await this.release(l.launchId, `session ended (${a.ended.reason})`, { keep: true, reasonCode: 'sessionEnded' });
      }
      this.store.transaction(() => {
        this.store.appendEvent({ kind: 'attachment.ended', payload: { id: a.id, pids: a.pids, ...(a.session ? { session: a.session } : {}), reason: a.ended?.reason, since: a.since } }, this.now());
        this.store.deleteAttachment(a.id);
      });
    }
  }

  // ---- OrchestratorCore ----

  now(): number {
    return this.clock();
  }

  graph(): Graph {
    if (!this._graph) throw new Error('graph not loaded');
    return this._graph;
  }

  hasGraph(): boolean {
    return this._graph !== undefined;
  }

  graphRev(): string {
    return this.graph().rev;
  }

  /** Called before a reload of a write the operator just made: an earlier rejection no longer describes the input, and the reload records its own. */
  clearGraphRejection(): void {
    this._graphRejected = undefined;
  }

  graphRejected(): { reasons: string[]; codes?: string[] } | undefined {
    return this._graphRejected;
  }

  /** Puts back the rejection a graph write found, once that write is undone, so a refused candidate is not reported as the standing rejection. */
  restoreGraphRejection(prior: { reasons: string[]; codes?: string[] } | undefined): void {
    this._graphRejected = prior;
  }

  requireNode(id: Id): GraphNode {
    const n = this.graph().nodes.get(id);
    if (!n) throw new Error(`unknown node ${id}`);
    return n;
  }

  entry(id: Id): Entry {
    return this.store.getEntry(id) ?? defaultEntry(this.now());
  }

  /** The runner mode in force: the durable override, else the configured mode. See specs/pull-runner "Runner modes". */
  effectiveMode(): RunnerMode {
    const override = this.store.getKv('runner.mode');
    return override === 'spawn' || override === 'pull' || override === 'mixed' ? override : this.config.runner.mode;
  }

  /**
   * Whether a launch parked now is portable (provider-profile-equivalence 3.5): pull mode in force and the equivalence
   * policy enabled. `parkLaunch` stamps `Launch.portable` from this in its own transaction; only such a launch may be negotiated.
   */
  parksPortable(): boolean {
    return this.effectiveMode() === 'pull' && this.effective().profileEquivalence.value.mode === 'pull-equivalent';
  }

  /**
   * Change the runner mode. A change to a mode with a spawn path (spawn or mixed) is refused while any negotiated
   * binding is pending on a parked launch (provider-profile-equivalence 3.5, pull-runner delta "Binding and mode
   * changes"): the check and the write share one transaction, so no reservation lands between them, and a refusal
   * writes nothing (no event, no override). A completed binding is live and unaffected; the new mode applies to future
   * and unclaimed work only.
   */
  setMode(mode: RunnerMode): { ok: true } | { ok: false; code: 'bindingPending'; mode: RunnerMode; requested: RunnerMode; bindings: ModeChangeBlocker[] } {
    const out = this.store.transaction((): { ok: true } | { ok: false; code: 'bindingPending'; mode: RunnerMode; requested: RunnerMode; bindings: ModeChangeBlocker[] } => {
      if (mode !== 'pull') {
        const bindings = modeChangeBlockers(this.store.listLaunches({ status: 'claimable' }));
        if (bindings.length) return { ok: false, code: 'bindingPending', mode: this.effectiveMode(), requested: mode, bindings };
      }
      this.operatorEvent('mode', undefined, { mode });
      this.store.setKv('runner.mode', mode);
      return { ok: true };
    });
    if (out.ok) this.wake();
    return out;
  }

  // ---- configuration (specs/toolchain-discovery "Runtime overrides and start-only keys") ----

  /** The effective configuration: the boot resolution with the store's override document applied; memoised until the document changes. */
  effective(): Resolved {
    const key = this.store.getKv('config.overrides') ?? '';
    if (this.configMemo?.key === key) return this.configMemo.resolved;
    const resolved = resolveLayers(this.boot.inputs, readOverrides(this.store));
    this.configMemo = { key, resolved };
    return resolved;
  }

  /** The record shape shared by `status`, `GET /v1/config`, and config.json. */
  configReport(): ConfigReport {
    return reportOf(this.effective(), this.now());
  }

  /**
   * Apply an override patch: the whole patch is validated first, a start-only key
   * refuses it whole, and the accepted document is written with its `operator.config`
   * event in one transaction, followed by `config.resolved`, the hook, and a wake.
   */
  setConfig(patch: unknown, opts: { endLive?: boolean } = {}): SetConfigResult {
    // The flat model and effort bind to the kind in force once the patch applies. See specs/toolchain-discovery "Runtime overrides and start-only keys".
    const parsed = applyOverridePatch(this.boot.inputs, readOverrides(this.store), patch ?? {});
    if (!parsed.ok) return { ok: false, status: 400, key: parsed.key, error: `${parsed.key || 'config'}: ${parsed.error}` };
    // Applied keys are named as the caller sent them: a flat model stays `model` though it is stored under its kind.
    const doc = (patch ?? {}) as Record<string, unknown>;
    const keys = Object.keys(doc).filter((k) => doc[k] !== undefined) as OverridableKey[];
    const startOnly = keys.filter((k) => START_ONLY_KEYS.includes(k));
    if (startOnly.length) return { ok: false, status: 409, startOnly, error: `${startOnly.join(', ')} is start-only: pass it to start, which applies it when the daemon is spawned` };
    const next = parsed.next;
    const endLive = opts.endLive === true;
    // A confirmation with nothing to confirm stores nothing.
    if (endLive && !keys.length) return { ok: true, applied: [], report: this.configReport() };
    if (!endLive) {
      const wouldEnd = this.wouldEnd(next);
      if (wouldEnd.length) {
        const named = wouldEnd.map((w) => (w.limit === 'budgets.maxLaunchMs' ? `${w.taskId} (launch ${w.launchId}, ${w.elapsedMs}ms elapsed, budgets.maxLaunchMs ${w.value})` : `${w.taskId} (launch ${w.launchId}, ${w.idleMs}ms idle, health.stuckFailAfterMs ${w.value})`));
        return {
          ok: false,
          status: 409,
          wouldEnd,
          error: `this change would end the live launch of ${named.join('; ')} on the next tick, spending an attempt and losing uncommitted work; nothing was applied: send it again with endLive true (configure endLive, orchestrator-ctl config --end-live) to end them, or choose a value they are within`,
        };
      }
    }
    // Built after every refusal, so a refused patch tells no worker anything.
    const notices = this.limitNotices(next);
    this.store.transaction(() => {
      this.operatorEvent('config', undefined, { patch: parsed.patch, overrides: next, ...(endLive ? { endLive: true } : {}) });
      this.store.setKv('config.overrides', JSON.stringify(next));
      // Written with the document: no worker is told of a limit that is not in force.
      for (const n of notices) this.queueNotice(n.launchId, n.notice);
    });
    const report = this.configReport();
    this.store.appendEvent({ kind: 'config.resolved', payload: configSummary(report) }, this.now());
    this.onConfigChanged?.(report);
    this.wake();
    return { ok: true, applied: keys, report };
  }

  /**
   * The `nudge` notices with `source: 'config'` that a change of the three runtime limits sends, one per affected launch:
   * a `live` or `launching` launch that holds the lease of a `running` or `waiting` task, and a `claimable` launch, whose
   * brief was written before the change. Values in force are compared, not patch keys, so a patch that changes none of
   * the three sends nothing. See specs/agent-protocol "Limit change notice".
   */
  private limitNotices(next: Overrides): Array<{ launchId: string; notice: { kind: string; [k: string]: unknown } }> {
    const values = (c: Config) => ({ 'budgets.maxLaunchMs': c.budgets.maxLaunchMs, 'health.stuckAfterMs': c.health.stuckAfterMs, 'health.stuckFailAfterMs': c.health.stuckFailAfterMs });
    const was = values(this.effective().config);
    const will = values(resolveLayers(this.boot.inputs, next).config);
    const changed = (Object.keys(will) as Array<keyof typeof will>).filter((k) => will[k] !== was[k]);
    if (!changed.length) return [];
    const limits = { budgets: { maxLaunchMs: will['budgets.maxLaunchMs'] }, health: { stuckAfterMs: will['health.stuckAfterMs'], stuckFailAfterMs: will['health.stuckFailAfterMs'] } };
    // The elapsed time leaves out a sleep since the last tick, as the time budget check does.
    this.noteClock();
    const now = this.now();
    const affected = this.store.listLaunches({ status: ['live', 'launching', 'claimable'] }).filter((l) => {
      if (l.status === 'claimable') return true;
      const entry = this.entry(l.taskId);
      return (entry.status.kind === 'running' || entry.status.kind === 'waiting') && entry.lease?.launchId === l.launchId;
    });
    return affected.map((l) => {
      const elapsed = elapsedMs(l, now, this);
      const lines = changed.map((k) => `${k} ${was[k]}ms -> ${will[k]}ms${k === 'budgets.maxLaunchMs' ? ` (this launch has run ${elapsed}ms of it)` : ''}`);
      const message = `The operator changed a limit of this run: ${lines.join('; ')}. 0 means the limit is off. This replaces what your brief states for ${changed.join(' and ')}.`;
      return { launchId: l.launchId, notice: { kind: 'nudge', source: 'config', message, changed, limits } };
    });
  }

  /**
   * The live launches of running tasks that the limits under `next` end now and the limits in force do not, once per
   * limit. Reads the store only, through the comparisons the checks use. See specs/operator-control "Configuration
   * route: a change that would end a live launch".
   */
  private wouldEnd(next: Overrides): WouldEnd[] {
    const before = this.effective().config;
    const after = resolveLayers(this.boot.inputs, next).config;
    const was = { budget: before.budgets.maxLaunchMs, fail: before.health.stuckFailAfterMs };
    const will = { budget: after.budgets.maxLaunchMs, fail: after.health.stuckFailAfterMs };
    // Only these two limits end a launch; a changed health.stuckAfterMs only flags one.
    if (was.budget === will.budget && was.fail === will.fail) return [];
    // A sleep since the last tick is a gap, left out of both times, as at the checks.
    this.noteClock();
    const now = this.now();
    const out: WouldEnd[] = [];
    for (const l of this.store.listLaunches({ status: 'live' })) {
      const entry = this.entry(l.taskId);
      if (entry.status.kind !== 'running' || entry.lease?.launchId !== l.launchId) continue;
      const cur = this.store.getLaunch(l.launchId) ?? l;
      const elapsed = elapsedMs(cur, now, this);
      if (exceedsTimeBudget(elapsed, will.budget) && !exceedsTimeBudget(elapsed, was.budget)) out.push({ taskId: cur.taskId, launchId: cur.launchId, limit: 'budgets.maxLaunchMs', value: will.budget, elapsedMs: elapsed });
      const idle = idleMsOf(cur, now, this);
      if (exceedsStuckFail(idle, will.fail) && !exceedsStuckFail(idle, was.fail)) out.push({ taskId: cur.taskId, launchId: cur.launchId, limit: 'health.stuckFailAfterMs', value: will.fail, idleMs: idle });
    }
    return out;
  }

  overlay(): Overlay {
    return this.store.allEntries();
  }

  /** The last admission pass's deferrals, kept for status. */
  setDeferred(deferred: Deferral[]): void {
    this._deferred = deferred;
  }

  recordTransition(id: Id, from: StatusKind, to: StatusKind, actor: Actor, trigger: string, extra: Record<string, unknown> = {}): number {
    if (to === 'unstarted' || to === 'cancelled') clearOwnership(this.store, id);
    const seq = this.store.appendEvent({ kind: 'transition', taskId: id, payload: { from, to, actor, trigger, ...extra } }, this.now());
    this.log.info(`transition ${id}: ${from} -> ${to} (${actor}/${trigger})`, extra);
    this.deriveTrackerEffects(id, from, to, actor, trigger, seq, extra);
    return seq;
  }

  /** Tracker-bound effects for a transition, inserted in the caller's transaction. See specs/tracker-sync. */
  private deriveTrackerEffects(id: Id, from: StatusKind, to: StatusKind, actor: Actor, trigger: string, seq: number, extra: Record<string, unknown>): void {
    if (!this._graph) return;
    const node = this._graph.nodes.get(id);
    if (!node) return;
    const effects = deriveEffects(
      { graph: this._graph, store: this.store, config: this.config, runId: runIdOf(this.store) ?? 'run', now: this.now() },
      { id, node, from, to, actor, trigger, entry: this.entry(id), seq, extra },
    );
    for (const e of effects) this.store.insertOutbox(e);
  }

  /** Effective payload: node payload merged with any remediation overlay for the current rev. */
  payloadOf(node: GraphNode): Record<string, unknown> {
    const overlay = this.store.getPayloadOverlay(node.id, this.graphRev());
    return overlay ? { ...node.payload, ...overlay } : { ...node.payload };
  }

  /**
   * The task's runner selector, then the registered model's runner for portable pulls, then the run kind.
   * Model and effort override that kind's defaults. A fallback records the original `effortRequested`.
   */
  selectionFor(taskId: Id): Selection {
    return this.selectionOf(taskId).selection;
  }

  /** `selectionFor`, and whether its model and effort came from the task's payload. See specs/model-selection "Profile sources of a task". */
  private selectionOf(taskId: Id, mode?: RunnerMode): { selection: Selection; modelFromTask: boolean; effortFromTask: boolean } {
    const payload = this.payloadOf(this.requireNode(taskId));
    const eff = this.effective();
    const policy = eff.profileEquivalence.value;
    const portable = policy.mode === 'pull-equivalent' && (mode ?? this.effectiveMode()) === 'pull';
    const defaults = kindDefaultsOf(eff.config);
    return exactSelection(payload, eff.kind.value, defaults, portable ? policy : undefined);
  }

  // ---- profile hold (specs/model-selection "Profile hold at admission") ----

  /** The profile hold in force: the stored choice (kv `runner.confirmProfile` `on` or `off`), else the configured key. See specs/operator-control "Profile hold key". */
  confirmProfile(): boolean {
    const stored = this.store.getKv('runner.confirmProfile');
    return stored === 'on' ? true : stored === 'off' ? false : this.config.runner.confirmProfile;
  }

  /** The sources and slots of one kind's model and effort leaves; memoised on the override document, like `effective()`. */
  private kindFacts(kind: RunnerKind): KindFacts {
    const key = this.store.getKv('config.overrides') ?? '';
    if (this.kindFactsMemo?.key !== key) this.kindFactsMemo = { key, facts: new Map() };
    let facts = this.kindFactsMemo.facts.get(kind);
    if (!facts) {
      // A stored document holds no flat model or effort, so forcing the kind reads that kind's own leaves.
      const r = resolveLayers(this.boot.inputs, { ...readOverrides(this.store), runnerKind: kind });
      facts = {
        modelSource: r.provenance.model as LeafSource,
        effortSource: r.provenance.effort as LeafSource,
        modelApplied: r.model.applied,
        effortApplied: r.effort.applied,
      };
      this.kindFactsMemo.facts.set(kind, facts);
    }
    return facts;
  }

  /** The hold and the mode, read once per view and never memoised. */
  private profileContext(): ProfileContext {
    return { hold: this.confirmProfile(), mode: this.effectiveMode() };
  }

  /** The profile a launch of the task would be prepared with, the source of each key, and the keys missing under the hold. */
  profileOf(taskId: Id, ctx: ProfileContext = this.profileContext()): TaskProfile {
    const { selection, modelFromTask, effortFromTask } = this.selectionOf(taskId, ctx.mode);
    const facts = this.kindFacts(selection.runner);
    const modelSource: ProfileSource = modelFromTask ? 'task' : facts.modelSource;
    const effortSource: ProfileSource = effortFromTask ? 'task' : facts.effortSource;
    // A key the kind's template has no slot for does not reach a spawned agent; a claimed launch carries it, so pull and mixed ignore the slot.
    const lacks = (source: ProfileSource, applied: boolean) => ctx.hold && source === 'default' && !(ctx.mode === 'spawn' && !applied);
    const missing: ProfileKey[] = [];
    if (lacks(modelSource, facts.modelApplied)) missing.push('model');
    if (lacks(effortSource, facts.effortApplied)) missing.push('effort');
    return { runner: selection.runner, model: selection.model, effort: selection.effort, modelSource, effortSource, missing };
  }

  /** Whether the task is held at admission: the hold is on, it is unstarted, and a key is missing. */
  hasHeldProfile(taskId: Id, ctx: ProfileContext = this.profileContext()): boolean {
    if (!ctx.hold) return false;
    if (this.entry(taskId).status.kind !== 'unstarted') return false;
    return this.profileOf(taskId, ctx).missing.length > 0;
  }

  /** Every unstarted task's profile, grouped, ordered by each group's first task in graph order. See specs/operator-control "Status report: profiles". */
  profiles(): ProfileEntry[] {
    if (!this.hasGraph()) return [];
    const ctx = this.profileContext();
    const groups = new Map<string, ProfileEntry>();
    for (const node of this.graph().nodes.values()) {
      if (node.kind !== 'task' || this.entry(node.id).status.kind !== 'unstarted') continue;
      const p = this.profileOf(node.id, ctx);
      const key = JSON.stringify([p.runner, p.model, p.effort, p.modelSource, p.effortSource]);
      const entry = groups.get(key);
      if (entry) {
        entry.tasks++;
        if (entry.sample.length < PROFILE_SAMPLE) entry.sample.push(node.id);
      } else {
        groups.set(key, { ...p, held: p.missing.length > 0, tasks: 1, sample: [node.id] });
      }
    }
    return [...groups.values()];
  }

  /** The wait digest's view: one entry per runner kind with a held task. See specs/operator-mcp "Wait digest: profileHeld". */
  profileHeld(profiles: ProfileEntry[] = this.profiles()): ProfileHeldEntry[] {
    const byKind = new Map<RunnerKind, ProfileHeldEntry>();
    // A group's tasks share their missing keys, so each kind's first held group holds its first held task.
    for (const p of profiles) {
      if (!p.held) continue;
      const entry = byKind.get(p.runner) ?? { runner: p.runner, missing: [], tasks: 0 };
      entry.tasks += p.tasks;
      entry.missing = PROFILE_KEYS.filter((k) => entry.missing.includes(k) || p.missing.includes(k));
      byKind.set(p.runner, entry);
    }
    return [...byKind.values()];
  }

  // ---- spawn-runner availability (provider-profile-equivalence task 2.4; docs/spawn-runner-availability.md) ----

  /** What the probe reads per kind: whether its adapter runs a command template, the template in force, and the child's PATH. */
  runnerProbeInputs(): ProbeInput[] {
    const cfg = this.effective().config;
    const pathEnv = allowedEnv('runner')['PATH'];
    const raw = this.rawRunner;
    // Only a per-kind adapter that spawns a command template has an executable to look for. A single runner serving every
    // kind (a test harness) runs one command whatever the kind's template says, so it is `other` (unknown), as is an
    // in-process adapter.
    const adapterOf = (kind: RunnerKind): ProbeInput['adapter'] => {
      if (!(raw instanceof MultiRunner)) return 'other';
      const r = raw.runners[kind];
      return r === undefined ? 'none' : r instanceof SubprocessRunner ? 'command' : 'other';
    };
    const templates = runnerTemplatesOf(cfg);
    return RUNNER_KINDS.map((runner) => ({ runner, adapter: adapterOf(runner), template: templates[runner], pathEnv }));
  }

  /** Check every kind whose diagnosis is absent, stale, or read from other inputs. Bounded; executes nothing. */
  async checkRunnerAvailability(): Promise<void> {
    await this.runnerAvailability.ensure(this.runnerProbeInputs());
  }

  /**
   * Forget every diagnosis and check again now, after the operator installed or configured a runner. A task still held
   * is warned about again on the next tick. Nothing is applied or substituted.
   */
  async refreshRunnerAvailability(): Promise<RunnerAvailabilityReport> {
    this.runnerAvailability.refresh();
    this.runnerHoldNoted.clear();
    await this.checkRunnerAvailability();
    const report = this.runnerAvailabilityReport();
    this.store.appendEvent({ kind: 'runner.availabilityRefreshed', payload: { runners: report.runners.map((r) => ({ runner: r.runner, status: r.status, reason: r.reason })) } }, this.now());
    return report;
  }

  /** The kind's diagnosis when it is confirmed missing; `unknown` and unchecked kinds are not. */
  runnerMissing(kind: RunnerKind): RunnerAvailability | undefined {
    const a = this.runnerAvailability.get(kind);
    return a?.status === 'missing' ? a : undefined;
  }

  /**
   * Whether the task is held at admission because its requested spawn runner is confirmed missing: spawn mode, the task
   * unstarted, and the runner of its exact selection `missing`. It takes no capacity and spends no attempt, and its
   * profile is never substituted. Mixed mode parks it instead (a worker may claim it). See specs/model-selection
   * "Spawn and mixed preserve requested profiles".
   */
  hasUnavailableRunner(taskId: Id, mode: RunnerMode = this.effectiveMode()): boolean {
    if (mode !== 'spawn') return false;
    if (this.entry(taskId).status.kind !== 'unstarted') return false;
    return this.runnerMissing(this.selectionFor(taskId).runner) !== undefined;
  }

  /** Alternatives for one task from the run's matrix and policy, on runners checked `available`. A proposal only. */
  spawnAlternativesFor(taskId: Id): { alternatives: SpawnAlternative[]; unmapped: SpawnUnmapped[] } {
    const eff = this.effective();
    const candidates = RUNNER_KINDS.filter((k) => this.runnerAvailability.get(k)?.status === 'available');
    const r = spawnAlternatives({
      policy: eff.profileEquivalence.value,
      task: this.payloadOf(this.requireNode(taskId)),
      runKind: eff.kind.value,
      defaults: kindDefaultsOf(eff.config),
      candidates,
    });
    return { alternatives: r.alternatives, unmapped: r.unmapped };
  }

  /**
   * Requested profiles whose runner is confirmed missing, grouped by runner, model and effort: `held` unstarted tasks
   * (spawn mode) and `parked` claimable launches the daemon does not spawn (spawn and mixed), each group with the
   * diagnosis and concrete alternatives for its first task. Empty in pull mode, where workers run their own CLIs.
   */
  runnerUnavailable(mode: RunnerMode = this.effectiveMode()): RunnerUnavailableEntry[] {
    if (!this.hasGraph() || mode === 'pull') return [];
    const groups = new Map<string, RunnerUnavailableEntry>();
    const add = (taskId: Id, sel: { runner: RunnerKind; model: string; effort?: Effort }, parked: boolean): void => {
      const a = this.runnerMissing(sel.runner);
      if (!a) return;
      const key = JSON.stringify([sel.runner, sel.model, sel.effort ?? null]);
      let g = groups.get(key);
      if (!g) {
        g = { runner: sel.runner, model: sel.model, ...(sel.effort !== undefined ? { effort: sel.effort } : {}), reason: a.reason, detail: a.detail, held: 0, parked: 0, tasks: 0, sample: [], ...this.spawnAlternativesFor(taskId) };
        groups.set(key, g);
      }
      if (parked) g.parked++;
      else g.held++;
      g.tasks++;
      if (g.sample.length < PROFILE_SAMPLE) g.sample.push(taskId);
    };
    if (mode === 'spawn') {
      for (const node of this.graph().nodes.values()) {
        if (node.kind !== 'task' || this.entry(node.id).status.kind !== 'unstarted') continue;
        add(node.id, this.selectionFor(node.id), false);
      }
    }
    for (const l of this.store.listLaunches({ status: 'claimable' })) {
      if (!this.graph().nodes.has(l.taskId)) continue;
      add(l.taskId, { runner: runnerOf(l), model: l.model ?? '', ...(l.effort !== undefined ? { effort: l.effort } : {}) }, true);
    }
    return [...groups.values()];
  }

  /** Every kind's diagnosis and the profiles it holds. See docs/spawn-runner-availability.md. */
  runnerAvailabilityReport(): RunnerAvailabilityReport {
    const mode = this.effectiveMode();
    const runners = RUNNER_KINDS.map((k) => this.runnerAvailability.get(k)).filter((a): a is RunnerAvailability => a !== undefined);
    return { mode, cacheMs: DEFAULT_AVAILABILITY_TTL_MS, runners, unavailable: this.runnerUnavailable(mode) };
  }

  /**
   * Warn once that a task is held (or its parked launch not spawned) for a missing runner: a `task.runnerUnavailable`
   * event with the diagnosis and the alternatives, and a log line. Repeated only for a new diagnosis or after a refresh.
   */
  noteRunnerHold(taskId: Id, runner: RunnerKind, parked: boolean): void {
    const a = this.runnerMissing(runner);
    if (!a) return;
    const key = JSON.stringify([runner, a.reason, a.executable ?? null, parked]);
    if (this.runnerHoldNoted.get(taskId) === key) return;
    this.runnerHoldNoted.set(taskId, key);
    const sel = this.selectionFor(taskId);
    const { alternatives, unmapped } = this.spawnAlternativesFor(taskId);
    const payload = {
      runner,
      model: sel.model,
      effort: sel.effort,
      reason: a.reason,
      detail: a.detail,
      ...(a.executable !== undefined ? { executable: a.executable } : {}),
      parked,
      alternatives,
      unmapped,
      applied: false,
    };
    this.store.appendEvent({ kind: 'task.runnerUnavailable', taskId, payload }, this.now());
    this.log.warn(`runner ${runner} is unavailable (${a.detail}); ${taskId} is ${parked ? 'left parked, not spawned' : 'held before launch'} with ${alternatives.length} proposed alternative(s), none applied`, { taskId, runner, reason: a.reason });
  }

  commitPolicyFor(kind: RunnerKind): CommitPolicy {
    const eff = this.effective();
    // Only codex derives its policy (from the sandbox); the other kinds read their own `commit` leaf.
    return commitPolicyOfKind(eff.config, kind);
  }

  /**
   * Seal a submission under the launch's commit policy: `agent` refuses a dirty
   * worktree, `daemon` commits it as the orchestrator with the report summary as
   * the message. A remote launch is sealed against the `sealedSha` its worker reported, through origin; the commit
   * policy does not apply because the daemon holds no tree. See specs/agent-protocol "Submission sealing" and
   * specs/remote-workspace "Seal".
   */
  async sealSubmission(launch: Launch, summary: unknown, sealedSha?: string): Promise<SealResult> {
    if (accessOf(launch) === 'remote') return this.workspace.seal(launch, { sealedSha });
    if (commitPolicyOf(launch) !== 'daemon') return this.workspace.seal(launch);
    const message = typeof summary === 'string' && summary.trim() ? summary : `${launch.taskId}: work committed by the orchestrator at submit`;
    return this.workspace.seal(launch, { autoCommit: { message } });
  }

  /** Seal a fallback submit into its body before `applyFallback`, which cannot await. */
  async sealFallback(launch: Launch, fb: FallbackReport): Promise<void> {
    if (fb.kind !== 'submit') return;
    const seal = await this.sealSubmission(launch, fb.body['summary']);
    if (seal.ok) fb.body = { ...fb.body, __sealedSha: seal.sealedSha, ...(seal.committed ? { __committedByOrchestrator: true } : {}) };
  }

  briefInput(launch: Launch): BriefInput {
    const node = this.requireNode(launch.taskId);
    const entry = this.entry(launch.taskId);
    const depReports = node.deps.map((d) => {
      const dn = this.graph().nodes.get(d);
      if (dn?.kind === 'external') {
        return { taskId: d, report: undefined, cancelled: undefined, external: { done: dn.done, title: String(dn.payload['title'] ?? '') } };
      }
      const ds = this.entry(d).status;
      return {
        taskId: d,
        report: this.store.getCompletionReport(d),
        cancelled: ds.kind === 'cancelled' ? { reason: ds.reason } : undefined,
      };
    });
    // The check command and the rules are read when the brief is composed; a launch already briefed keeps its text. See specs/agent-protocol "Check command and tool rules in the brief".
    const eff = this.effective();
    return {
      launch,
      node: { id: node.id, kind: node.kind, payload: this.payloadOf(node), deps: node.deps },
      depReports,
      // Recovery already scrubbed stored carries; this catches a context composed since. See specs/crash-recovery "Context naming lost work".
      carry: scrubCarry(entry.carry, (ref) => this.lostRefs.has(ref), (id) => this.store.getLaunch(id)?.baseSha).carry as Record<string, unknown> | undefined,
      apiBaseUrl: this.apiBaseUrl,
      retryWindowMs: this.config.retryWindowMs,
      // Every brief states the limits in force when it is composed. See specs/agent-protocol "Brief states the limits in force".
      limits: { stuckAfterMs: eff.config.health.stuckAfterMs, stuckFailAfterMs: eff.config.health.stuckFailAfterMs, maxLaunchMs: eff.config.budgets.maxLaunchMs },
      // The lease line is for a launch a worker claims. A spawned launch's lease is renewed by the tick while its process
      // lives, so its brief carries no lease line: one composed in `spawn` mode, or recomposed when a parked launch is
      // spawned (status `launching`). See specs/agent-protocol "No lease line for a spawned launch".
      ...(this.effectiveMode() === 'spawn' || launch.status === 'launching' ? {} : { leaseTtlMs: this.config.leaseTtlMs }),
      checkCommand: checkCommandForTask(eff.config, node.id),
      // The worktree of a launch prepared under `prepareCommand` had it run before the agent starts. See specs/agent-protocol "Prepare command in the brief".
      ...(this.config.prepareCommand ? { prepareCommand: this.config.prepareCommand } : {}),
      integrationBranch: this.config.integrationBranch,
      // Only a launch the daemon spawns gets the list; in pull mode every launch is claimed and the worker runs under its own permissions.
      // The list is a Claude Code permission flag, so a launch of another kind never gets it. See specs/worker-runners.
      allowedTools: eff.allowedTools.applied && this.effectiveMode() !== 'pull' && runnerOf(launch) === 'claude-code' ? eff.allowedTools.value : undefined,
      // The brief's commit sentences key off the policy fixed on the row; the sandbox is the codex one in force. See specs/worker-runners "Sandbox and commit policy".
      // The opencode permission names the bash patterns the runner's ruleset allows (`git *` first, as the runner writes it).
      runner: {
        kind: runnerOf(launch),
        commitPolicy: commitPolicyOf(launch),
        ...(runnerOf(launch) === 'codex'
          ? { sandbox: eff.config.runner.codex.sandbox, networkAccess: codexNetworkAccess(eff.config.runner.codex.sandbox, eff.config.runner.codex.networkAccess) }
          : {}),
        ...(runnerOf(launch) === 'opencode' ? { permission: this.openCodePermissionFor() } : {}),
        ...(runnerOf(launch) === 'agy'
          ? {
              agyBashPatterns: [...new Set(['git *', ...bashPatterns(this.openCodeAllowedTools())])] }
          : {}),
      },
    };
  }

  /** The opencode permission mode and, under `derived`, the bash patterns allowed. The rules are the ones main.ts gives the OpenCode runner. */
  private openCodePermissionFor(): { mode: OpenCodePermission; bashPatterns?: string[] } {
    const eff = this.effective();
    const mode = eff.config.runner.opencode.permission;
    if (mode === 'allow') return { mode };
    return { mode, bashPatterns: [...new Set(['git *', ...bashPatterns(this.openCodeAllowedTools())])] };
  }

  /**
   * The rules the OpenCode permission ruleset is derived from: the composed allow list, else (an opencode run composes none)
   * the detected toolchain and the claude file rules. main.ts gives the OpenCode runner the same list, and a claim carries it.
   */
  openCodeAllowedTools(): string[] {
    const eff = this.effective();
    if (eff.allowedTools.value.length) return eff.allowedTools.value;
    const claude = eff.config.runner.claude;
    return composeAllowedTools({ record: eff.toolchain, deriveTools: claude.deriveTools, fileRules: claude.allowedTools, argumentRules: eff.overrides.allowedTools ?? [] }).value;
  }

  agentEnv(launch: Launch): Record<string, string> {
    return {
      // Isolation first: an isolated ORCH_HOME and no client-side daemon variables (empty values are deleted by the runner). See specs/agent-protocol "Agent environment".
      ...isolationEnv(accessOf(launch) === 'remote' ? '.orchestrator' : this.config.dataDir),
      ORCH_LAUNCH_ID: launch.launchId,
      ORCH_TOKEN: launch.token,
      ORCH_API: this.apiBaseUrl,
      ORCH_RETRY_WINDOW_MS: String(this.config.retryWindowMs),
      ORCH_TASK_ID: launch.taskId,
      ORCH_WORKTREE: launch.worktree,
      // Read by the MCP shim to phrase the report tool; unset means `agent`. See specs/worker-runners "Sandbox and commit policy".
      ...(commitPolicyOf(launch) === 'daemon' ? { ORCH_COMMIT_POLICY: 'daemon' } : {}),
    };
  }

  // ---- transitions ----

  /** Apply a transition inside a store transaction and record the event. */
  transition(id: Id, next: Status, actor: Actor, trigger: string, patch?: Partial<Entry>, extra?: Record<string, unknown>): Entry {
    return this.store.transaction(() => {
      const node = this.requireNode(id);
      const prev = this.entry(id);
      const out = applyTransition(prev, next, { nodeId: id, nodeKind: node.kind, actor, trigger, now: this.now(), patch });
      this.store.setEntry(id, out);
      // The triggers that reset budgets end the count of prepare failures too; this covers both uncancel paths and every task a cascade resets.
      if (this.config.prepareCommand !== undefined && PREPARE_RETRY_RESETS.has(trigger)) clearPrepareRetry(this.store, id);
      this.recordTransition(id, prev.status.kind, next.kind, actor, trigger, extra);
      return out;
    });
  }

  /**
   * Fail a task (from running or submitted), then retry or exhaust in the same
   * transaction. See task-lifecycle "Retry and exhaustion".
   */
  fail(id: Id, reason: FailedReason, actor: Actor, trigger: string, failedWork?: AttemptContext['failedWork']): Entry {
    return this.store.transaction(() => {
      const failed = this.transition(id, { kind: 'failed', reason }, actor, trigger);
      const carry: AttemptContext = { ...(failed.carry ?? {}), priorFailure: reason, verifierOutput: reason.output, ...(failedWork ? { failedWork } : {}) };
      if (failed.attempts < this.config.maxAttempts) return this.transition(id, { kind: 'unstarted' }, 'orchestrator', 'retry', { carry });
      const blocked: BlockedReason = {
        kind: 'impossible',
        message: `attempts exhausted after ${failed.attempts}: ${reason.kind}${reason.message ? `: ${reason.message}` : ''}`,
      };
      const unblock = reason.detail?.['whatWouldUnblock'];
      const extra = typeof unblock === 'string' && unblock.trim() ? { whatWouldUnblock: unblock } : {};
      return this.transition(id, { kind: 'blocked', reason: blocked }, 'orchestrator', 'exhausted', failedWork ? { carry } : undefined, extra);
    });
  }

  endLaunch(launch: Launch, endReason: string, extra: Record<string, unknown> = {}): void {
    if (launch.status === 'ended' || launch.status === 'revoked') return;
    const cur = this.store.getLaunch(launch.launchId) ?? launch;
    const usageUnavailableReason = !hasUsage(cur) && (cur.worker || cur.spawnedAt !== undefined) ? 'No final worker usage received' : undefined;
    this.store.updateLaunch(launch.launchId, { status: 'ended', endedAt: this.now(), endReason, ...(usageUnavailableReason ? { usageUnavailableReason } : {}) });
    this.store.appendEvent({ kind: 'launch.ended', taskId: launch.taskId, launchId: launch.launchId, payload: { endReason, ...extra } }, this.now());
    this.resolveWaiters(launch.launchId, { status: 200, body: { timeout: true, reason: endReason } });
    // A tick's read of the launch branch tip is never used again: the branch is this launch's own.
    this.origin?.forgetBranchTip(launch.branch);
  }

  // ---- graph ----

  private readonly staging = new Set<Id>();

  /** Runs a decision that writes the graph on behalf of a blocked task. The operator calls that would move the task meanwhile (`unblock`, `cancel`) are refused until it ends, so a candidate graph validated beforehand is never made stale by the task changing under it. */
  async stageDecision<T>(taskId: Id, run: () => Promise<T>): Promise<T> {
    this.staging.add(taskId);
    try {
      return await run();
    } finally {
      this.staging.delete(taskId);
    }
  }

  private ingestReasons(graph: Graph): string[] {
    const reasons: string[] = [];
    for (const node of graph.nodes.values()) {
      if (node.kind !== 'task') continue;
      const overlay = this.store.getPayloadOverlay(node.id, graph.rev);
      const v = this.briefValidator.validate(node, overlay ? { ...node.payload, ...overlay } : { ...node.payload });
      if (!v.ok) reasons.push(`${node.id}: missing ${v.missing.join(', ')}`);
    }
    return reasons;
  }

  /** The reasons `loadGraph` would refuse `next` as the active graph's replacement, so a writer can decline before publishing it. Empty when it would be adopted. */
  reloadRefusals(next: Graph): string[] {
    const cls = classifyReload(this.graph(), next, this.overlay());
    if (!cls.compatible) return cls.reasons.map((r: ReloadReason) => r.message);
    return this.config.validateAt === 'ingest' ? this.ingestReasons(next) : [];
  }

  private graphOverlay: ((content: string) => { content: string } | { conflict: string }) | undefined;

  /** Sets how the effective graph derives from the graph input on every load, so an approval is carried by the daemon's own record and the editable input is never rewritten to hold it. */
  setGraphOverlay(overlay: (content: string) => { content: string } | { conflict: string }): void {
    this.graphOverlay = overlay;
  }

  /**
   * Adopts the effective graph of `input` and commits a decision with it in one transaction, so no reader or scheduler sees
   * the decision's dependency without the decision or the decision without its dependency. `before` runs first and records
   * what the overlay reads; `verify` may refuse the effective graph; `after` receives the adopted revision. Nothing is committed, and the reasons are returned, when
   * the effective graph is not a valid replacement.
   */
  adoptWithDecision(input: string, steps: { before: () => void; after: (rev: string) => void; verify?: (graph: Graph) => string | undefined }): { adopted: true; rev: string } | { adopted: false; reasons: string[] } {
    const previous = this._graph;
    let graph: Graph | undefined;
    let content = input;
    let cls: ReloadClassification | undefined;
    let reasons: string[] | undefined;
    try {
      this.store.transaction(() => {
        steps.before();
        const overlaid = this.graphOverlay ? this.graphOverlay(input) : { content: input };
        if ('conflict' in overlaid) {
          reasons = [overlaid.conflict];
          throw new Error('refused');
        }
        content = overlaid.content;
        try {
          graph = parseGraph(content);
        } catch (err) {
          reasons = [err instanceof GraphValidationError ? err.message : String(err)];
          throw err;
        }
        const unverified = steps.verify?.(graph);
        if (unverified) {
          reasons = [unverified];
          throw new Error('refused');
        }
        if (previous) {
          cls = classifyReload(previous, graph, this.overlay());
          if (!cls.compatible) {
            reasons = cls.reasons.map((r: ReloadReason) => r.message);
            throw new Error('refused');
          }
        }
        if (this.config.validateAt === 'ingest') {
          const ingest = this.ingestReasons(graph);
          if (ingest.length) {
            reasons = ingest;
            throw new Error('refused');
          }
        }
        if (previous && previous.rev !== graph.rev) for (const id of previous.nodes.keys()) clearOwnership(this.store, id);
        this.store.setSnapshot(graph.rev, content);
        steps.after(graph.rev);
      });
    } catch (err) {
      if (reasons) return { adopted: false, reasons };
      throw err;
    }
    this.finishAdoption(graph!, cls);
    return { adopted: true, rev: graph!.rev };
  }

  async loadGraph(): Promise<void> {
    if (!this._graph) {
      const snap = this.store.getSnapshot();
      if (snap) this._graph = parseGraph(snap.content);
    }
    // A stored proposal rejected earlier, by this daemon or one before it, is reported as rejected though it is not evaluated again.
    if (!this._graphRejected) this._graphRejected = this.graphSource.standingRejection?.();
    let polled: { content: string; graph: Graph; stamp?: number } | undefined;
    const startedAt = this._graph?.rev;
    try {
      polled = await this.graphSource.poll(startedAt);
    } catch (err) {
      this._graphRejected = { reasons: [err instanceof GraphValidationError ? err.message : String(err)], ...(err instanceof GraphValidationError ? {} : { codes: ['graphReadFailed'] }) };
      this.store.appendEvent({ kind: 'graph.rejected', payload: { reasons: this._graphRejected.reasons } }, this.now());
      return;
    }
    if (!polled) return;
    // INVARIANT: bytes read before another adoption (an approval's included) are older than the active graph; the next load reads the input again.
    if (this._graph?.rev !== startedAt) return;
    if (this.graphOverlay) {
      const overlaid = this.graphOverlay(polled.content);
      if ('conflict' in overlaid) {
        this._graphRejected = { reasons: [overlaid.conflict] };
        if (polled.stamp !== undefined) this.graphSource.rejected?.(polled.stamp, this._graphRejected.reasons);
        this.store.appendEvent({ kind: 'graph.rejected', payload: { rev: polled.graph.rev, reasons: this._graphRejected.reasons } }, this.now());
        return;
      }
      if (overlaid.content !== polled.content) {
        try {
          polled = { ...polled, content: overlaid.content, graph: parseGraph(overlaid.content) };
        } catch (err) {
          this._graphRejected = { reasons: [err instanceof GraphValidationError ? err.message : String(err)] };
          if (polled.stamp !== undefined) this.graphSource.rejected?.(polled.stamp, this._graphRejected.reasons);
          this.store.appendEvent({ kind: 'graph.rejected', payload: { rev: polled.graph.rev, reasons: this._graphRejected.reasons } }, this.now());
          return;
        }
      }
      if (this._graph && polled.graph.rev === this._graph.rev) {
        this._graphRejected = undefined;
        return;
      }
    }
    let cls: ReloadClassification | undefined;
    if (this._graph) {
      cls = classifyReload(this._graph, polled.graph, this.overlay());
      if (!cls.compatible) {
        this._graphRejected = { reasons: cls.reasons.map((r: ReloadReason) => r.message), codes: [...new Set(cls.reasons.map((r: ReloadReason) => r.code))] };
        // A stored proposal stays rejected until sent again, across restarts. See specs/graph-import "Rejected proposal stays rejected".
        if (polled.stamp !== undefined) this.graphSource.rejected?.(polled.stamp, this._graphRejected.reasons);
        this.store.appendEvent({ kind: 'graph.rejected', payload: { rev: polled.graph.rev, reasons: this._graphRejected.reasons } }, this.now());
        this.log.warn('graph reload rejected', { reasons: this._graphRejected.reasons });
        return;
      }
    }
    if (this.config.validateAt === 'ingest') {
      const reasons = this.ingestReasons(polled.graph);
      if (reasons.length) {
        this._graphRejected = { reasons };
        if (polled.stamp !== undefined) this.graphSource.rejected?.(polled.stamp, reasons);
        this.store.appendEvent({ kind: 'graph.rejected', payload: { rev: polled.graph.rev, reasons } }, this.now());
        this.log.warn('graph rejected at ingest: insufficient briefs', { reasons });
        return;
      }
    }
    // Invalidate even acknowledged ownership on a revision change, including A -> B -> A
    // reloads before a tick. A content hash alone would resurrect A's old approval.
    const previous = this._graph;
    const adopted = polled;
    this.store.transaction(() => {
      if (previous && previous.rev !== adopted.graph.rev) {
        for (const id of previous.nodes.keys()) clearOwnership(this.store, id);
      }
      this.store.setSnapshot(adopted.graph.rev, adopted.content);
    });
    this.finishAdoption(polled.graph, cls);
    if (!this.store.getKv('baselineHead')) {
      try {
        this.store.setKv('baselineHead', await this.workspace.integrationHead());
      } catch (err) {
        this.log.warn('could not record baseline head', { err: String(err) });
      }
    }
  }

  private finishAdoption(graph: Graph, cls: ReloadClassification | undefined): void {
    this._graph = graph;
    this._graphRejected = undefined;
    this.store.appendEvent({ kind: 'graph.loaded', payload: { rev: graph.rev } }, this.now());
    if (cls?.compatible) {
      // Milestones hold no work: a dependency edit resets a done or submitted one. See specs/task-graph "Reload compatibility".
      for (const m of cls.milestoneDepsChanged) this.resetMilestone(m, 'depsChanged');
      // A payload edit reaches a live agent as a notice; its pinned brief stays. See specs/agent-protocol "Payload change notice".
      if (this.config.graph.payloadChangedNotice) {
        for (const id of cls.payloadChanged) {
          const e = this.entry(id);
          if ((e.status.kind !== 'running' && e.status.kind !== 'waiting') || !e.lease) continue;
          this.store.transaction(() => {
            this.queueNotice(e.lease!.launchId, { kind: 'payloadChanged', rev: graph.rev });
            this.store.appendEvent({ kind: 'graph.payloadChanged', taskId: id, launchId: e.lease!.launchId, payload: { rev: graph.rev } }, this.now());
          });
        }
      }
    }
  }

  // ---- agent API (transport independent) ----

  private authenticate(launchId: string, token: string): Launch | undefined {
    const launch = this.store.getLaunch(launchId);
    // Constant time: the answer must not tell how much of a guessed launch token was right. See specs/operator-control "API authentication".
    if (!launch || !secretEquals(token, launch.token)) return undefined;
    if (launch.status !== 'live' && launch.status !== 'launching') return undefined;
    if (launch.worker && readDestination(this.store)) {
      const entry = this.entry(launch.taskId);
      if (entry.status.kind === 'running' && entry.lease && entry.lease.expiresAt <= this.now()) return undefined;
    }
    return launch;
  }

  /** Register the bootstrap requirement in the claim transaction, before any async brief read. */
  private setCodexBootstrapPolicy(id: string, required?: boolean): void {
    const key = 'codex.bootstrap.' + id;
    if (required || this.store.getKv(key)) this.store.setKv(key, required ? 'pending' : '');
  }

  isActiveNativeClaim(launch: Launch): boolean {
    const entry = this.entry(launch.taskId);
    return !!launch.worker?.native && !!this.authenticate(launch.launchId, launch.token) &&
      this.isLiveAttachment(launch.worker.attachment!) && entry.lease?.launchId === launch.launchId &&
      (entry.status.kind === 'running' || entry.status.kind === 'waiting');
  }

  /** Whether a first start was authorized and not handed back by the consumer that holds that grant (its own attempt id, before any child was bound). */
  private startAuthorizedFor(launchId: Id, attempt: unknown): boolean {
    const raw = this.store.getKv('dispatch.spawn.' + launchId);
    if (!raw) return false;
    const receipt = JSON.parse(raw) as { workerRef?: string; attempt?: string };
    const mine = attemptOf(attempt);
    return !(mine !== undefined && mine === receipt.attempt && !receipt.workerRef);
  }

  dispatchReceipt(launchId: string, token: string, operation: unknown, workerRef: unknown, verifiedChild = false, attempt?: unknown): ApiResponse {
    const ended = this.store.getLaunch(launchId);
    if (operation === 'begin' && ended?.status === 'ended' && ended.endReason === 'poolExhausted' && secretEquals(token, ended.token)) {
      return { status: 200, body: { launchId, action: 'hold' } };
    }
    const launch = this.authenticate(launchId, token);
    if (!launch || !this.ownsLaunch(launch) || !launch.worker || launch.status !== 'live') return { status: 401, body: { error: 'unauthorized' } };
    if (operation !== 'begin' && operation !== 'confirm') return { status: 400, body: { error: 'Expected begin or confirm.' } };
    if (operation === 'confirm' && (typeof workerRef !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(workerRef))) {
      return { status: 400, body: { error: 'A stable workerRef is required.' } };
    }
    const key = 'dispatch.spawn.' + launchId;
    return this.store.transaction(() => {
      const raw = this.store.getKv(key);
      const receipt = raw ? JSON.parse(raw) as { workerRef?: string; attempt?: string } : undefined;
      const mine = attemptOf(attempt);
      if (receipt?.workerRef) {
        if (operation === 'confirm' && receipt.workerRef !== workerRef) return { status: 409, body: { error: 'A different worker is already bound.' } };
        return { status: 200, body: { launchId, action: 'observe', workerRef: receipt.workerRef } };
      }
      // INVARIANT: only the consumer that was granted the start, named by its own attempt id, is told to spawn again; any other begin reconciles.
      if (operation === 'begin' && receipt) return { status: 200, body: { launchId, action: mine !== undefined && mine === receipt.attempt ? 'spawn' : 'reconcile' } };
      // INVARIANT: a begin with no receipt issues a new spawn instruction; a pool exhausted since the claim settles the launch uncharged and withholds it, and the receipts above keep serving starts already authorized.
      if (operation === 'begin' && this.releaseHeldLaunch(launch, true)) { this.pendingRemovals.add(launchId); return { status: 200, body: { launchId, action: 'hold' } }; }
      if (operation === 'confirm' && !receipt) return { status: 409, body: { error: 'Begin the spawn before confirming it.' } };
      if (operation === 'confirm' && launch.worker!.native) {
        const bound = this.bindNativeChild(launchId, launch.worker!.attachment!, launch.worker!.id, workerRef as string, verifiedChild);
        if (bound.status !== 200) return bound;
      }
      this.store.setKv(key, JSON.stringify(operation === 'begin' ? (mine !== undefined ? { attempt: mine } : {}) : { workerRef }));
      this.store.appendEvent({ kind: operation === 'begin' ? 'dispatch.spawning' : 'dispatch.confirmed', taskId: launch.taskId, launchId, payload: {} }, this.now());
      return { status: 200, body: { launchId, action: operation === 'begin' ? 'spawn' : 'observe', ...(operation === 'confirm' ? { workerRef } : {}) } };
    });
  }

  /** Extend the lease by the TTL. Called on every agent call and, for observed-alive processes, every tick. */
  renewLease(launch: Launch): void {
    const e = this.entry(launch.taskId);
    if ((e.status.kind === 'running' || e.status.kind === 'waiting') && e.lease?.launchId === launch.launchId) {
      this.store.setEntry(launch.taskId, { ...e, lease: { ...e.lease, expiresAt: this.now() + this.config.leaseTtlMs } });
    }
  }

  /**
   * The lease of a launch's task while the launch holds it: the TTL, the absolute expiry, and the
   * longest a worker may go between calls (a third of the TTL). See specs/pull-runner "Lease facts in the claim".
   */
  leaseFacts(launch: Launch): { ttlMs: number; expiresAt: number; renewEveryMs: number } | undefined {
    const e = this.entry(launch.taskId);
    if (e.lease?.launchId !== launch.launchId) return undefined;
    const ttlMs = this.config.leaseTtlMs;
    return { ttlMs, expiresAt: e.lease.expiresAt, renewEveryMs: renewEveryMsOf(ttlMs) };
  }

  /**
   * Renew a claimed launch's lease for the loop that holds it while its agent process is alive.
   * A renewal is not a progress signal: it leaves progressAt, lastSignal and the stuck clock alone,
   * and appends no event. See specs/pull-runner "Lease renewal by the work loop".
   */
  renewClaim(launchId: string, token: string): ApiResponse {
    const launch = this.authenticate(launchId, token);
    if (!launch) return { status: 401, body: { error: 'unauthorized' } };
    if (!launch.worker || launch.pid !== undefined) return { status: 409, body: { ok: false, reason: `launch ${launchId} is not a claimed launch` } };
    const e = this.entry(launch.taskId);
    if (e.lease?.launchId !== launchId || (e.status.kind !== 'running' && e.status.kind !== 'waiting')) {
      return { status: 409, body: { ok: false, reason: `launch ${launchId} no longer holds its task; task is ${e.status.kind}` } };
    }
    this.renewLease(launch);
    return { status: 200, body: { ok: true, ...this.leaseFacts(launch) } };
  }

  /**
   * A running claimed launch whose lease expired, seen by the tick or by startup recovery. With progress in the
   * worktree since the claim (a commit on the launch branch, a changed tracked file or a staged path; an untracked
   * file alone is not progress) and the task's kept releases under
   * `daemon.maxKeptReleases`, it ends as a kept release: uncommitted work is committed on the branch,
   * the branch is kept, the attempt is not spent, and the next brief names the branch. Otherwise it is a
   * failed attempt (`leaseExpired`). See specs/pull-runner "Lease expiry".
   */
  async expireClaim(launch: Launch, opts: { awaitOrigin?: boolean } = {}): Promise<'kept' | 'failed' | 'skipped'> {
    const message = `no contact from worker for ${this.config.leaseTtlMs}ms`;
    const expired = (): boolean => {
      // A sleep since the caller read the clock (inside the tick's loop, or while git ran) renews the lease first. See specs/pull-runner "Lease renewal after a gap".
      this.noteClock();
      this.recordGaps();
      const e = this.entry(launch.taskId);
      return e.status.kind === 'running' && e.lease?.launchId === launch.launchId && e.lease.expiresAt <= this.now() && this.store.getLaunch(launch.launchId)?.status === 'live';
    };
    if (!expired()) return 'skipped';
    if (accessOf(launch) === 'remote') return this.expireRemoteClaim(launch, message, expired, opts.awaitOrigin === true);
    const bound = this.config.daemon.maxKeptReleases;
    const interruptions = this.entry(launch.taskId).interruptions ?? 0;
    let preserved: { headSha: string; wipCommit?: string } | undefined;
    if (bound === 0 || interruptions < bound) {
      try {
        // A clean tree at the base sha is left as it is, so this is also the progress test. Untracked files are not
        // progress and are not committed: a check command's artefact must not turn an idle claim into a kept release.
        preserved = await this.workspace.preserve(launch, { untracked: false });
      } catch (err) {
        // The work-in-progress commit failed (a worker holding index.lock, say). Commits already on the branch are
        // still progress: keep the branch at its head without the uncommitted part. See specs/pull-runner "Lease expiry".
        let head: string | undefined;
        try {
          head = (await this.workspace.fingerprint(launch)).split(':')[0];
        } catch {
          /* no readable head */
        }
        if (head && head !== launch.baseSha) {
          preserved = { headSha: head };
          this.log.warn('could not commit the uncommitted work of an expired claim; keeping its branch at the head', { launchId: launch.launchId, headSha: head, err: String(err) });
        } else {
          this.log.warn('could not inspect or preserve the worktree of an expired claim; failing the attempt', { launchId: launch.launchId, err: String(err) });
        }
      }
    }
    // A call that arrived while git ran renewed the lease: the launch lives on (any WIP commit stays on its branch).
    if (!expired()) return 'skipped';
    const progressed = preserved !== undefined && (preserved.wipCommit !== undefined || preserved.headSha !== launch.baseSha);
    let outcome: 'kept' | 'failed' = 'failed';
    if (progressed) {
      const entry = this.entry(launch.taskId);
      const interrupted: InterruptedContext = { priorLaunchId: launch.launchId, priorBranch: launch.branch, headSha: preserved!.headSha, ...(preserved!.wipCommit ? { wipCommit: preserved!.wipCommit } : {}), reason: 'leaseExpired', interruptions: interruptions + 1 };
      this.store.transaction(() => {
        this.store.appendEvent({ kind: 'launch.released', taskId: launch.taskId, launchId: launch.launchId, payload: { reason: message, reasonCode: 'leaseExpired', progressed: true, keep: true, kept: true, workerId: launch.worker?.id } }, this.now());
        this.transition(launch.taskId, { kind: 'unstarted' }, 'orchestrator', 'released', { carry: { ...(entry.carry ?? {}), interrupted }, interruptions: interrupted.interruptions }, { reason: 'leaseExpired' });
        this.endLaunch(launch, 'leaseExpired', { kept: true });
      });
      outcome = 'kept';
    } else {
      await this.recordUsage(launch);
      this.store.transaction(() => {
        this.fail(launch.taskId, { kind: 'leaseExpired', message }, 'orchestrator', 'deadOrExpired');
        this.endLaunch(launch, 'leaseExpired');
      });
    }
    await this.workspace.remove(launch);
    this.wake();
    return outcome;
  }

  /**
   * Lease expiry of a remote launch: no tree on this host, so the branch tip at origin (`ls-remote`) is the progress
   * test. A tip other than the base, under `daemon.maxKeptReleases`, is a kept release at that tip; no tip, or the
   * base, fails the attempt with `leaseExpired`. While origin cannot be read (or the tick's read is still running) the
   * expiry is skipped and tried on a later tick, until twice the lease TTL has passed since the lease was last renewed;
   * then the attempt fails. The tick never waits for origin beyond its short bound; startup recovery (`awaitOrigin`)
   * awaits the read in full. Nothing is preserved or removed. See specs/pull-runner "Lease expiry".
   */
  private async expireRemoteClaim(launch: Launch, message: string, expired: () => boolean, awaitOrigin: boolean): Promise<'kept' | 'failed' | 'skipped'> {
    const bound = this.config.daemon.maxKeptReleases;
    const interruptions = this.entry(launch.taskId).interruptions ?? 0;
    let tip: string | undefined;
    if (bound === 0 || interruptions < bound) {
      let unreadable: string | undefined;
      try {
        if (!this.origin) throw new OriginConfigError('git.pushIntegration is off: no origin to read the launch branch from');
        if (awaitOrigin) tip = await this.origin.branchTip(launch.branch);
        else {
          // Tagged with the expiry it decides: a read started before a lease renewal is dropped and read again.
          const read = await this.origin.branchTipFromTick(launch.branch, this.entry(launch.taskId).lease?.expiresAt);
          if (read.pending) unreadable = 'the read of the branch tip at origin is still running';
          else tip = read.tip;
        }
      } catch (err) {
        if (!(err instanceof OriginFetchError) && !(err instanceof OriginConfigError)) throw err;
        unreadable = err.message;
      }
      if (unreadable !== undefined) {
        const expiresAt = this.entry(launch.taskId).lease?.expiresAt ?? this.now();
        if (this.now() < expiresAt + this.config.leaseTtlMs) {
          this.log.warn('cannot read the branch of an expired remote claim at origin; trying again on a later tick', { launchId: launch.launchId, branch: launch.branch, err: unreadable });
          return 'skipped';
        }
        this.log.warn('origin unreadable for twice the lease TTL; failing the expired remote claim', { launchId: launch.launchId, branch: launch.branch, err: unreadable });
        this.origin?.forgetBranchTip(launch.branch);
      }
    }
    // A call that arrived while origin was read renewed the lease: the launch lives on.
    if (!expired()) return 'skipped';
    const headSha = tip?.toLowerCase();
    const progressed = headSha !== undefined && headSha !== launch.baseSha.toLowerCase();
    let outcome: 'kept' | 'failed' = 'failed';
    if (progressed) {
      const entry = this.entry(launch.taskId);
      const interrupted: InterruptedContext = { priorLaunchId: launch.launchId, priorBranch: launch.branch, headSha: headSha!, reason: 'leaseExpired', interruptions: interruptions + 1 };
      this.store.transaction(() => {
        this.store.appendEvent({ kind: 'launch.released', taskId: launch.taskId, launchId: launch.launchId, payload: { reason: message, reasonCode: 'leaseExpired', progressed: true, keep: true, kept: true, workerId: launch.worker?.id, access: 'remote', headSha } }, this.now());
        this.transition(launch.taskId, { kind: 'unstarted' }, 'orchestrator', 'released', { carry: { ...(entry.carry ?? {}), interrupted }, interruptions: interrupted.interruptions }, { reason: 'leaseExpired' });
        this.endLaunch(launch, 'leaseExpired', { kept: true });
      });
      outcome = 'kept';
    } else {
      await this.recordUsage(launch);
      this.store.transaction(() => {
        this.fail(launch.taskId, { kind: 'leaseExpired', message }, 'orchestrator', 'deadOrExpired');
        this.endLaunch(launch, 'leaseExpired');
      });
    }
    this.wake();
    return outcome;
  }

  /**
   * Every API call is progress; a heartbeat with new text is progress with the text kept. A heartbeat of a remote
   * launch that carries `fingerprint` (its worker's clone, see specs/worker-pool "Loop heartbeat") is progress only
   * when the fingerprint changed (`commit` or `worktree`) or its text did, so the loop's periodic heartbeats renew the
   * lease without hiding a stuck agent. A local launch's `fingerprint` is ignored. See specs/health-monitoring "Progress signals".
   */
  private recordProgress(launch: Launch, op: AgentOp, body: Record<string, unknown>): void {
    let cur = this.store.getLaunch(launch.launchId);
    if (!cur) return;
    const text = body['progress'];
    if (op === 'heartbeat' && accessOf(cur) === 'remote' && typeof body['fingerprint'] === 'string') {
      cur = applyFingerprint(this, cur, body['fingerprint']);
      if (typeof text === 'string' && text && text !== cur.progressText) recordSignal(this, cur, 'heartbeatText', text);
      return;
    }
    if (op === 'heartbeat' && typeof text === 'string' && text && text !== cur.progressText) {
      recordSignal(this, cur, 'heartbeatText', text);
      return;
    }
    if (op === 'heartbeat' && readDestination(this.store)) return;
    recordSignal(this, cur, op);
  }

  /** Append a notice to a launch's inbox. See specs/agent-protocol "Inbox notices for health". */
  queueNotice(launchId: string, notice: { kind: string; [k: string]: unknown }): boolean {
    const l = this.store.getLaunch(launchId);
    if (!l) return false;
    this.store.transaction(() => {
      this.store.updateLaunch(launchId, { notices: [...(l.notices ?? []), notice] });
      this.store.appendEvent({ kind: 'launch.notice', taskId: l.taskId, launchId, payload: { kind: notice.kind } }, this.now());
    });
    return true;
  }

  /** Read and store the launch's usage once, when it is observed dead or ended. */
  /**
   * Record an announcing MCP shim's readiness after `initialize`.
   * Authenticated by the launch token; never renews the lease or resets stuck timers.
   * See specs/agent-protocol "Shim readiness announcement".
   */
  announceShimReady(launchId: string, token: string): ApiResponse {
    const launch = this.authenticate(launchId, token);
    if (!launch) {
      return { status: 401, body: { error: 'unauthorized' } };
    }
    return announceLaunchShimReady(this.store, launch, this.now());
  }

  /**
   * The `exitedWithoutReport` reason of a launch whose process ended without a report, with the
   * runner's diagnosis in the message and in `detail.runnerFailure` when it has one.
   * See specs/task-lifecycle "Health failure reasons".
   */
  async exitedWithoutReport(launch: Launch, message: string): Promise<FailedReason> {
    const raw = await this.runner.readFailure?.(launch).catch(() => undefined);
    const failure = diagnoseLaunchExit(this.store, launch, raw);
    if (!failure) {
      return { kind: 'exitedWithoutReport', message };
    }
    return {
      kind: 'exitedWithoutReport',
      message: `${message}: ${failure.reason}${failure.detail ? `: ${failure.detail}` : ''}`,
      detail: { runnerFailure: failure },
    };
  }

  /**
   * Fail a running task whose launch died without a report, recording `launch.failed` with the runner's
   * reason. A `startupContended` death is relaunched at once without charging a retry while the task has
   * had fewer than `health.contendedRetries` uncharged ones (counted from those events); later ones count.
   * See specs/task-lifecycle "Retry and exhaustion".
   */
  failExited(launch: Launch, reason: FailedReason, trigger: string): Entry {
    const failure = reason.detail?.['runnerFailure'] as RunnerFailure | undefined;
    const allowance = this.config.health.contendedRetries ?? DEFAULT_CONTENDED_RETRIES;
    return this.store.transaction(() => {
      // Counted inside the transaction that appends the event, so the allowance bound is exact.
      const uncharged =
        failure?.reason === 'startupContended' &&
        this.store.listEvents({ kind: 'launch.failed', taskId: launch.taskId }).filter((e) => e.payload?.['reason'] === 'startupContended' && e.payload['charged'] === false).length < allowance;
      const limited = failure?.reason === 'providerLimit' ? this.markLimitPool(launch, failure) : undefined;
      const payload = { ...(failure ? { reason: failure.reason, ...(failure.detail ? { detail: failure.detail } : {}) } : {}), ...(limited ? { pool: limited.name, resetAt: limited.resetAt } : {}), charged: !uncharged && !limited };
      this.store.appendEvent({ kind: 'launch.failed', taskId: launch.taskId, launchId: launch.launchId, payload }, this.now());
      // A spawned launch that failed on login or model access gets proposals too; normal health handling still decides
      // the retry, and nothing is rerouted (task 2.4, design §7).
      if (!launch.worker && (failure?.reason === 'authFailed' || failure?.reason === 'unknownModel')) {
        const { alternatives, unmapped } = this.spawnAlternativesFor(launch.taskId);
        this.store.appendEvent({ kind: 'launch.runnerAlternatives', taskId: launch.taskId, launchId: launch.launchId, payload: { reason: failure.reason, runner: runnerOf(launch), model: launch.model, effort: launch.effort, alternatives, unmapped, applied: false } }, this.now());
      }
      if (!uncharged && !limited) return this.fail(launch.taskId, reason, 'orchestrator', trigger);
      // The `released` row leaves attempts unchanged; the next brief still names the contended death.
      const entry = this.entry(launch.taskId);
      return this.transition(launch.taskId, { kind: 'unstarted' }, 'orchestrator', 'released', { carry: { ...(entry.carry ?? {}), priorFailure: reason } }, { reason: failure?.reason ?? 'startupContended', ...(limited ? { pool: limited.name, resetAt: limited.resetAt } : {}) });
    });
  }

  /**
   * Mark the pool of a launch that died on a provider limit exhausted until the reset its log named, else for
   * `limits.defaultResetMs`. Appends `pool.exhausted`; the caller holds the store transaction.
   * See specs/scheduling-policy "Provider limit pools".
   */
  private markLimitPool(launch: Launch, failure: RunnerFailure): ExhaustedPool {
    const now = this.now();
    const wait = this.config.limits.defaultResetMs ?? DEFAULT_LIMIT_RESET_MS;
    const resetAt = limitResetAt(failure, now, wait);
    const target = negotiatedRecord(launch)?.target;
    const name = poolOf(this.config, target ? (target.runner as RunnerKind) : runnerOf(launch), target ? target.model : launch.model);
    const pool = markExhausted(this.store, { name, resetAt, reason: failure.detail ?? 'provider limit', launchId: launch.launchId }, now);
    this.store.appendEvent({ kind: 'pool.exhausted', taskId: launch.taskId, launchId: launch.launchId, payload: { pool: pool.name, resetAt: pool.resetAt, reason: pool.reason } }, now);
    return pool;
  }

  /**
   * The limit a worker's release reports: marks the pool and records the uncharged `launch.failed` the daemon records
   * for a spawned launch's limit death. The caller holds the store transaction.
   */
  private recordLimitRelease(launch: Launch, failure: RunnerFailure): ExhaustedPool {
    const pool = this.markLimitPool(launch, failure);
    this.store.appendEvent({ kind: 'launch.failed', taskId: launch.taskId, launchId: launch.launchId, payload: { reason: 'providerLimit', ...(failure.detail ? { detail: failure.detail } : {}), pool: pool.name, resetAt: pool.resetAt, charged: false } }, this.now());
    return pool;
  }

  /** The exhausted pool a launch on `runner` and `model` would draw from, when its reset is still ahead; pass `holds` to reuse one read. */
  limitHold(runner: RunnerKind, model: string | undefined, holds: ReadonlyMap<string, ExhaustedPool> = activeHolds(this.store, this.now())): ExhaustedPool | undefined {
    return holds.get(poolOf(this.config, runner, model));
  }

  /**
   * `limitHold` for a launch, at the profile it executes: a negotiated binding's target, else the routes an unbound
   * portable launch could still take (see `routeHold`), else its own runner and model. An `exact` start (an exact claim, its
   * preview and its receipt) and a live launch run the source profile, so only the source's pool decides.
   */
  launchHold(l: Launch, holds: ReadonlyMap<string, ExhaustedPool> = activeHolds(this.store, this.now()), exact = false): ExhaustedPool | undefined {
    const target = exact ? undefined : (l.binding ?? activeBinding(l, this.now()))?.target;
    if (target) return this.limitHold(target.runner as RunnerKind, target.model, holds);
    if (l.portable && !exact && l.status !== 'live') return this.heldOnEveryRoute(l.taskId, { runner: runnerOf(l), model: l.model }, holds);
    return this.limitHold(runnerOf(l), l.model, holds);
  }

  launchHeld(launch: Launch): boolean {
    return this.launchHold(launch) !== undefined;
  }

  queueRemoval(launchId: string): void {
    this.pendingRemovals.add(launchId);
  }

  releaseHeldLaunch(launch: Launch, atFirstStart = false): boolean {
    const cur = this.store.getLaunch(launch.launchId);
    return cur !== undefined && this.launchHold(cur) !== undefined && this.withholdLaunch(cur, atFirstStart);
  }

  /** The brief context a claim cleared from the entry, restored when the launch never used it. */
  private unusedCarry(launch: Launch, entry: Entry): Partial<Entry> | undefined {
    const unused = entry.carry === undefined ? cachedContext(launch) : undefined;
    return unused && Object.keys(unused).length ? { carry: unused } : undefined;
  }

  /**
   * End a launch that has not started and return its task to `unstarted` with no attempt spent, on the row as it stands
   * now. A pre-start row is ended; a claimed row only at its worker's first-start receipt (`atFirstStart`), and it gets
   * back the attempt context the claim cleared. Anything ended or superseded is left alone. Settles from a decision
   * the caller already made, without re-deciding a hold that may have expired.
   */
  withholdLaunch(launch: Launch, atFirstStart = false): boolean {
    return this.store.transaction(() => {
      const cur = this.store.getLaunch(launch.launchId);
      // INVARIANT: a claimed row is withheld only at its worker's own first-start receipt, never by a sweep that raced its claim.
      const unstartedClaim = atFirstStart && cur?.status === 'live' && cur.worker !== undefined && cur.spawnedAt === undefined;
      if (!cur || !(['claimable', 'preparing', 'launching'].includes(cur.status) || unstartedClaim)) return false;
      const e = this.entry(cur.taskId);
      if (e.status.kind === 'running' && e.lease?.launchId === cur.launchId) {
        this.transition(cur.taskId, { kind: 'unstarted' }, 'orchestrator', 'released', this.unusedCarry(cur, e));
      }
      this.endLaunch(cur, 'poolExhausted');
      return true;
    });
  }

  /**
   * Pools exhausted by a provider limit and not yet reset, each with the unstarted tasks and parked launches it holds.
   * See specs/operator-control "Status report: limit pools".
   */
  limitPools(): LimitPoolReport[] {
    const now = this.now();
    const pools = exhaustedPools(this.store, now);
    if (!pools.length || !this.hasGraph()) return pools.map((p) => ({ ...p, held: 0 }));
    const held = new Map<string, number>();
    const holds = activeHolds(this.store, now);
    const count = (hold: ExhaustedPool | undefined): void => {
      if (hold) held.set(hold.name, (held.get(hold.name) ?? 0) + 1);
    };
    for (const node of this.graph().nodes.values()) {
      if (node.kind === 'task' && this.entry(node.id).status.kind === 'unstarted') count(this.routeHold(node.id, holds));
    }
    for (const l of this.store.listLaunches({ status: 'claimable' })) count(this.launchHold(l, holds));
    return pools.map((p) => ({ ...p, held: held.get(p.name) ?? 0 }));
  }

  /** Read a spawned launch's usage from its runner and store it once. A claimed launch has no log: its worker posts usage instead. */
  async recordUsage(launch: Launch): Promise<void> {
    if (!this.runner.readUsage) return;
    const cur = this.store.getLaunch(launch.launchId);
    if (!cur || cur.worker || hasUsage(cur)) return;
    const read = await this.runner.readUsage(cur).catch(() => undefined);
    if (!read || !hasUsage(read)) return;
    // Reading the adapter log yields. A report, reconciliation or shutdown may have
    // settled this launch in the meantime. Publish only the first terminal record.
    const latest = this.store.getLaunch(launch.launchId);
    if (latest && !hasUsage(latest)) this.storeUsage(latest, { ...read });
  }

  /** Durable mapping for a single fresh native child. Identity is owned by the coordinator attachment. */
  nativeLaunch(launchId: string, attachment: string, workerId: string): ApiResponse {
    const launch = this.store.getLaunch(launchId);
    const owner = this.store.listAttachments().find((a) => a.id === attachment && !a.ended);
    if (!launch) return { status: 404, body: { error: 'no such launch' } };
    if (!owner?.session || launch.worker?.attachment !== attachment || launch.worker.id !== workerId || launch.worker.native?.coordinator !== owner.session.id) {
      return { status: 409, body: { error: 'native launch belongs to another coordinator or worker' } };
    }
    return { status: 200, body: { launchId, workerId, taskId: launch.taskId, state: launch.status, taskState: this.entry(launch.taskId).status.kind, model: launch.model, native: launch.worker.native } };
  }

  bindNativeChild(launchId: string, attachment: string, workerId: string, child: string, verifiedChild = false): ApiResponse {
    if (this.store.getKv('codex.bootstrap.' + launchId) && !verifiedChild) return { status: 403, body: { error: 'Use the verified child bootstrap.' } };
    const owned = this.nativeLaunch(launchId, attachment, workerId);
    if (owned.status !== 200) return owned;
    const host = this.store.listAttachments().find(a => a.id === attachment)?.session?.host;
    const validChild = host === 'opencode' ? /^ses_[A-Za-z0-9]{1,124}$/ : host === 'claude-code' ? /^[a-zA-Z0-9_-]{1,128}$/ : /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
    if (!validChild.test(child)) return { status: 400, body: { error: 'Invalid childId for the attached host' } };
    const launch = this.store.getLaunch(launchId)!;
    const native = launch.worker!.native!;
    if (native.child === child) return { status: 200, body: { ...owned.body, repeated: true } };
    if (launch.status !== 'live' || native.child || child === native.coordinator || this.store.listLaunches().some((l) => l.worker?.native?.child === child)) {
      return { status: 409, body: { error: 'bind a fresh child to a live launch exactly once; this child or launch is already bound' } };
    }
    this.store.transaction(() => {
      this.store.appendEvent({ kind: 'launch.childBound', launchId, taskId: launch.taskId, payload: { workerId, coordinator: native.coordinator, child } }, this.now());
      this.store.updateLaunch(launchId, { worker: { ...launch.worker!, native: { ...native, child } } });
    });
    return { status: 200, body: { ...owned.body, native: { ...native, child }, repeated: false } };
  }

  /**
   * Usage a worker posts for the launch it claimed, after its agent exits. Spawned launches keep
   * the runner as the sole source; the first usage recorded wins. See specs/pull-runner "Worker usage".
   */
  recordWorkerUsage(launchId: string, body: unknown, verifiedNative = false): ApiResponse {
    if (this.store.getKv('codex.bootstrap.' + launchId) && !verifiedNative) {
      return { status: 403, body: { error: 'Batch worker usage requires verified Codex runtime records.' } };
    }
    const bad = workerUsageError(body);
    if (bad) return bad;
    const { workerId, usage } = workerUsageBodySchema.parse(body);
    const cur = this.store.getLaunch(launchId);
    if (!cur) return { status: 404, body: { ok: false, reason: `no launch ${launchId}` } };
    if (cur.pid !== undefined || !cur.worker) return { status: 409, body: { ok: false, reason: `launch ${launchId} is not a claimed launch; its runner reports its usage` } };
    if (cur.worker.id !== workerId) return { status: 409, body: { ok: false, reason: `launch ${launchId} is held by another worker` } };
    if (cur.status !== 'live' && cur.status !== 'ended') return { status: 409, body: { ok: false, reason: `launch ${launchId} is ${cur.status}` } };
    if (hasUsage(cur)) return { status: 200, body: { ok: true, recorded: false } };
    const u = this.storeUsage(cur, { tokens: usage.tokens, ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}), source: 'worker' }, usage.model, usage.backend);
    return { status: 200, body: { ok: true, recorded: true, costUsd: u.costUsd } };
  }

  /**
   * Price a usage when it has tokens and no cost, then store it on the row and append `launch.usage`. A launch with a
   * final negotiated binding is accounted at its bound model and serving route instead (`accountBoundUsage`): the
   * posted model is compared, never used as a price key. See provider-profile-equivalence task 5.2.
   */
  private storeUsage(cur: Launch, u: Usage, postedModel?: string, postedBackend?: UsageReport['backend']): Usage {
    const route = boundAccountingRoute(cur);
    if (route) return this.storeBoundUsage(cur, u, route, postedModel, postedBackend);
    let costSource: Launch['costSource'];
    if (u.costUsd !== undefined) costSource = 'reported';
    else if (u.tokens) {
      const price = priceFor(this.config, postedModel ?? cur.model);
      if (price) {
        u.costUsd = priceUsage(u.tokens, price);
        costSource = 'priced';
      } else {
        const model = postedModel ?? cur.model ?? '(none)';
        if (!this.unpricedModelsLogged.has(model)) {
          this.unpricedModelsLogged.add(model);
          this.log.warn('launch usage has tokens but no price for its model; its cost is unknown and outside the run cost budget (set budgets.prices)', { model, launchId: cur.launchId });
        }
      }
    }
    this.store.transaction(() => {
      this.store.updateLaunch(cur.launchId, { costUsd: u.costUsd, turns: u.turns, durationMs: u.durationMs, tokens: u.tokens, usageSource: u.source, usageUnavailableReason: undefined, costSource });
      this.store.appendEvent({ kind: 'launch.usage', taskId: cur.taskId, launchId: cur.launchId, payload: { ...u, ...(costSource ? { costSource } : {}), ...(postedModel ? { model: postedModel } : {}) } }, this.now());
    });
    return u;
  }

  /**
   * The usage of a bound launch, accounted at the final model and serving route. The row gains `accounting` in the
   * same transaction as the first usage (a later post is a no-op), and a discrepancy (conflicting model, backend outside
   * the bound policy) is appended as `launch.usageDiscrepancy` and listed in `status.cost.usageDiscrepancies`.
   */
  private storeBoundUsage(cur: Launch, u: Usage, route: NonNullable<ReturnType<typeof boundAccountingRoute>>, postedModel?: string, postedBackend?: UsageReport['backend']): Usage {
    const { accounting, costUsd } = accountBoundUsage(route, u.tokens, { ...(postedModel !== undefined ? { model: postedModel } : {}), ...(postedBackend ? { backend: postedBackend } : {}), ...(u.costUsd !== undefined ? { costUsd: u.costUsd } : {}) }, { config: this.effective().config });
    const stored: Usage = { ...u };
    if (costUsd !== undefined) stored.costUsd = costUsd;
    else delete stored.costUsd;
    const costSource: Launch['costSource'] = accounting.costBasis === 'reported' ? 'reported' : accounting.costBasis === 'route-price' ? 'priced' : undefined;
    if (u.tokens && accounting.costBasis === 'unknown') {
      const key = `${accounting.runner}:${accounting.model}`;
      if (!this.unpricedModelsLogged.has(key)) {
        this.unpricedModelsLogged.add(key);
        this.log.warn('bound launch usage has no reported cost and no price for its bound model; its cost is unknown and outside the run cost budget (set budgets.prices under the bound model)', { model: accounting.model, launchId: cur.launchId, ...(accounting.discrepancies ? { discrepancies: accounting.discrepancies } : {}) });
      }
    }
    this.store.transaction(() => {
      this.store.updateLaunch(cur.launchId, { costUsd: stored.costUsd, turns: stored.turns, durationMs: stored.durationMs, tokens: stored.tokens, usageSource: stored.source, usageUnavailableReason: undefined, costSource, accounting });
      this.store.appendEvent({ kind: 'launch.usage', taskId: cur.taskId, launchId: cur.launchId, payload: { ...stored, ...(costSource ? { costSource } : {}), ...(postedModel ? { model: postedModel } : {}), accounting } }, this.now());
      if (accounting.discrepancies) this.store.appendEvent({ kind: 'launch.usageDiscrepancy', taskId: cur.taskId, launchId: cur.launchId, payload: { model: accounting.model, ...(accounting.reportedModel !== undefined ? { reportedModel: accounting.reportedModel } : {}), ...(accounting.reportedBackend ? { reportedBackend: accounting.reportedBackend } : {}), modelMatch: accounting.modelMatch, backendMatch: accounting.backendMatch, discrepancies: accounting.discrepancies } }, this.now());
    });
    return stored;
  }

  /**
   * One agent operation. `opts.connected` tells whether the caller is still there to read the answer (the HTTP route
   * passes its socket's state); without it the caller is taken to be there.
   */
  async agentCall(launchId: string, token: string, op: AgentOp, body: Record<string, unknown> = {}, opts: { boundChild?: string; fromShim?: boolean; connected?: () => boolean; onWait?: () => void } = {}): Promise<ApiResponse> {
    const replayed = op === 'prerequisite' ? this.prerequisiteReplay(launchId, token, body, opts.boundChild) : undefined;
    if (replayed) return replayed;
    if ((op === 'prerequisite' || op === 'report') && body['replayOnly'] === true) {
      const live = this.authenticate(launchId, token);
      if (!live) return { status: 401, body: { error: 'unauthorized' } };
      const seq = this.seqOf(body);
      const stored = op === 'report' && seq !== undefined ? (this.store.getDedup(launchId, seq) as ApiResponse | undefined) : undefined;
      if (stored) return stored;
      const cur = this.entry(live.taskId);
      if (cur.status.kind !== 'running' || cur.lease?.launchId !== launchId) return { status: 409, body: { error: 'notRunning', status: cur.status.kind } };
      return { status: 404, body: { error: 'noStoredAcknowledgement' } };
    }
    if (opts.boundChild !== undefined) {
      const bound = this.store.getLaunch(launchId);
      if (!bound || bound.worker?.native?.child !== opts.boundChild || !this.isActiveNativeClaim(bound) ||
          !secretMatchesHash(token, this.store.getKv('codex.lifecycle.' + launchId))) {
        return { status: 401, body: { error: 'unauthorized' } };
      }
      token = bound.token;
    }
    const launch = this.authenticate(launchId, token);
    if (!launch) return { status: 401, body: { error: 'unauthorized' } };
    if (this.store.getKv('codex.bootstrap.' + launchId) && !launch.worker?.native?.child) return { status: 403, body: { error: 'Native child bootstrap required.' } };
    // Integer fields are checked before anything is written, the lease renewal included. See specs/agent-protocol "Integer fields".
    const bad = op === 'inbox' ? undefined : agentIntegerError(body);
    if (bad) return bad;
    const badFingerprint = op === 'heartbeat' && accessOf(launch) === 'remote' ? heartbeatFingerprintError(body) : undefined;
    if (badFingerprint) return badFingerprint;
    noteShimContact(this.store, launch, op, body, Boolean(opts.fromShim), this.now());
    this.renewLease(launch);
    this.recordProgress(launch, op, body);
    switch (op) {
      case 'heartbeat':
        this.store.appendEvent({ kind: 'agent.heartbeat', taskId: launch.taskId, launchId, payload: body }, this.now());
        return { status: 200, body: { ok: true } };
      case 'inbox':
        return this.handleInbox(launchId, opts.connected ?? (() => true));
      case 'log': {
        const seq = this.seqOf(body);
        if (seq !== undefined) {
          const dup = this.store.getDedup(launchId, seq);
          if (dup) return dup as ApiResponse;
        }
        const res: ApiResponse = { status: 200, body: { ok: true } };
        this.store.transaction(() => {
          this.store.appendEvent({ kind: 'agent.log', taskId: launch.taskId, launchId, payload: { text: String(body['text'] ?? '') } }, this.now());
          if (seq !== undefined) this.store.putDedup(launchId, seq, res);
        });
        return res;
      }
      case 'report':
        return this.handleReport(launch, body);
      case 'block':
        return this.handleBlock(launch, body, opts.onWait);
      case 'prerequisite':
        return this.handlePrerequisite(launch, body);
    }
  }

  /**
   * The inbox hands out only durable notices and answers only once its own writes are durable, although it is a GET.
   * The notices held now are taken, then everything committed so far (those notices' records, the lease renewal and
   * the progress signal) is awaited; only the taken notices are then removed from the row, so a notice queued during
   * the wait stays for the next call, and the removal is awaited too. A caller that went away during a wait gets
   * nothing removed: gone before the removal, the notices stay; gone after it, they are put back at the front. The
   * next read hands them out again. See specs/agent-protocol "Durable inbox" and "Inbox notices handed out once".
   */
  private handleInbox(launchId: string, connected: () => boolean): Promise<ApiResponse> {
    // One inbox read per launch at a time, so two concurrent reads never hand out the same notice.
    const prev = this.inboxReads.get(launchId) ?? Promise.resolve();
    const run = prev.then(() => this.readInbox(launchId, connected));
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.inboxReads.set(launchId, settled);
    void settled.then(() => {
      if (this.inboxReads.get(launchId) === settled) this.inboxReads.delete(launchId);
    });
    return run;
  }

  private async readInbox(launchId: string, connected: () => boolean): Promise<ApiResponse> {
    const taken = this.store.getLaunch(launchId)?.notices ?? [];
    await this.waitDurable();
    if (taken.length && !connected()) return INBOX_CALLER_GONE;
    if (taken.length) {
      const handed = new Map<string, number>();
      for (const n of taken) handed.set(JSON.stringify(n), (handed.get(JSON.stringify(n)) ?? 0) + 1);
      const cur = this.store.getLaunch(launchId)?.notices ?? [];
      const rest = cur.filter((n) => {
        const k = JSON.stringify(n);
        const left = handed.get(k) ?? 0;
        if (left <= 0) return true;
        handed.set(k, left - 1);
        return false;
      });
      const removed = cur.filter((n) => !rest.includes(n));
      if (removed.length) this.store.updateLaunch(launchId, { notices: rest });
      await this.waitDurable();
      if (!connected()) {
        // Reads of one launch are serialized and notices are only appended meanwhile, so the front is where they were.
        if (removed.length && this.store.getLaunch(launchId)) this.store.updateLaunch(launchId, { notices: [...removed, ...(this.store.getLaunch(launchId)?.notices ?? [])] });
        return INBOX_CALLER_GONE;
      }
    }
    return { status: 200, body: { notices: taken } };
  }

  private seqOf(body: Record<string, unknown>): number | undefined {
    const s = body['seq'];
    return typeof s === 'number' && Number.isSafeInteger(s) && s >= 0 ? s : undefined;
  }

  private async handleReport(launch: Launch, body: Record<string, unknown>): Promise<ApiResponse> {
    const seq = this.seqOf(body);
    if (seq === undefined) return { status: 400, body: { error: 'seq required' } };
    const dup = this.store.getDedup(launch.launchId, seq);
    if (dup) return dup as ApiResponse;
    const entry = this.entry(launch.taskId);
    if (entry.status.kind !== 'running' || entry.lease?.launchId !== launch.launchId) {
      return { status: 409, body: { error: 'notRunning', status: entry.status.kind } };
    }
    const kind = body['kind'];
    if (kind === 'fail') {
      const parsed = failBodySchema.safeParse(body);
      if (!parsed.success) return { status: 400, body: { error: 'malformed', issues: parsed.error.issues } };
      const res: ApiResponse = { status: 200, body: { accepted: true, outcome: 'failed' } };
      this.store.transaction(() => {
        this.store.putReport({ launchId: launch.launchId, taskId: launch.taskId, kind: 'fail', body: parsed.data, createdAt: this.now() });
        this.store.appendEvent({ kind: 'agent.report', taskId: launch.taskId, launchId: launch.launchId, payload: { kind: 'fail', seq } }, this.now());
        this.fail(launch.taskId, { kind: 'agentFail', message: parsed.data.why, detail: parsed.data }, 'agent', 'fail');
        this.store.putDedup(launch.launchId, seq, res);
      });
      crashPoint('api.afterEventCommit');
      this.wake();
      return res;
    }
    if (kind !== 'submit') return { status: 400, body: { error: 'kind must be submit or fail' } };
    const parsed = submitBodySchema.safeParse(body);
    if (!parsed.success) return { status: 400, body: { error: 'malformed', issues: parsed.error.issues } };
    const badDep = this.invalidProposalDep(parsed.data.proposals);
    if (badDep) {
      return { status: 400, body: { error: 'malformed', issues: [{ path: ['proposals', badDep.index, 'deps'], message: `proposal "${badDep.title}" depends on ${badDep.dep}, which is not in the graph` }] } };
    }

    // A remote submit names the tip it pushed; a local one is sealed from its worktree and any sealedSha is ignored.
    let reportedSha: string | undefined;
    if (accessOf(launch) === 'remote') {
      const s = remoteSealedSha(body['sealedSha']);
      if (!s.ok) return { status: 400, body: { error: s.error, field: s.field } };
      reportedSha = s.sealedSha;
    }

    // A refused seal records nothing (no event, no dedup), so the same seq may be sent again once the cause is fixed.
    const seal = await this.sealSubmission(launch, parsed.data.summary, reportedSha);
    if (!seal.ok) return sealRefusal(seal);

    const res = this.store.transaction((): ApiResponse => {
      // The seal awaited git: recovery or the tick may have revoked this launch and relaunched the task meanwhile.
      // A revoked launch never changes task state. See specs/crash-recovery "Fencing".
      if (!this.authenticate(launch.launchId, launch.token)) return { status: 401, body: { error: 'unauthorized' } };
      const cur = this.entry(launch.taskId);
      if (cur.status.kind !== 'running' || cur.lease?.launchId !== launch.launchId) return { status: 409, body: { error: 'notRunning', status: cur.status.kind } };
      this.store.appendEvent({ kind: 'agent.report', taskId: launch.taskId, launchId: launch.launchId, payload: { kind: 'submit', seq, sealedSha: seal.sealedSha, ...(seal.committed ? { committedByOrchestrator: true } : {}) } }, this.now());
      const outcome = this.acceptSubmission(launch, parsed.data, seal.sealedSha);
      this.store.putDedup(launch.launchId, seq, outcome);
      return outcome;
    });
    crashPoint('api.afterEventCommit');
    this.wake();
    return res;
  }

  private invalidProposalDep(proposals: z.infer<typeof proposalSchema>[]): { index: number; title: string; dep: Id } | undefined {
    for (let i = 0; i < proposals.length; i++) {
      const p = proposals[i]!;
      const dep = (p.deps ?? []).find((d) => !this.graph().nodes.has(d));
      if (dep) return { index: i, title: p.title, dep };
    }
    return undefined;
  }

  /** Structural checks, then submitted + verifier job. Runs inside a transaction. */
  acceptSubmission(launch: Launch, report: z.infer<typeof submitBodySchema>, sealedSha: string): ApiResponse {
    const node = this.requireNode(launch.taskId);
    this.store.putReport({ launchId: launch.launchId, taskId: launch.taskId, kind: 'submit', body: report, sealedSha, createdAt: this.now() });
    // Proposals are held for a human; nothing joins the graph here. See specs/agent-protocol "Proposals in the report".
    const existing = this.store.listProposals({ taskId: launch.taskId }).length;
    report.proposals.forEach((p, i) => {
      if ((p.deps ?? []).some((d) => !this.graph().nodes.has(d))) return;
      const id = `${launch.taskId}-p${existing + i + 1}`;
      this.store.createProposal({ id, taskId: launch.taskId, launchId: launch.launchId, status: 'pending', payload: p, createdAt: this.now() });
      this.store.appendEvent({ kind: 'proposal.created', taskId: launch.taskId, launchId: launch.launchId, payload: { id, title: p.title } }, this.now());
    });
    // The agent's claim is recorded as submitted; structural checks are the verifier's first step.
    this.transition(launch.taskId, { kind: 'submitted' }, 'agent', 'submit', { interruptions: 0 });
    // The process may keep running for the report grace so its usage reaches the log. See specs/health-monitoring "Usage accounting".
    this.store.updateLaunch(launch.launchId, { reportedAt: this.now() });
    const check = checkSubmission({
      sealedSha,
      baseSha: launch.baseSha,
      noChanges: Boolean(report.noChanges),
      criteria: this.acceptanceCriteria(node),
      covered: report.acceptance.map((a) => a.criterion),
    });
    if (!check.ok) {
      const detail = check.reason === 'missingAcceptanceEvidence' ? { uncovered: check.uncovered } : undefined;
      this.fail(launch.taskId, { kind: check.reason, message: check.message, detail }, 'verifier', 'verificationFailed', failedWorkOf(check.reason, launch, sealedSha));
      return { status: 200, body: { accepted: false, outcome: 'failed', reason: check.reason, ...(detail ?? {}) } };
    }
    const job: VerifierJob = {
      jobId: randomUUID(),
      taskId: launch.taskId,
      launchId: launch.launchId,
      sealedSha,
      baseSha: launch.baseSha,
      status: 'queued',
      applied: false,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    this.store.createJob(job);
    return { status: 200, body: { accepted: true, outcome: 'submitted', sealedSha } };
  }

  acceptanceCriteria(node: GraphNode): string[] {
    const raw = this.payloadOf(node)['acceptanceCriteria'];
    if (Array.isArray(raw)) return raw.map(String);
    if (typeof raw === 'string' && raw.trim()) return raw.split('\n').map((s) => s.replace(/^[-*]\s*/, '').trim()).filter(Boolean);
    return [];
  }

  /** The prerequisite a task could name, or why it cannot: it must be in the graph, not the task itself, and not already a dependency or a dependent. */
  private prerequisiteRefusal(taskId: Id, ref: PrerequisiteRef): string | undefined {
    if (ref.kind === 'issue') return undefined;
    const g = this.graph();
    if (ref.id === taskId) return `task ${taskId} cannot be its own prerequisite`;
    if (!g.nodes.has(ref.id)) return `prerequisite ${ref.id} is not in the graph`;
    if (q.closure(g, taskId).has(ref.id)) return `${ref.id} is already a dependency of ${taskId}`;
    if (q.closure(g, ref.id).has(taskId)) return `${ref.id} depends on ${taskId}, so ${taskId} cannot wait on it`;
    return undefined;
  }

  /**
   * The stored acknowledgement of a prerequisite report, for its authenticated original caller once the launch has
   * ended: the report cleared the lease, so the launch no longer authenticates, yet the protocol promises the same
   * answer for the same `seq`. Reads only; the launch is not reopened and nothing is written.
   */
  private prerequisiteReplay(launchId: string, token: string, body: Record<string, unknown>, boundChild?: string): ApiResponse | undefined {
    const launch = this.store.getLaunch(launchId);
    const seq = this.seqOf(body);
    if (!launch || seq === undefined) return undefined;
    const authenticated = boundChild !== undefined
      ? launch.worker?.native?.child === boundChild && secretMatchesHash(token, this.store.getKv('codex.lifecycle.' + launchId))
      : secretEquals(token, launch.token);
    if (!authenticated) return undefined;
    const stored = this.store.getDedup(launchId, seq) as ApiResponse | undefined;
    const answer = stored?.body as Record<string, unknown> | undefined;
    return answer?.['accepted'] === true && answer['kind'] === 'needsPrerequisite' ? stored : undefined;
  }

  /**
   * The agent found that its task first needs another task or an outside issue. Its work is sealed as for a submit,
   * the task is blocked (so its lease, capacity and scope go) with that work in the carry, and the dependency is
   * proposed for the operator to accept. No attempt is spent. See specs/agent-protocol "Prerequisite found".
   */
  private async handlePrerequisite(launch: Launch, body: Record<string, unknown>): Promise<ApiResponse> {
    const seq = this.seqOf(body);
    if (seq === undefined) return { status: 400, body: { error: 'seq required' } };
    const dup = this.store.getDedup(launch.launchId, seq);
    if (dup) return dup as ApiResponse;
    const entry = this.entry(launch.taskId);
    if (entry.status.kind !== 'running' || entry.lease?.launchId !== launch.launchId) {
      return { status: 409, body: { error: 'notRunning', status: entry.status.kind } };
    }
    const parsed = prerequisiteBodySchema.safeParse(body);
    if (!parsed.success) return { status: 400, body: { error: 'malformed', issues: parsed.error.issues } };
    const { prerequisite, message } = parsed.data;
    const refused = this.prerequisiteRefusal(launch.taskId, prerequisite);
    if (refused) return { status: 400, body: { error: 'malformed', issues: [{ path: ['prerequisite'], message: refused }] } };

    let reportedSha: string | undefined;
    if (accessOf(launch) === 'remote') {
      const s = remoteSealedSha(body['sealedSha']);
      if (!s.ok) return { status: 400, body: { error: s.error, field: s.field } };
      reportedSha = s.sealedSha;
    }
    // INVARIANT: a refused seal records nothing, so the same seq may be sent again once the cause is fixed.
    const seal = await this.sealSubmission(launch, parsed.data.summary ?? message, reportedSha);
    if (!seal.ok) return sealRefusal(seal);

    const res = this.store.transaction((): ApiResponse => {
      // INVARIANT: the seal awaited git, so recovery or the tick may have revoked this launch meanwhile.
      if (!this.authenticate(launch.launchId, launch.token)) return { status: 401, body: { error: 'unauthorized' } };
      const cur = this.entry(launch.taskId);
      if (cur.status.kind !== 'running' || cur.lease?.launchId !== launch.launchId) return { status: 409, body: { error: 'notRunning', status: cur.status.kind } };
      const id = `${launch.taskId}-p${this.store.listProposals({ taskId: launch.taskId }).length + 1}`;
      const label = prerequisite.kind === 'task' ? prerequisite.id : prerequisite.ref;
      this.store.createProposal({
        id,
        kind: 'dependency',
        edge: { task: launch.taskId, prerequisite, reason: message },
        taskId: launch.taskId,
        launchId: launch.launchId,
        status: 'pending',
        payload: { title: `${launch.taskId} waits on ${label}`, description: message, acceptanceCriteria: [] },
        createdAt: this.now(),
      });
      this.store.appendEvent({ kind: 'agent.prerequisite', taskId: launch.taskId, launchId: launch.launchId, payload: { seq, prerequisite, message, proposal: id, sealedSha: seal.sealedSha } }, this.now());
      this.store.appendEvent({ kind: 'proposal.created', taskId: launch.taskId, launchId: launch.launchId, payload: { id, title: `${launch.taskId} waits on ${label}` } }, this.now());
      const kept = seal.sealedSha.toLowerCase() !== launch.baseSha.toLowerCase();
      const interrupted: InterruptedContext | undefined = kept
        ? { priorLaunchId: launch.launchId, priorBranch: launch.branch, headSha: seal.sealedSha, reason: `waiting on prerequisite ${label}`, interruptions: (cur.interruptions ?? 0) + 1 }
        : cachedContext(launch)?.interrupted;
      this.transition(launch.taskId, { kind: 'blocked', reason: { kind: 'needsPrerequisite', message, prerequisite, proposal: id } }, 'agent', 'prerequisiteFound', { carry: interrupted ? { interrupted } : undefined }, { proposal: id });
      this.store.updateLaunch(launch.launchId, { reportedAt: this.now() });
      const out: ApiResponse = { status: 200, body: { accepted: true, outcome: 'blocked', kind: 'needsPrerequisite', proposal: id, sealedSha: seal.sealedSha, kept } };
      this.store.putDedup(launch.launchId, seq, out);
      return out;
    });
    crashPoint('api.afterEventCommit');
    this.wake();
    return res;
  }

  /** `onWait` is called once the question is recorded and the call starts waiting for its answer (the HTTP route parks the request). */
  private async handleBlock(launch: Launch, body: Record<string, unknown>, onWait?: () => void): Promise<ApiResponse> {
    const seq = this.seqOf(body);
    if (seq === undefined) return { status: 400, body: { error: 'seq required' } };
    const dup = this.store.getDedup(launch.launchId, seq);
    if (dup) return dup as ApiResponse;
    const entry = this.entry(launch.taskId);
    // Replay while still waiting: re-attach to the same question.
    if (entry.status.kind === 'waiting' && entry.status.seq === seq && entry.lease?.launchId === launch.launchId) {
      return this.waitFor(launch.launchId, seq, onWait);
    }
    if (entry.status.kind === 'running' && launch.pendingAnswer?.seq === seq) {
      return { status: 200, body: { answer: launch.pendingAnswer.answer } };
    }
    if (entry.status.kind !== 'running' || entry.lease?.launchId !== launch.launchId) {
      return { status: 409, body: { error: 'notRunning', status: entry.status.kind } };
    }
    const parsed = questionSchema.safeParse(body);
    if (!parsed.success) return { status: 400, body: { error: 'malformed', issues: parsed.error.issues } };
    const question: Question = parsed.data;
    const waitingCount = [...this.overlay().values()].filter((e) => e.status.kind === 'waiting').length;
    if (waitingCount >= this.config.maxWaiting) {
      const res: ApiResponse = { status: 200, body: { timeout: true, reason: 'waitingCapExceeded' } };
      this.store.transaction(() => {
        this.transition(launch.taskId, { kind: 'blocked', reason: { ...question } }, 'agent', 'fallbackBlock');
        this.store.appendEvent({ kind: 'agent.block', taskId: launch.taskId, launchId: launch.launchId, payload: { seq, question, capped: true } }, this.now());
        this.store.putDedup(launch.launchId, seq, res);
      });
      this.wake();
      return res;
    }
    this.store.transaction(() => {
      this.transition(launch.taskId, { kind: 'waiting', question, askedAt: this.now(), seq }, 'agent', 'block', { lease: entry.lease });
      this.store.updateLaunch(launch.launchId, { waitingSince: this.now() });
      this.store.appendEvent({ kind: 'agent.block', taskId: launch.taskId, launchId: launch.launchId, payload: { seq, question } }, this.now());
    });
    crashPoint('api.afterEventCommit');
    this.wake();
    return this.waitFor(launch.launchId, seq, onWait);
  }

  private waitFor(launchId: string, seq: number, onWait?: () => void): Promise<ApiResponse> {
    return new Promise<ApiResponse>((resolve) => {
      const list = this.waiters.get(launchId) ?? [];
      list.push({ seq, resolve });
      this.waiters.set(launchId, list);
      onWait?.();
    });
  }

  resolveWaiters(launchId: string, res: ApiResponse): void {
    const list = this.waiters.get(launchId);
    if (!list) return;
    this.waiters.delete(launchId);
    for (const w of list) w.resolve(res);
  }

  hasWaiter(launchId: string): boolean {
    return (this.waiters.get(launchId)?.length ?? 0) > 0;
  }

  /** Apply a fallback report file found after the process died. */
  applyFallback(launch: Launch, fb: FallbackReport): void {
    const entry = this.entry(launch.taskId);
    if (entry.lease?.launchId !== launch.launchId || (entry.status.kind !== 'running' && entry.status.kind !== 'waiting')) return;
    this.store.transaction(() => {
      this.store.appendEvent({ kind: 'agent.fallback', taskId: launch.taskId, launchId: launch.launchId, payload: { kind: fb.kind, seq: fb.seq, ...(fb.body['__committedByOrchestrator'] ? { committedByOrchestrator: true } : {}) } }, this.now());
      if (entry.status.kind === 'waiting') {
        // Process died while waiting: degrade to blocked, keep question and answer.
        this.transition(launch.taskId, { kind: 'blocked', reason: { ...entry.status.question, answer: entry.status.answer } }, 'orchestrator', 'maxWaitOrDead');
        return;
      }
      if (fb.kind === 'submit') {
        const parsed = submitBodySchema.safeParse(fb.body);
        if (!parsed.success) {
          this.fail(launch.taskId, { kind: 'malformedReport', message: 'fallback submit malformed' }, 'orchestrator', 'deadOrExpired');
          return;
        }
        // Seal synchronously is impossible here (workspace is async); the caller pre-seals via sealForFallback.
        const sealedSha = String(fb.body['__sealedSha'] ?? '');
        if (!sealedSha) {
          this.fail(launch.taskId, { kind: 'malformedReport', message: 'fallback submit could not be sealed (dirty worktree or missing head)' }, 'orchestrator', 'deadOrExpired');
          return;
        }
        this.acceptSubmission(launch, parsed.data, sealedSha);
      } else if (fb.kind === 'fail') {
        const parsed = failBodySchema.safeParse(fb.body);
        this.store.putReport({ launchId: launch.launchId, taskId: launch.taskId, kind: 'fail', body: fb.body, createdAt: this.now() });
        this.fail(launch.taskId, { kind: 'agentFail', message: parsed.success ? parsed.data.why : 'fallback fail', detail: fb.body }, 'agent', 'fail');
      } else {
        const parsed = questionSchema.safeParse(fb.body);
        const question: Question = parsed.success ? parsed.data : { kind: 'needsDecision', message: String(fb.body['message'] ?? 'blocked') };
        this.transition(launch.taskId, { kind: 'blocked', reason: { ...question } }, 'agent', 'fallbackBlock');
      }
    });
  }

  // ---- operator API ----

  private operatorEvent(kind: string, taskId: Id | undefined, payload: Record<string, unknown>): void {
    this.store.appendEvent({ kind: `operator.${kind}`, taskId, payload }, this.now());
  }

  answer(taskId: Id, text: string): { ok: true } | { ok: false; reason: string } {
    const entry = this.entry(taskId);
    const leased = entry.lease ? this.store.getLaunch(entry.lease.launchId) : undefined;
    if (entry.status.kind === 'waiting' && (!leased || leased.status === 'ended' || leased.status === 'revoked')) {
      // Its launch ended while it waited (a claimed launch whose worktree a fresh clone lost): nothing can resume, so the
      // answer goes into a retry at no cost. See specs/crash-recovery "Waiting claim with a lost worktree".
      const { question } = entry.status;
      this.store.transaction(() => {
        this.operatorEvent('answer', taskId, { text });
        this.transition(taskId, { kind: 'blocked', reason: { ...question, answer: text } }, 'orchestrator', 'maxWaitOrDead');
        this.unblock(taskId, { answer: text });
      });
      this.wake();
      return { ok: true };
    }
    if (entry.status.kind === 'waiting') {
      this.store.transaction(() => {
        this.operatorEvent('answer', taskId, { text });
        this.store.setEntry(taskId, { ...entry, status: { ...entry.status, answer: text } as Status, updatedAt: this.now() });
      });
      this.wake();
      return { ok: true };
    }
    if (entry.status.kind === 'blocked') {
      if (this.staging.has(taskId)) return { ok: false, reason: `a dependency decision for ${taskId} is being applied` };
      this.store.transaction(() => {
        this.operatorEvent('answer', taskId, { text });
        const reason = (entry.status as { reason: BlockedReason }).reason;
        const carry: AttemptContext = { ...(entry.carry ?? {}), question: { kind: reason.kind, message: reason.message, options: reason.options }, answer: text };
        this.transition(taskId, { kind: 'unstarted' }, 'human', 'unblock', { carry });
      });
      this.wake();
      return { ok: true };
    }
    return { ok: false, reason: `task ${taskId} is ${entry.status.kind}; nothing to answer` };
  }

  cancel(taskId: Id, reason: string, releasesDependents = this.config.cancelReleasesDependentsDefault): { ok: true } | { ok: false; reason: string } {
    if (this.staging.has(taskId)) return { ok: false, reason: `a dependency decision for ${taskId} is being applied` };
    const entry = this.entry(taskId);
    if (entry.status.kind === 'done' || entry.status.kind === 'cancelled') {
      return { ok: false, reason: `task ${taskId} is ${entry.status.kind}` };
    }
    const remoteVerifier = this.config.verifier?.mode === 'remote';
    this.store.transaction(() => {
      this.operatorEvent('cancel', taskId, { reason, releasesDependents });
      this.transition(taskId, { kind: 'cancelled', reason, releasesDependents }, 'human', 'cancel');
      // Under verifier.mode remote an offered job without a stored result goes too, claimed or not; its four fields are
      // kept. See specs/task-lifecycle "Cancellation: offered verify jobs".
      const offered = remoteVerifier ? this.store.listJobs({ taskId, status: 'checking', applied: false }).filter((j) => j.offer !== undefined && j.result === undefined) : [];
      for (const job of [...this.store.listJobs({ taskId, status: ['queued', 'held'] }), ...offered]) {
        this.store.updateJob(job.jobId, { status: 'dropped', applied: true, updatedAt: this.now() });
      }
    });
    for (const l of this.store.listLaunches({ taskId, status: 'live' })) {
      this.resolveWaiters(l.launchId, { status: 200, body: { timeout: true, reason: 'cancelled' } });
    }
    // The wait of a dropped offered job reads its row at once, with no tick, and ends.
    if (remoteVerifier) wakeVerifyWaiters(this);
    this.wake();
    return { ok: true };
  }

  /** Context for the next brief of a task relaunched after reopen, uncancel, or a cascade reset. */
  revisionContext(id: Id, cause: RevisionContext['cause'], upstream?: Id): RevisionContext | undefined {
    const prior = [...this.store.listLaunches({ taskId: id })].sort((a, b) => a.launchNo - b.launchNo).at(-1);
    if (!prior) return undefined;
    const published = this.store.listJobs({ taskId: id, status: 'published' }).at(-1);
    const report = this.store.getCompletionReport(id);
    return {
      cause,
      ...(upstream ? { upstream } : {}),
      priorLaunchId: prior.launchId,
      // A branch lost with a previous clone is not named. See specs/crash-recovery "Context naming lost work".
      ...(this.lostRefs.has(prior.branch) ? {} : { priorBranch: prior.branch }),
      ...(published?.publishedSha && !this.lostRefs.has(published.publishedSha) ? { priorPublishedSha: published.publishedSha } : {}),
      ...(report ? { priorReportSummary: String(report.body['summary'] ?? '') } : {}),
    };
  }

  /** Reset a done or submitted milestone to unstarted, keeping its review history. See specs/task-lifecycle "Milestone reset". */
  resetMilestone(id: Id, reason: 'upstreamReopened' | 'depsChanged', upstream?: Id): boolean {
    const entry = this.entry(id);
    if (entry.status.kind !== 'done' && entry.status.kind !== 'submitted') return false;
    this.store.transaction(() => {
      this.transition(id, { kind: 'unstarted' }, 'orchestrator', 'milestoneReset', { accepted: undefined, integrationSha: undefined }, { reason, upstream });
      this.store.appendEvent({ kind: 'milestone.reset', taskId: id, payload: { reason, upstream, from: entry.status.kind, reviewVersion: entry.reviewVersion } }, this.now());
    });
    return true;
  }

  /**
   * Reopen a done or cancelled node. Plain reopen refuses when a started task is
   * reachable through milestones; `cascade` records a plan the tick applies.
   * See specs/task-lifecycle "Reopen guard" and "Cascade reopen".
   */
  reopen(taskId: Id, opts: { cascade?: boolean } = {}): ReopenResult {
    if (opts.cascade) return this.cascadeReopen(taskId);
    const r = q.revocable(this.graph(), this.overlay(), taskId);
    if (!r.ok) return { ok: false, reason: r.reason, blockers: r.blockers };
    const entry = this.entry(taskId);
    const node = this.requireNode(taskId);
    const from = entry.status.kind;
    const resets = r.resets.map((m) => ({ id: m, from: this.entry(m).status.kind }));
    this.store.transaction(() => {
      this.operatorEvent('reopen', taskId, { cascade: false, resets: r.resets });
      const revision = node.kind === 'task' ? this.revisionContext(taskId, 'reopened') : undefined;
      this.transition(taskId, { kind: 'unstarted' }, 'human', from === 'done' ? 'reopen' : 'uncancel', { carry: revision ? { revision } : undefined, accepted: undefined, integrationSha: undefined });
      for (const m of r.resets) this.resetMilestone(m, 'upstreamReopened', taskId);
    });
    this.wake();
    return { ok: true, reset: [{ id: taskId, from }, ...resets] };
  }

  private cascadeReopen(taskId: Id): ReopenResult {
    const node = this.graph().nodes.get(taskId);
    const entry = this.entry(taskId);
    if (!node || node.kind === 'external') return { ok: false, reason: `node ${taskId} cannot be reopened` };
    if (entry.status.kind !== 'done' && entry.status.kind !== 'cancelled') return { ok: false, reason: `node ${taskId} is ${entry.status.kind}, not done or cancelled` };
    if (this.pendingCascade()) return { ok: false, reason: 'a cascade is already pending; retry after the next tick' };
    const plan = q.cascadePlan(this.graph(), this.overlay(), taskId);
    for (const step of plan) {
      if (this.store.listJobs({ taskId: step.id, status: 'publishing' }).length) {
        return { ok: false, reason: `${step.id} is publishing; retry after it settles`, publishing: step.id };
      }
    }
    this.store.transaction(() => {
      this.operatorEvent('reopen', taskId, { cascade: true, plan });
      this.store.setKv('cascade.pending', JSON.stringify({ target: taskId, plan, recordedAt: this.now() }));
    });
    crashPoint('cascade.afterPlan');
    this.wake();
    return { ok: true, reset: plan };
  }

  pendingCascade(): { target: Id; plan: CascadeStep[]; recordedAt: number } | undefined {
    const raw = this.store.getKv('cascade.pending');
    return raw ? (JSON.parse(raw) as { target: Id; plan: CascadeStep[]; recordedAt: number }) : undefined;
  }

  clearPendingCascade(): void {
    this.store.setKv('cascade.pending', '');
  }

  unblock(taskId: Id, opts: { answer?: string; acceptCandidate?: boolean; fenced?: boolean } = {}): { ok: true } | { ok: false; reason: string } {
    if (this.staging.has(taskId) && !opts.fenced) return { ok: false, reason: `a dependency decision for ${taskId} is being applied` };
    const entry = this.entry(taskId);
    if (entry.status.kind !== 'blocked') return { ok: false, reason: `task ${taskId} is ${entry.status.kind}` };
    const reason = entry.status.reason;
    this.store.transaction(() => {
      this.operatorEvent('unblock', taskId, opts);
      if (opts.acceptCandidate && reason.candidate) {
        const existing = this.store.getPayloadOverlay(taskId, this.graphRev()) ?? {};
        this.store.setPayloadOverlay(taskId, this.graphRev(), { ...existing, ...reason.candidate });
      }
      const carry: AttemptContext | undefined = opts.answer
        ? { ...(entry.carry ?? {}), question: { kind: reason.kind, message: reason.message, options: reason.options }, answer: opts.answer }
        : entry.carry;
      this.transition(taskId, { kind: 'unstarted' }, 'human', 'unblock', { carry });
    });
    this.wake();
    return { ok: true };
  }

  acceptMilestone(id: Id, sha: string, version: number): { ok: true } | { ok: false; reason: string } {
    const node = this.requireNode(id);
    const entry = this.entry(id);
    if (node.kind !== 'milestone') return { ok: false, reason: `${id} is not a milestone` };
    if (entry.status.kind !== 'submitted') return { ok: false, reason: `${id} is ${entry.status.kind}` };
    if (entry.integrationSha !== sha || entry.reviewVersion !== version) {
      return { ok: false, reason: `stale review: current is version ${entry.reviewVersion} at ${entry.integrationSha}` };
    }
    this.store.transaction(() => {
      this.operatorEvent('accept', id, { sha, version });
      this.transition(id, { kind: 'done' }, 'human', 'accept', { accepted: { sha, version } }, { sha, version });
    });
    this.wake();
    return { ok: true };
  }

  rejectMilestone(id: Id, note: string): { ok: true } | { ok: false; reason: string } {
    const node = this.requireNode(id);
    const entry = this.entry(id);
    if (node.kind !== 'milestone') return { ok: false, reason: `${id} is not a milestone` };
    if (entry.status.kind !== 'submitted') return { ok: false, reason: `${id} is ${entry.status.kind}` };
    if (!note.trim()) return { ok: false, reason: 'a note is required' };
    this.store.transaction(() => {
      this.operatorEvent('reject', id, { note });
      this.transition(id, { kind: 'blocked', reason: { kind: 'milestoneRejected', message: note, note } }, 'human', 'reject', undefined, { note });
    });
    return { ok: true };
  }

  /** Queue a message for the task's live launch. See specs/operator-control "Nudge". */
  nudge(taskId: Id, message: string): { ok: true } | { ok: false; reason: string } {
    const entry = this.entry(taskId);
    const live = entry.lease ? this.store.getLaunch(entry.lease.launchId) : undefined;
    if (!live || live.status !== 'live' || (entry.status.kind !== 'running' && entry.status.kind !== 'waiting')) {
      return { ok: false, reason: `task ${taskId} is ${entry.status.kind}; no live launch to nudge` };
    }
    this.store.transaction(() => {
      this.operatorEvent('nudge', taskId, { message });
      this.queueNotice(live.launchId, { kind: 'nudge', message });
    });
    return { ok: true };
  }

  /**
   * Hand a parked launch to a worker. Idempotent per worker id. See specs/pull-runner
   * "Claim", "Worker identity", and "Access modes".
   */
  async claim(opts: ClaimRequest): Promise<ApiResponse> {
    const result = await this.grantClaim(opts);
    if (result.status === 200) {
      const current = this.store.getLaunch(String(result.body.launchId));
      if (!current || !this.authenticate(current.launchId, current.token) || current.status !== 'live' || this.heldBy(opts.workerId.trim())?.launchId !== current.launchId) return refusal(409, 'notClaimable', 'The launch was revoked during handoff.');
    }
    return result;
  }

  private async grantClaim(opts: ClaimRequest): Promise<ApiResponse> {
    const access = opts.access ?? 'local';
    if (!(RUNNER_ACCESSES as readonly string[]).includes(access)) return { status: 400, body: { error: `unknown access ${access}` } };
    // A worker of the other access cannot work this run's launches: refused before anything changes. See specs/pull-runner "Access modes".
    const runAccess = this.config.runner.access;
    if (access !== runAccess) {
      return { status: 409, body: { ok: false, reason: `this run is ${runAccess}; a worker with access ${access} cannot claim its launches`, access, runAccess } };
    }
    const attachment = this.store.listAttachments().find((a) => a.id === opts.attachment && !a.ended);
    if (opts.attachment && !attachment) return { status: 409, body: { error: 'attachment is missing or ended; register before claiming' } };
    const destinationError = destinationConflict(this.store, opts);
    if (destinationError) return destinationError;
    const ticket = opts.offerId !== undefined ? readTicket(this.store, opts.offerId) : undefined;
    if (opts.offerId !== undefined) {
      const row = ticket && this.store.getLaunch(ticket.launchId);
      if (!ticket || !row || !(this.ownsLaunch(row) || (row.status === 'live' && this.heldBy(opts.workerId.trim())?.launchId === row.launchId)) || (opts.taskId && opts.taskId !== row.taskId) ||
          ticket.destination !== readDestination(this.store)?.value) {
        return refusal(409, 'notClaimable', 'The dispatch offer is stale.');
      }
      const negotiating = opts.negotiation?.executionProfile !== undefined;
      if (negotiating !== (ticket.claim === 'negotiated')) return refusal(409, 'profileChanged', 'Use the claim protocol of the dispatch offer.');
      if (negotiating) {
        const profile = parseProfileField(opts.negotiation!.executionProfile);
        if (!profile.ok) return profile.refusal;
        if (profile.value.digest !== ticket.profileDigest) return refusal(409, 'profileChanged', 'The offer was issued for another profile.');
      } else if (!opts.receiptKey || opts.receiptKey.length < 16 || opts.receiptKey.length > 256) {
        return refusal(400, 'invalidNegotiation', 'An exact offer requires a private receiptKey of 16 to 256 characters.');
      }
      if (row.status === 'claimable' && !activeBinding(row, this.now()) &&
          (ticket.graphRev !== this.graphRev() || ticket.policyDigest !== this.effective().profileEquivalence.digest ||
           (access !== 'remote' && ticket.capabilityDigest !== secretHash(this.store.getKv('dispatch.profile') ?? '')))) {
        return refusal(409, 'notClaimable', 'The dispatch offer changed. Poll for a current offer.');
      }
      opts = { ...opts, taskId: row.taskId };
    }
    if (opts.native && (access !== 'local' || !attachment?.session || opts.runner !== attachment.session.host)) {
      return { status: 409, body: { error: 'native claims require a live session attachment, local access and its host runner' } };
    }
    const workerId = String(opts.workerId ?? '').trim();
    if (!workerId) return { status: 400, body: { error: 'workerId is required' } };
    const pool = access === 'remote' && readDestination(this.store)?.value === 'remote-pool';
    if (!pool && !ticket && this.store.getKv('dispatch.capacity') !== undefined && !this.heldBy(workerId) && !this.reservedBy(workerId, this.now())) {
      return refusal(409, 'notClaimable', 'Poll the destination for a current dispatch offer.');
    }
    // The kinds this worker can run; absent means any. A worker never takes a launch prepared for a CLI it does not run. See specs/pull-runner "Claim".
    const kinds = opts.runner === undefined ? undefined : Array.isArray(opts.runner) ? opts.runner : [opts.runner];
    const badKind = kinds?.find((k) => !isRunnerKind(k));
    if (badKind !== undefined || kinds?.length === 0) return { status: 400, body: { error: `runner must be one of ${RUNNER_KINDS.join(', ')} or a list of them; got ${JSON.stringify(opts.runner)}` } };
    // A negotiated claim: executionProfile and claimKey, validated together and against the run before any launch is
    // read for handover or written. A request with neither keeps the exact path below unchanged. See the pull-runner
    // delta of provider-profile-equivalence "Negotiated claim execution profile" and "Claim: request fields".
    if (opts.negotiation) {
      const parsed = parseNegotiation(opts.negotiation);
      if (!parsed.ok) return parsed.refusal;
      if (parsed.value) {
        const nativeCoordinator = opts.native ? attachment!.session!.id : undefined;
        return this.negotiatedClaim({ ...opts, workerId, nativeCoordinator }, parsed.value, kinds as RunnerKind[] | undefined, access as 'local' | 'remote', credentialHashOf(opts.credential));
      }
    }
    if (pool && (!opts.receiptKey || opts.receiptKey.length < 16 || opts.receiptKey.length > 256)) {
      return { status: 409, body: { code: 'poolReceiptRequired', error: 'A pool claim requires a private process receipt.' } };
    }
    const ownerReceipt = (pool || ticket) && opts.receiptKey
      ? secretHash(JSON.stringify([ticket?.offerId, opts.receiptKey, opts.credential])) : undefined;
    const runs =(l: Launch) => kinds === undefined || kinds.includes(runnerOf(l));
    // A worker holds a launch only while its task still runs or waits on it; a submitted launch stays live until reconcile ends it.
    const held = this.heldBy(workerId);
    // A negotiated binding is never retrieved by an exact (legacy-shaped) request: the public worker id alone gets no
    // token and changes nothing, whether the binding is live or still a reservation (provider-profile-equivalence 3.2,
    // pull-runner delta "Negotiated claim idempotency"). Exact launches keep their idempotency per worker id.
    const negotiated = held && negotiatedRecord(held) ? held : this.reservedBy(workerId, this.now());
    if (negotiated) {
      return refusal(409, 'claimNotOwned', `worker ${workerId} has a negotiated binding for ${negotiated.taskId}; repeat the negotiated claim with its credential, claimKey and executionProfile`, {
        launchId: negotiated.launchId,
      });
    }
    if (held) {
      const receipt = this.store.getKv('dispatch.owner.' + held.launchId);
      if ((pool || receipt) && !secretEquals(receipt, ownerReceipt)) {
        return refusal(409, 'claimNotOwned', 'Repeat the claim with its original offer and private receipt.');
      }
      if ((held.worker?.native || opts.native) && (held.worker?.attachment !== opts.attachment || !held.worker?.native || !opts.native)) {
        return { status: 409, body: { error: 'worker id is held by a different coordinator or execution mode' } };
      }
      if (opts.taskId && opts.taskId !== held.taskId) {
        return { status: 409, body: { ok: false, reason: `worker ${workerId} already holds launch ${held.launchId} for ${held.taskId}`, launchId: held.launchId, taskId: held.taskId } };
      }
      return { status: 200, body: await this.claimResponse(held, true) };
    }
    if (readDestination(this.store) ? this.dispatchHeld() : this.isPaused()) return { status: 404, body: { error: 'dispatch is held', paused: this.isPaused() } };
    if (readDestination(this.store) && !dispatchSlots(this)) return refusal(409, 'nothingEligible', 'No destination slots are free.');
    let launch: Launch | undefined;
    if (opts.taskId) {
      const launches = [...this.store.listLaunches({ taskId: opts.taskId })].sort((a, b) => a.launchNo - b.launchNo);
      const latest = launches.at(-1);
      if (!latest) return { status: 404, body: { error: `task ${opts.taskId} has no launch`, paused: false } };
      if (latest.status !== 'claimable') return { status: 409, body: { ok: false, reason: `launch of ${opts.taskId} is ${latest.status}`, state: latest.status, launchId: latest.launchId } };
      // A launch a negotiated claim has reserved is not handed to anyone else while the reservation stands.
      const cooling = this.launchHold(latest, undefined, true);
      if (cooling) return refusal(409, 'poolExhausted', `launch of ${opts.taskId} is held until pool ${cooling.name} resets`, { launchId: latest.launchId, pool: cooling.name, resetAt: cooling.resetAt });
      if (activeBinding(latest, this.now())) return { status: 409, body: { ok: false, code: 'reserved', reason: `launch of ${opts.taskId} is reserved by a negotiated claim`, state: latest.status, launchId: latest.launchId } };
      if (!runs(latest)) {
        return { status: 409, body: { ok: false, reason: `launch of ${opts.taskId} is for runner ${runnerOf(latest)}; this worker runs ${kinds!.join(', ')}`, runner: runnerOf(latest), launchId: latest.launchId } };
      }
      launch = latest;
    } else {
      const at = this.now();
      const holds = activeHolds(this.store, at);
      launch = [...this.store.listLaunches({ status: 'claimable' })].filter((l) => runs(l) && !activeBinding(l, at) && !this.launchHold(l, holds, true)).sort((a, b) => (a.claimableAt ?? a.createdAt) - (b.claimableAt ?? b.createdAt) || a.createdAt - b.createdAt).at(0);
      if (!launch) return { status: 404, body: { error: kinds ? `nothing is claimable for runner ${kinds.join(', ')}` : 'nothing is claimable', paused: false } };
    }
    const wait = claimGated(this, launch, () => this.grantClaim(opts)); const early = wait && await wait; if (early) return early;
    const entry = this.entry(launch.taskId);
    if (entry.status.kind !== 'running' || entry.lease?.launchId !== launch.launchId) {
      return { status: 409, body: { ok: false, reason: `launch ${launch.launchId} is superseded`, state: launch.status } };
    }
    const now = this.now();
    const lease = entry.lease;
    let lapsed: PendingBinding | undefined;
    const granted = this.store.transaction((): boolean => {
      // Recheck inside the grant: still parked and not reserved by a negotiated claim (3.2). Nothing awaits between the
      // choice above and here, so this holds in one daemon; it keeps the grant exclusive if that ever changes.
      const cur = this.store.getLaunch(launch!.launchId);
      if (cur?.status !== 'claimable' || activeBinding(cur, now) || this.launchHold(cur, undefined, true)) return false;
      // An expired reservation left on the row does not travel into a live exact launch; its rollback is recorded
      // here (task 3.4). It was never promoted (a promotion keeps it active), so the brief in place is the source's.
      lapsed = cur.pendingBinding;
      if (lapsed) {
        this.store.appendEvent(
          { kind: 'launch.bindingRolledBack', taskId: cur.taskId, launchId: cur.launchId, payload: { bindingId: lapsed.bindingId, workerId: lapsed.workerId, reason: 'exactClaim', staged: lapsed.artifacts !== undefined, promoted: false, restored: false, removed: 0, failures: lapsed.failures?.count ?? 0 } },
          now,
        );
      }
      this.setCodexBootstrapPolicy(cur.launchId, opts.codexBatch);
      if (ownerReceipt) this.store.setKv('dispatch.owner.' + cur.launchId, ownerReceipt);
      this.store.updateLaunch(launch!.launchId, { status: 'live', ...(cur.pendingBinding ? { pendingBinding: undefined } : {}), worker: { id: workerId, claimedAt: now, ...(opts.attachment ? { attachment: opts.attachment } : {}), ...(opts.native ? { native: { coordinator: attachment!.session!.id } } : {}) }, progressAt: now, lastSignal: 'claimed' });
      this.store.setEntry(launch!.taskId, { ...entry, lease: { ...lease, claimedAt: now, expiresAt: now + this.config.leaseTtlMs }, carry: undefined, updatedAt: now });
      this.store.appendEvent({ kind: 'launch.claimed', taskId: launch!.taskId, launchId: launch!.launchId, payload: { workerId, access } }, now);
      return true;
    });
    if (!granted) return { status: 409, body: { ok: false, code: 'reserved', reason: `launch ${launch.launchId} was taken before it could be claimed`, launchId: launch.launchId } };
    crashPoint('claim.afterRecord');
    // The lapsed reservation's staged files hold a translated brief and the token: nobody serves them, so they go.
    if (lapsed) await this.removeBindingScratch(launch).catch(() => undefined);
    // A baseline fingerprint so a release can tell whether the worker touched the tree. A remote launch has no tree on
    // this host: it records none, and only the worker's calls show progress. See specs/pull-runner "Claim".
    if (accessOf(launch) !== 'remote') {
      try {
        this.store.updateLaunch(launch.launchId, { fingerprint: await this.workspace.fingerprint(launch) });
      } catch {
        /* no worktree in logic tests */
      }
    }
    const claimed = this.store.getLaunch(launch.launchId) ?? launch;
    this.wake();
    return { status: 200, body: await this.claimResponse(claimed, false) };
  }

  /**
   * A negotiated claim (provider-profile-equivalence task 3.1). The request was validated; here it is checked against
   * the run (runner filter, pull mode with `pull-equivalent`, graph and policy revisions, allowed targets for every
   * inventory entry) before any launch is chosen, then an eligible parked launch is reserved in one store transaction:
   * the launch document gains its `pendingBinding`, and nothing else changes. The answer is 202 with the reservation's
   * receipt and no token: completing the binding (artifacts, then live and the lease) is tasks 3.3 and 3.4.
   *
   * Repeats come first (task 3.2): a worker whose launch carries a negotiated record (a live completed binding or its
   * own pending reservation) is answered from that record alone, never by resolving the matrix again, and only when it
   * presents the same credential, claim key and execution-profile digest. So a retry gets the same binding even after
   * the matrix, the policy or the mode changed, and a changed profile gets 409 `profileChanged`. A worker holding an
   * exact launch keeps 3.1's order: the run checks first, then `workerHoldsLaunch`.
   *
   * The reservation part is synchronous on purpose: the transaction below rechecks the mode, the revisions, the launch
   * and the worker, and nothing awaits between the choice and the write. Only the bound repeat awaits, to read the
   * brief for its answer, and it writes nothing.
   */
  private async negotiatedClaim(
    opts: { workerId: string; taskId?: Id; attachment?: string; nativeCoordinator?: string; offerId?: string; codexBatch?: boolean },
    req: NegotiationRequest,
    kinds: RunnerKind[] | undefined,
    access: 'local' | 'remote',
    credentialHash: string | undefined,
  ): Promise<ApiResponse> {
    const filter = checkRunnerFilter(req, kinds);
    if (filter) return filter;
    const workerId = opts.workerId;
    const now = this.now();
    // A worker holds at most one launch. A live negotiated one goes back only to its owner, unchanged.
    const held = this.heldBy(workerId);
    const heldRecord = held ? negotiatedRecord(held) : undefined;
    if (held && heldRecord) {
      const notOwned = ownershipRefusal(heldRecord, req, credentialHash, held, opts);
      if (notOwned) return notOwned;
      if (opts.taskId && opts.taskId !== held.taskId) return refusal(409, 'workerHoldsLaunch', `worker ${workerId} already holds launch ${held.launchId} for ${held.taskId}`, { launchId: held.launchId, taskId: held.taskId });
      const resolution = launchProfileResolution(held);
      const body = { ...(await this.claimResponse(held, true)), binding: publicBinding(heldRecord), ...(resolution ? { profileResolution: resolution } : {}) };
      // Task 3.4: the first 200 is the handover. It is recorded on the row (no event), so a lease that lapses after it
      // is an ordinary expiry, and one that lapses before it spends no attempt.
      if (held.binding && held.binding.deliveredAt === undefined) {
        this.store.transaction(() => {
          const cur = this.store.getLaunch(held.launchId);
          if (cur?.binding?.bindingId === held.binding!.bindingId && cur.binding.deliveredAt === undefined) this.store.updateLaunch(held.launchId, { binding: { ...cur.binding, deliveredAt: now } });
        });
        this.fault('binding.afterDeliver');
      }
      return { status: 200, body };
    }
    // Its own reservation: the same credential, key and profile get the same receipt; anything else changes nothing.
    const mine = held ? undefined : this.reservedBy(workerId, now);
    if (mine) {
      const b = activeBinding(mine, now)!;
      const notOwned = ownershipRefusal(b, req, credentialHash, mine, opts);
      if (notOwned) return notOwned;
      if (opts.taskId && opts.taskId !== mine.taskId) return refusal(409, 'workerHoldsLaunch', `worker ${workerId} has a pending binding for ${mine.taskId}`, { launchId: mine.launchId, taskId: mine.taskId });
      return { status: 202, body: this.pendingClaimResponse(mine, b, true) };
    }
    const eq = this.effective().profileEquivalence;
    const policy = eq.value;
    const graphRev = this.graphRev();
    const mode = this.effectiveMode();
    const bad = checkNegotiation(req, { kinds, mode, policy, policyDigest: eq.digest, graphRev });
    if (bad) return bad;
    if (held) return refusal(409, 'workerHoldsLaunch', `worker ${workerId} already holds launch ${held.launchId} for ${held.taskId}`, { launchId: held.launchId, taskId: held.taskId });
    const claimable = this.store.listLaunches({ status: 'claimable' });
    if (readDestination(this.store) ? this.dispatchHeld() : this.isPaused()) return { status: 404, body: { ok: false, code: 'nothingEligible', error: 'dispatch is held', paused: this.isPaused() } };
    if (readDestination(this.store) && !dispatchSlots(this)) return refusal(409, 'nothingEligible', 'No destination slots are free.');
    const facts = { policy, policyDigest: eq.digest, matrixDigest: eq.matrixDigest ?? '', graphRev };
    const owns = (l: Launch): boolean => this.ownsLaunch(l);
    let chosen: { launch: Launch; binding: PendingBinding } | undefined;
    const incompatible: Array<{ taskId: Id; launchId: string; reason: string; detail: string }> = [];
    const bind = (l: Launch): PendingBinding | { reason: string; detail: string } => {
      const e = this.eligibilityFor(l, req.executionProfile, facts, access);
      if (!e.ok) return { reason: e.reason, detail: e.detail };
      const binding = pendingBindingFor(e.result, {
        bindingId: `pb-${randomUUID()}`,
        workerId,
        ...(opts.attachment ? { attachment: opts.attachment } : {}),
        nativeCoordinator: opts.nativeCoordinator,
        access,
        request: req,
        ...(credentialHash ? { credentialHash } : {}),
        ...facts,
        now,
        ttlMs: this.config.leaseTtlMs,
        commitPolicyFor: (k) => this.commitPolicyFor(k),
      });
      return binding!;
    };
    if (opts.taskId) {
      const latest = [...this.store.listLaunches({ taskId: opts.taskId })].sort((a, b) => a.launchNo - b.launchNo).at(-1);
      if (!latest) return refusal(404, 'nothingEligible', `task ${opts.taskId} has no launch`, { paused: false });
      if (latest.status !== 'claimable' || !owns(latest)) return refusal(409, 'notClaimable', `launch of ${opts.taskId} is ${latest.status}`, { state: latest.status, launchId: latest.launchId });
      if (activeBinding(latest, now)) return refusal(409, 'reserved', `launch of ${opts.taskId} is reserved by another negotiated claim`, { launchId: latest.launchId });
      const b = bind(latest);
      if (!('state' in b)) return refusal(409, 'ineligible', `launch of ${opts.taskId} cannot bind to this worker: ${b.detail}`, { launchId: latest.launchId, reason: b.reason, detail: b.detail });
      chosen = { launch: latest, binding: b };
    } else {
      const order = this.negotiableOrder(claimable, now);
      for (const l of order) {
        const b = bind(l);
        if ('state' in b) {
          chosen = { launch: l, binding: b };
          break;
        }
        incompatible.push({ taskId: l.taskId, launchId: l.launchId, ...b });
      }
      if (!chosen) return refusal(404, 'nothingEligible', 'nothing is claimable for this execution profile', { paused: false, incompatible });
    }
    // The reservation: one transaction that rechecks everything the choice relied on (pull-runner delta "Atomic
    // negotiation reservation"): the mode and policy, the graph and policy revisions, the launch still parked, owned by
    // its task and unreserved, its eligibility with the same target, and this worker holding no launch or other
    // reservation. Exactly one of two racing claims passes it; the other writes nothing.
    const { launch, binding } = chosen;
    const wait = claimGated(this, launch, () => this.grantClaim(opts as unknown as ClaimRequest)); const early = wait && await wait; if (early) return early;
    const reserved = this.store.transaction((): { launch: Launch } | { refused: ApiResponse } => {
      const stale = this.reservationRecheck(launch.launchId, binding, req, kinds, workerId, facts);
      if (stale) return { refused: stale };
      const cur = this.store.getLaunch(launch.launchId)!;
      this.setCodexBootstrapPolicy(cur.launchId, opts.codexBatch);
      if (opts.offerId) this.store.setKv('dispatch.owner.' + cur.launchId, req.keyHash);
      this.store.updateLaunch(cur.launchId, { pendingBinding: binding });
      this.store.appendEvent({ kind: 'launch.bindingReserved', taskId: cur.taskId, launchId: cur.launchId, payload: { ...publicBinding(binding) } }, now);
      return { launch: { ...cur, pendingBinding: binding } };
    });
    if ('refused' in reserved) return reserved.refused;
    this.fault('binding.afterReserve');
    // The tick stages and completes the binding (settleNegotiatedBindings); until then every answer is this receipt.
    this.wake();
    return { status: 202, body: this.pendingClaimResponse(reserved.launch, binding, false) };
  }

  /**
   * The reservation transaction's recheck (task 3.2): a refusal when anything the choice relied on changed, read again
   * from the store inside the transaction. Undefined when the reservation may be written.
   */
  private reservationRecheck(
    launchId: string,
    binding: PendingBinding,
    req: NegotiationRequest,
    kinds: RunnerKind[] | undefined,
    workerId: string,
    facts: { policy: ReturnType<Orchestrator['effective']>['profileEquivalence']['value']; policyDigest: string; matrixDigest: string; graphRev: string },
  ): ApiResponse | undefined {
    const now = binding.reservedAt;
    const eq = this.effective().profileEquivalence;
    const bad = checkNegotiation(req, { kinds, mode: this.effectiveMode(), policy: eq.value, policyDigest: eq.digest, graphRev: this.graphRev() });
    if (bad) return bad;
    if (eq.digest !== facts.policyDigest) return refusal(409, 'stalePolicy', 'the policy changed while the claim was being decided; preview again', { field: 'policyDigest', policyDigest: eq.digest });
    if (this.graphRev() !== facts.graphRev) return refusal(409, 'staleGraph', 'the graph changed while the claim was being decided; preview again', { field: 'graphRev', graphRev: this.graphRev() });
    const cur = this.store.getLaunch(launchId);
    if (cur?.status !== 'claimable' || activeBinding(cur, now) || !this.ownsLaunch(cur)) return refusal(409, 'reserved', `launch ${launchId} was taken before it could be reserved`, { launchId });
    const held = this.heldBy(workerId);
    if (held) return refusal(409, 'workerHoldsLaunch', `worker ${workerId} already holds launch ${held.launchId} for ${held.taskId}`, { launchId: held.launchId, taskId: held.taskId });
    const other = this.reservedBy(workerId, now);
    if (other) return refusal(409, 'workerHoldsLaunch', `worker ${workerId} has a pending binding for ${other.taskId}`, { launchId: other.launchId, taskId: other.taskId });
    const again = this.eligibilityFor(cur, req.executionProfile, facts, binding.access);
    if (!again.ok || JSON.stringify(again.bound.target) !== JSON.stringify(binding.target)) {
      return refusal(409, 'ineligible', `launch ${launchId} no longer binds to this worker as chosen`, { launchId, ...(again.ok ? {} : { reason: again.reason, detail: again.detail }) });
    }
    return undefined;
  }

  /** The live launch a worker holds: its task still runs or waits on it (a submitted launch stays live until reconcile ends it). */
  private heldBy(workerId: string): Launch | undefined {
    return this.store.listLaunches({ status: 'live' }).find((l) => {
      if (l.worker?.id !== workerId) return false;
      const e = this.entry(l.taskId);
      return e.lease?.launchId === l.launchId && (e.status.kind === 'running' || e.status.kind === 'waiting');
    });
  }

  /** The parked launch this worker's pending, unexpired negotiated reservation holds. */
  private reservedBy(workerId: string, now: number): Launch | undefined {
    return this.store.listLaunches({ status: 'claimable' }).find((l) => activeBinding(l, now)?.workerId === workerId);
  }

  /** A parked launch its task still owns: the task runs on this very launch. */
  private ownsLaunch(l: Launch): boolean {
    const e = this.entry(l.taskId);
    return e.status.kind === 'running' && e.lease?.launchId === l.launchId;
  }

  /** The parked launches a negotiated claim considers, oldest first: owned by their task and not reserved at `now`. */
  private negotiableOrder(claimable: readonly Launch[], now: number): Launch[] {
    return [...claimable].filter((l) => !activeBinding(l, now) && this.ownsLaunch(l)).sort((a, b) => (a.claimableAt ?? a.createdAt) - (b.claimableAt ?? b.createdAt) || a.createdAt - b.createdAt);
  }

  /**
   * Whether one parked launch can bind to a negotiating worker: the resolver's answer under the policy in force and the
   * shared eligibility rule (`bindingOf`). The negotiated claim and the claims preview both decide through here, so a
   * preview names exactly the candidates and the reasons a claim at the same revisions would.
   */
  private eligibilityFor(
    launch: Launch,
    profile: ExecutionProfile,
    facts: { policy: ReturnType<Orchestrator['effective']>['profileEquivalence']['value']; policyDigest: string; matrixDigest: string },
    workerAccess?: 'local' | 'remote',
  ): { ok: true; result: ResolutionResult; bound: NonNullable<ReturnType<typeof bindingOf>> } | { ok: false; reason: string; detail: string; alternatives: unknown[]; exact?: true } {
    // Task 3.5: only a new, portable, never-claimed parked launch may finalize its profile; a legacy one is exact work.
    const fixed = retargetRefusal(launch);
    if (fixed) return { ok: false, ...fixed, alternatives: [], ...(fixed.reason === 'legacyLaunch' ? { exact: true as const } : {}) };
    const r = this.resolveForWorker(launch.launchId, launch.taskId, profile, facts);
    const bound = bindingOf(r, profile, (k) => this.commitPolicyFor(k));
    // Task 3.4: a target whose preparation failed too often for this launch is backed off for a while.
    const backedOff = bound ? backoffFor(launch, bound.target, this.now()) : undefined;
    // Task 3.6: the target must satisfy the launch's execution constraints (its access and, for a remote launch, the
    // push/seal contract) under its runner's authorized commit policy; nothing is weakened to make it fit.
    const constrained = bound ? executionConstraintRefusal({ launchAccess: accessOf(launch), ...(workerAccess ? { workerAccess } : {}), target: bound.target, ...this.opencodeCommandFact() }) : undefined;
    if (constrained) return { ok: false, ...constrained, alternatives: [] };
    // Task 3.7: a null final effort only ever comes from an exact omission rule on an unadjustable OpenCode target.
    const omissionProblem = bound ? omissionRecordProblems(bound)[0] : undefined;
    if (omissionProblem) return { ok: false, reason: 'invalidOmission', detail: omissionProblem, alternatives: [] };
    if (bound && backedOff) return { ok: false, reason: 'bindingBackoff', detail: `preparing this launch for ${bound.target.runner} ${bound.target.model} failed repeatedly (${backedOff.reason}); it is not bound to that target again before ${new Date(backedOff.until).toISOString()}`, alternatives: [] };
    // INVARIANT: the pool a negotiated launch draws from is its bound target's, so the hold is decided here for claim, preview and recheck alike.
    const cooling = bound ? this.limitHold(bound.target.runner as RunnerKind, bound.target.model) : undefined;
    if (bound && cooling) return { ok: false, reason: 'poolExhausted', detail: `pool ${cooling.name} resets at ${new Date(cooling.resetAt).toISOString()}`, alternatives: [] };
    if (bound) return { ok: true, result: r, bound };
    if (r.outcome === 'unavailable') return { ok: false, reason: r.reason, detail: r.detail, alternatives: r.alternatives };
    return { ok: false, reason: 'mode-not-pull', detail: `the ${r.outcome === 'exact' ? r.basis : r.outcome} selection is exact; this worker cannot bind it`, alternatives: [], ...(r.outcome === 'exact' ? { exact: true as const } : {}) };
  }

  /** The hold on a task's routes: held only when every route it could execute on is. */
  routeHold(taskId: Id, holds: ReadonlyMap<string, ExhaustedPool> = activeHolds(this.store, this.now())): ExhaustedPool | undefined {
    return this.heldOnEveryRoute(taskId, this.selectionFor(taskId), holds);
  }

  /**
   * INVARIANT: one route rule for admission, sweep, claims, status and worker standby. A worker's advertised
   * destination fixes the route; with equivalence on and no destination (a remote pool never advertises one, and no
   * single replica's inventory stands for the pool) every allowed target runner is also a route. The task is held
   * only when every route's pool is, and the hold named is the source's.
   */
  private heldOnEveryRoute(taskId: Id, source: { runner: string; model: string | undefined }, holds: ReadonlyMap<string, ExhaustedPool>): ExhaustedPool | undefined {
    const first = (r: { runner: string; model: string | undefined }) => this.limitHold(r.runner as RunnerKind, r.model, holds);
    if (!this.parksPortable()) return first(source);
    if (this.advertisedProfile()) return first(this.destinationTarget(taskId) ?? source);
    const held = first(source);
    if (!held || (this.payloadOf(this.requireNode(taskId)) as { profilePolicy?: unknown }).profilePolicy === 'exact') return held;
    const policy = this.effective().profileEquivalence.value;
    const routes = this.knownRoutes(taskId, source);
    const open = routes.some((rt) => rt.models.some((m) => (m === undefined ? runnerHold(this.config, rt.runner as RunnerKind, holds) : this.limitHold(rt.runner as RunnerKind, m, holds)) === undefined));
    return open ? undefined : held;
  }

  /** INVARIANT: a remote pool is served by replicas that advertise no destination, so a retained local advertisement never stands for it. */
  private advertisedProfile(): string | undefined {
    if (this.config.runner.access === 'remote' && readDestination(this.store)?.value === 'remote-pool') return undefined;
    return this.store.getKv('dispatch.profile') ?? undefined;
  }

  /**
   * INVARIANT: with no replica inventory, the routes a portable task could run on are the ones the resolver's own rules
   * leave open: allowed routes its access and commit policy admit, the one rule that matches its source most
   * specifically on each (an ambiguous match is no route), then the same target-model and effort steps a claim takes;
   * a replica's inventory decides between the preserved
   * model and the selected cell, so both stay open; an unselected cell never binds. A source the resolver cannot translate has no route but its own.
   */
  private knownRoutes(taskId: Id, source: { runner: string; model: string | undefined }): Array<{ runner: string; models: Array<string | undefined> }> {
    const policy = this.effective().profileEquivalence.value;
    const registry = buildAliasRegistry(policy.aliases);
    const cap = registry.ok ? captureSource(this.payloadOf(this.requireNode(taskId)), this.effective().kind.value, this.sourceDefaults(), registry.value) : undefined;
    const identity = cap?.identity;
    if (!registry.ok || !cap || cap.unresolved || cap.missing.length > 0 || !identity) return [{ runner: source.runner, models: [source.model] }];
    const out: Array<{ runner: string; models: Array<string | undefined> }> = [];
    for (const t of policy.allowedTargets) {
      const route = routeOf(t);
      if (executionConstraintRefusal({ launchAccess: this.config.runner.access, target: { runner: t.runner, commitPolicy: this.commitPolicyFor(t.runner as RunnerKind) }, ...this.opencodeCommandFact() })) continue;
      const ruled = matchRule(policy.rules, cap, identity, route, registry.value);
      if (!ruled.ok) continue;
      const matched = ruled.rule && { id: ruled.rule.id, target: ruled.rule.target };
      const allowedAuthors = new Set(policy.allowedTargets.filter((c) => routeKey(routeOf(c)) === routeKey(route)).map((c) => c.provider));
      const chosen = [targetModel(identity, route, policy.targets, matched ? { rule: matched } : {}), targetModel(identity, route, policy.targets, { ...(matched ? { rule: matched } : {}), inventoryModels: [] })];
      const models: Array<string | undefined> = [];
      for (const target of chosen) {
        if (!target.ok || !allowedAuthors.has(target.value.author) || models.includes(target.value.model)) continue;
        const control = declaredControl(policy, registry.value, route, target.value.model, target.value.cell);
        const effort = control && mapEffort(cap.effort, { runner: route.runner, author: target.value.author, model: target.value.model, effortControl: control }, {
          allowLossyEffort: policy.allowLossyEffort,
          ...(ruled.rule ? { rule: { id: ruled.rule.id, ...(ruled.rule.target.effort !== undefined ? { effort: ruled.rule.target.effort } : {}), effortAction: ruled.rule.target.effortAction } } : {}),
          omissionSupported: true,
        });
        if (effort?.ok === false || (!effort && !policy.allowLossyEffort && ruled.rule && (ruled.rule.target.effortAction === 'omit' || (ruled.rule.target.effort !== undefined && ruled.rule.target.effort !== cap.effort)))) continue;
        const omitted = effort ? effort.ok && effort.action === 'omit' : ruled.rule?.target.effortAction === 'omit';
        if (omitted && (executionConstraintRefusal({ launchAccess: this.config.runner.access, target: { runner: t.runner, commitPolicy: this.commitPolicyFor(t.runner as RunnerKind), effortAction: 'omit' }, ...this.opencodeCommandFact() }) || policy.endpointPolicies.find((e) => e.id === route.endpointPolicy)?.requiredControls.includes('reasoning'))) continue;
        models.push(target.value.model);
      }
      if (models.length === 0) continue;
      out.push({ runner: t.runner, models });
    }
    return out;
  }

  private destinationTarget(taskId: Id): { runner: string; model: string | undefined } | undefined {
    const raw = this.advertisedProfile();
    if (!raw || !this.parksPortable()) return undefined;
    const profile = (JSON.parse(raw) as { executionProfile?: ExecutionProfile }).executionProfile;
    if (!profile) return undefined;
    const eq = this.effective().profileEquivalence;
    return bindingOf(this.resolveForWorker(taskId, taskId, profile, { policy: eq.value, policyDigest: eq.digest, matrixDigest: eq.matrixDigest ?? '' }), profile, kind => this.commitPolicyFor(kind))?.target;
  }

  /** Test the advertised worker capability before a launch occupies a preparation slot. */
  destinationAccepts(taskId: Id): boolean {
    const raw = this.advertisedProfile();
    if (!raw) return true;
    const { runner, executionProfile: profile } = JSON.parse(raw) as { runner?: RunnerKind | RunnerKind[]; executionProfile?: ExecutionProfile };
    const selected = this.selectionFor(taskId);
    const kinds = runner === undefined ? undefined : Array.isArray(runner) ? runner : [runner];
    if (!profile) return !kinds || kinds.includes(selected.runner);
    const eq = this.effective().profileEquivalence;
    if (this.parksPortable()) {
      const result = this.resolveForWorker(taskId, taskId, profile, { policy: eq.value, policyDigest: eq.digest, matrixDigest: eq.matrixDigest ?? '' });
      const bound = bindingOf(result, profile, kind => this.commitPolicyFor(kind));
      if (bound) return !this.limitHold(bound.target.runner as RunnerKind, bound.target.model) && !executionConstraintRefusal({ launchAccess: this.config.runner.access, target: bound.target, ...this.opencodeCommandFact() });
      if (result.outcome !== 'exact') return false;
    }
    return (!kinds || kinds.includes(selected.runner)) && exactInventoryMatch(profile, selected);
  }

  /** The resolver's answer for one task (on the launch `bindingKey`) and a negotiating worker, under the policy in force. */
  private sourceDefaults(): Record<RunnerKind, SourceDefault> {
    const hold = this.confirmProfile();
    // A leaf is confirmed exactly as the profile hold confirms it in pull mode: set by the operator, or the hold is off.
    const leaf = (kind: RunnerKind, d: { model: string; effort: Effort }): SourceDefault => {
      const f = this.kindFacts(kind);
      return { model: d.model, effort: d.effort, modelConfirmed: !hold || f.modelSource !== 'default', effortConfirmed: !hold || f.effortSource !== 'default' };
    };
    return sourceDefaultsOf(this.effective().config, leaf);
  }

  private resolveForWorker(bindingKey: string, taskId: Id, profile: ExecutionProfile, facts: { policy: ReturnType<Orchestrator['effective']>['profileEquivalence']['value']; policyDigest: string; matrixDigest: string }): ResolutionResult {
    const eff = this.effective();
    return resolveProfile({
      mode: this.effectiveMode(),
      policy: facts.policy,
      policyDigest: facts.policyDigest,
      matrixDigest: facts.matrixDigest,
      task: this.payloadOf(this.requireNode(taskId)),
      runKind: eff.kind.value,
      defaults: this.sourceDefaults(),
      worker: profile,
      bindingKey,
    });
  }

  /** A pending negotiated claim's answer: the receipt and the reserved profile, never a token, brief, or environment. */
  private pendingClaimResponse(launch: Launch, b: PendingBinding, repeated: boolean): Record<string, unknown> {
    return {
      ok: true,
      pending: true,
      repeated,
      launchId: launch.launchId,
      taskId: launch.taskId,
      workerId: b.workerId,
      bindingId: b.bindingId,
      expiresAt: b.expiresAt,
      retryAfterMs: Math.min(1000, Math.max(1, b.expiresAt - this.now())),
      binding: publicBinding(b),
      // Task 5.1: the reservation's provenance, marked provisional: the final one is persisted only at binding.
      profileResolution: profileResolutionOf(b),
    };
  }

  /**
   * The claims preview (provider-profile-equivalence task 2.3): what this worker could claim now, and its own work
   * verdict. It passes claim's authorization in the same order (access, attachment, worker id, runner filter, then the
   * execution profile and checkNegotiation's runner-filter and allowed-target refusals) and decides every candidate with
   * the claim's own rule: the exact claim's runner filter for a legacy request (no executionProfile) or when the run
   * cannot negotiate, else `eligibilityFor`, the negotiated claim's resolver call. It is read-only: no event, no wake,
   * no launch, token, lease, attempt, reservation or secret, so a preview is never a reservation and the claim rechecks
   * everything. Counts are this worker's and overlap other workers'; they are not fleet capacity. `workByKind` keeps
   * its exact meaning. See the pull-runner delta "Worker-specific claim preview" and "Alternate worker discovery" and
   * docs/claims-preview.md.
   */
  previewClaims(opts: Consumer): ApiResponse {
    const destinationError = destinationConflict(this.store, opts);
    if (destinationError) return destinationError;
    const access = opts.access ?? 'local';
    if (!(RUNNER_ACCESSES as readonly string[]).includes(access)) return { status: 400, body: { error: `unknown access ${access}` } };
    const runAccess = this.config.runner.access;
    if (access !== runAccess) {
      return { status: 409, body: { ok: false, reason: `this run is ${runAccess}; a worker with access ${access} cannot claim its launches`, access, runAccess } };
    }
    if (opts.attachment && !this.store.listAttachments().some((a) => a.id === opts.attachment && !a.ended)) {
      return { status: 409, body: { error: 'attachment is missing or ended; register before claiming' } };
    }
    const workerId = opts.workerId === undefined ? undefined : String(opts.workerId).trim() || undefined;
    const kinds = opts.runner === undefined ? undefined : Array.isArray(opts.runner) ? opts.runner : [opts.runner];
    const badKind = kinds?.find((k) => !isRunnerKind(k));
    if (badKind !== undefined || kinds?.length === 0) return { status: 400, body: { error: `runner must be one of ${RUNNER_KINDS.join(', ')} or a list of them; got ${JSON.stringify(opts.runner)}` } };
    const eq = this.effective().profileEquivalence;
    const policy = eq.value;
    const graphRev = this.graphRev();
    const mode = this.effectiveMode();
    let profile: ExecutionProfile | undefined;
    let negotiation: { requested: boolean; available: boolean; code?: string; reason?: string };
    const now = this.now();
    const facts = this.workFacts();
    const heldLaunch = workerId ? facts.working.find((l) => l.worker?.id === workerId) : undefined;
    // Its own pending reservation: a repeated negotiated claim answers with it; an exact claim never does.
    const ownReservation = workerId ? facts.claimable.find((l) => activeBinding(l, now)?.workerId === workerId) : undefined;
    // PPE repair 7.2: the negotiated record this worker id already owns (a held negotiated launch, or its own pending
    // reservation). The claim answers its owner's repeat from that record before any run check (negotiatedClaim), so
    // the preview separates recovering it from new-claim eligibility: a policy turned off, a mode change or a narrowed
    // allowedTargets refuses new negotiated work, never the recovery. The preview carries no secret either way, and
    // the claim itself still checks the credential, claim key and profile digest.
    const heldRecord = heldLaunch ? negotiatedRecord(heldLaunch) : undefined;
    const ownRecord = heldRecord ?? (ownReservation ? activeBinding(ownReservation, now) : undefined);
    let recoveryOnly = false;
    if (opts.executionProfile === undefined) {
      negotiation = { requested: false, available: false };
    } else {
      const parsed = parseProfileField(opts.executionProfile);
      if (!parsed.ok) return parsed.refusal;
      profile = parsed.value;
      const bad = checkNegotiation({ executionProfile: profile, expected: {} }, { kinds: kinds as RunnerKind[] | undefined, mode, policy, policyDigest: eq.digest, graphRev });
      // Only the same execution profile recovers its record (a changed one is refused profileChanged by the claim). The
      // runner filter is checked before any record, as in the claim. A held exact launch goes back to its worker id by
      // the exact claim, which no profile policy governs, so it is recoverable too.
      const ownsSomething = (ownRecord !== undefined && ownRecord.executionProfileDigest === profile.digest) || (heldLaunch !== undefined && heldRecord === undefined);
      const recoverable = ownsSomething && bad?.body.code !== 'invalidNegotiation';
      if (bad && bad.body.code !== 'negotiationUnavailable' && !recoverable) return bad;
      recoveryOnly = bad !== undefined && bad.body.code !== 'negotiationUnavailable';
      negotiation = bad ? { requested: true, available: false, code: bad.body.code, reason: bad.body.error } : { requested: true, available: true };
    }
    const recovery =
      profile && ownRecord && ownRecord.executionProfileDigest === profile.digest
        ? { claim: 'negotiated' as const, state: heldRecord ? ('held' as const) : ('pending' as const), launchId: (heldLaunch ?? ownReservation)!.launchId, taskId: (heldLaunch ?? ownReservation)!.taskId, bindingId: ownRecord.bindingId }
        : undefined;
    // The kinds an exact claim from this worker takes: the filter, narrowed to the profile's runner when one is sent.
    const exactKinds: RunnerKind[] = (kinds as RunnerKind[] | undefined ?? [...RUNNER_KINDS]).filter((k) => !profile || k === profile.runner);
    const ownCounts = ownReservation !== undefined && (negotiation.available || recovery !== undefined);
    const eligible: Array<Record<string, unknown>> = [];
    const incompatible: Array<Record<string, unknown>> = [];
    const reserved: Array<{ taskId: Id; launchId: string; expiresAt: number }> = [];
    const heldRoutes = new Set<Id>();
    const heldExact = new Set<Id>();
    // The claim's order: oldest parked first, then oldest created (the exact claim's and negotiableOrder's comparator).
    const order = [...facts.claimable].sort((a, b) => (a.claimableAt ?? a.createdAt) - (b.claimableAt ?? b.createdAt) || a.createdAt - b.createdAt);
    const pool = access === 'remote' && readDestination(this.store)?.value === 'remote-pool';
    const addExactCandidate = (l: Launch): void => {
      if (pool && profile && !exactInventoryMatch(profile, { runner: runnerOf(l), model: l.model, effort: l.effort })) {
        incompatible.push({ taskId: l.taskId, launchId: l.launchId, reason: 'profile-mismatch', detail: 'The exact task profile is absent from this worker inventory.' });
        return;
      }
      const cooling = this.launchHold(l, undefined, true);
      if (cooling) {
        heldExact.add(l.taskId);
        incompatible.push({ taskId: l.taskId, launchId: l.launchId, reason: 'poolExhausted', detail: `pool ${cooling.name} resets at ${new Date(cooling.resetAt).toISOString()}` });
        return;
      }
      eligible.push({
        taskId: l.taskId,
        launchId: l.launchId,
        claim: 'exact',
        outcome: 'exact',
        effective: { runner: runnerOf(l), model: l.model, ...(l.effort !== undefined ? { effort: l.effort } : {}), commitPolicy: commitPolicyOf(l) },
      });
    };
    for (const l of order) {
      const b = activeBinding(l, now);
      if (b) {
        if (b.workerId !== workerId || (!negotiation.available && !recovery)) reserved.push({ taskId: l.taskId, launchId: l.launchId, expiresAt: b.expiresAt });
        continue;
      }
      // A recovery-only preview (the profile is refused for new work) names no new candidate.
      if (recoveryOnly || !this.ownsLaunch(l)) continue;
      if (negotiation.available) {
        const e = this.eligibilityFor(l, profile!, { policy, policyDigest: eq.digest, matrixDigest: eq.matrixDigest ?? '' }, access as 'local' | 'remote');
        // A gate-exact task (profilePolicy: exact) on a runner this worker takes: the negotiated claim declines it, but an
        // exact claim naming the task takes it, so it stays this worker's work instead of reading as idle.
        if (!e.ok && e.exact && exactKinds.includes(runnerOf(l))) {
          addExactCandidate(l);
          continue;
        }
        if (!e.ok) {
          if (e.reason === 'poolExhausted') heldRoutes.add(l.taskId);
          incompatible.push({ taskId: l.taskId, launchId: l.launchId, reason: e.reason, detail: e.detail, ...(e.alternatives.length ? { alternatives: e.alternatives } : {}) });
          continue;
        }
        const { target, ...rest } = e.bound;
        eligible.push({ taskId: l.taskId, launchId: l.launchId, claim: 'negotiated', ...rest, effective: target });
      } else if (exactKinds.includes(runnerOf(l))) {
        addExactCandidate(l);
      } else {
        incompatible.push({ taskId: l.taskId, launchId: l.launchId, reason: 'runner-filter', detail: `the launch is prepared for ${runnerOf(l)}; this worker takes ${exactKinds.join(', ') || 'no runner'} exactly` });
      }
    }
    // This worker's counts. Preparing: launches not yet parked that it could take (negotiated: the tasks the resolver
    // binds to it; exact: its kinds), plus parked launches another worker's reservation holds, which return on expiry.
    // Working: live launches of its kinds, and its held launch whatever its kind. Its own reservation and a held launch
    // count as claimable, since the claim it is told to send answers with them: a held launch is handed back only by an
    // exact claim (a negotiated one is refused with workerHoldsLaunch), so a holder is told claimWith exact.
    const pendingTasks = [...new Set([...facts.preparing.map((l) => l.taskId), ...facts.ownership, ...facts.heldTasks, ...facts.heldParked, ...heldRoutes, ...facts.prepareRetry.map((r) => r.taskId)])];
    const heldExactExtra = [...heldExact].filter((id) => !pendingTasks.includes(id)).length;
    const preparingCount = recoveryOnly
      ? 0
      : negotiation.available
      ? pendingTasks.filter((id) => {
          const resolved = this.resolveForWorker(id, id, profile!, { policy, policyDigest: eq.digest, matrixDigest: eq.matrixDigest ?? '' });
          const bound = bindingOf(resolved, profile!, (k) => this.commitPolicyFor(k));
          // Task 3.6: a target the run's access rules out is not work coming for this worker. No launch exists yet,
          // so the run's access stands for the launch's.
          if (!bound) {
            if (heldExact.has(id)) return true;
            if (resolved.outcome !== 'exact') return false;
            const source = this.selectionFor(id);
            return exactKinds.includes(source.runner as RunnerKind) && this.routeHold(id) !== undefined && (!pool || exactInventoryMatch(profile!, { runner: source.runner as RunnerKind, model: source.model, effort: source.effort }));
          }
          return !executionConstraintRefusal({ launchAccess: runAccess, target: bound.target, ...this.opencodeCommandFact() });
        }).length
      : exactKinds.reduce((n, k) => n + facts.preparingByKind[k], 0);
    const workingKinds = negotiation.available ? [profile!.runner] : exactKinds;
    const counts: WorkCounts = {
      claimable: eligible.length + (ownCounts ? 1 : 0) + (heldLaunch ? 1 : 0),
      preparing: preparingCount + heldExactExtra + reserved.length,
      working: facts.working.filter((l) => l === heldLaunch || workingKinds.includes(runnerOf(l))).length,
    };
    return {
      status: 200,
      body: {
        ok: true,
        preview: true,
        ...(pool ? { destination: 'remote-pool' } : {}),
        reservation: false,
        mode,
        graphRev,
        policyMode: policy.mode,
        policyDigest: eq.digest,
        ...(eq.matrixDigest ? { matrixDigest: eq.matrixDigest } : {}),
        worker: { ...(workerId ? { workerId } : {}), access, runner: kinds ?? null, ...(profile ? { executionProfileDigest: profile.digest, profileRunner: profile.runner } : {}) },
        negotiation,
        claimWith: negotiation.available && !heldLaunch ? 'negotiated' : 'exact',
        // The runner filter to send with an exact claim, so it cannot take a kind this worker does not run.
        exactRunner: exactKinds,
        verdict: workVerdict(facts.run, counts),
        counts,
        eligible,
        incompatible,
        reserved,
        ...(heldLaunch ? { held: { launchId: heldLaunch.launchId, taskId: heldLaunch.taskId } } : {}),
        ...(ownReservation ? { pendingBinding: publicBinding(activeBinding(ownReservation, now)!) } : {}),
        // PPE repair 7.2: the worker's own negotiated record, which only the negotiated claim with the original claim
        // key, credential and this execution profile recovers, whatever the policy, mode or allowed targets are now.
        ...(recovery ? { recovery } : {}),
        paused: facts.run.paused,
        note: 'counts are for this worker only and may overlap other workers; do not sum them as fleet capacity',
      },
    };
  }

  private async claimResponse(launch: Launch, repeated: boolean): Promise<Record<string, unknown>> {
    return accessOf(launch) === 'remote' ? this.remoteClaimResponse(launch, repeated) : this.localShapedResponse(launch, repeated);
  }

  /** The claim response of a local launch, read from its worktree. */
  private async localShapedResponse(launch: Launch, repeated: boolean): Promise<Record<string, unknown>> {
    const dir = path.join(launch.worktree, '.orchestrator');
    let brief: unknown;
    try {
      // A remote launch has no worktree: never read a path relative to the daemon's directory.
      brief = launch.worktree ? JSON.parse(await readFile(path.join(dir, 'brief.json'), 'utf8')) : undefined;
    } catch {
      brief = undefined;
    }
    const entry = this.entry(launch.taskId);
    const lease = this.leaseFacts(launch);
    let pending: Record<string, unknown> | undefined;
    if (entry.status.kind === 'waiting') pending = { seq: entry.status.seq, question: entry.status.question, ...(entry.status.answer !== undefined ? { answer: entry.status.answer } : {}) };
    else if (launch.pendingAnswer) pending = { seq: launch.pendingAnswer.seq, answer: launch.pendingAnswer.answer };
    return {
      ok: true,
      repeated,
      launchId: launch.launchId,
      taskId: launch.taskId,
      token: launch.token,
      worktree: launch.worktree,
      briefPath: path.join(dir, 'brief.md'),
      brief,
      baseSha: launch.baseSha,
      branch: launch.branch,
      apiUrl: this.apiBaseUrl,
      workerId: launch.worker?.id,
      ...(launch.worker?.native ? { native: launch.worker.native } : {}),
      runner: runnerOf(launch),
      commitPolicy: commitPolicyOf(launch),
      model: launch.model,
      effort: launch.effort,
      // The lease: a worker must not go longer than renewEveryMs between calls. See specs/pull-runner "Lease facts in the claim".
      ...(lease ? { leaseTtlMs: lease.ttlMs, leaseExpiresAt: lease.expiresAt, lease } : {}),
      // The daemon's stuck-fail threshold in force (an override applied), which a work loop takes as its silence limit (0: off). See specs/pull-runner "Silence limit in the claim" and "Claim states the limit in force".
      health: { stuckFailAfterMs: this.effective().config.health.stuckFailAfterMs },
      ...this.runnerBlocks(launch),
      ...(pending ? { pending } : {}),
    };
  }

  /**
   * The runner-specific blocks of a claim response, from the launch row alone: a negotiated launch's row carries its
   * bound target (task 3.3), so the blocks are always the target runner's and never the source's.
   */
  private runnerBlocks(launch: Launch): Record<string, unknown> {
    const cfg = this.effective().config;
    const kind = runnerOf(launch);
    const maxWaitMs = this.config.maxWaitMs;
    const retryWindowMs = this.config.retryWindowMs;
    const env = this.agentEnv(launch);
    const checkCommand = checkCommandForTask(cfg, launch.taskId);
    const derivedAllowedTools = () => this.openCodeAllowedTools();
    // Neutral `harness` block plus legacy `codex`, `opencode`, and `claudeCode` keys for pull workers.
    // Negotiated launches carry the bound target route and worker credentialRef (no secret).
    // See specs/pull-runner "Claim" and specs/worker-runners "Runner descriptor registry and harness adapter".
    return claimRunnerBlocks({
      launch,
      kind,
      runnerConfig: cfg.runner,
      maxWaitMs,
      retryWindowMs,
      env,
      derivedAllowedTools,
      checkCommand,
    });
  }

  // ---- negotiated binding artifacts (provider-profile-equivalence task 3.3) ----

  /**
   * The target artifact set of a pending binding, composed for the launch as the binding executes it (`boundView`):
   * the brief JSON and Markdown with the binding section, the runner settings the claim response will carry, and their
   * digest. Composed from the run's current, authorized configuration for the target runner: a worker's profile
   * selects among allowed targets but never supplies a sandbox, permission, environment or credential.
   */
  private composeBindingArtifacts(launch: Launch, b: PendingBinding): { briefJson: Record<string, unknown>; briefMarkdown: string; settings: unknown; digest: string } {
    const view = boundView(launch, b.target);
    const binding = briefBindingOf(b);
    let briefJson: Record<string, unknown>;
    let briefMarkdown: string;
    if (accessOf(launch) === 'remote') {
      const r = remoteBrief(this, view, { binding });
      briefJson = r.briefJson;
      briefMarkdown = r.briefMarkdown;
    } else {
      const dir = path.join(launch.worktree, '.orchestrator');
      const r = composeBrief(this.briefInput(view), { fallbackPath: path.join(dir, 'report.json'), binding });
      briefJson = r.json as unknown as Record<string, unknown>;
      briefMarkdown = r.markdown;
    }
    // The settings digest covers what a worker composes its command from; the env is left out (it holds the token).
    const settings = { fields: boundFields(b.target), blocks: this.settingsOf(view) };
    return { briefJson, briefMarkdown, settings, digest: artifactDigest({ briefJson, briefMarkdown, settings }) };
  }

  /** The runner settings (no environment) a claim response of this launch carries. */
  private settingsOf(launch: Launch): unknown {
    const cfg = this.effective().config;
    const kind = runnerOf(launch);
    const derivedAllowedTools = () => this.openCodeAllowedTools();
    // Runner settings included in the negotiated binding artifact digest (environment omitted).
    // Preserves legacy codex/opencode/claude-code shapes and derives new kinds from their descriptor.
    // See specs/pull-runner "Claim" and specs/worker-runners "Runner descriptor registry and harness adapter".
    return claimSettingsOf(
      launch,
      kind,
      cfg.runner,
      derivedAllowedTools,
    );
  }

  /**
   * Task 3.4: the test seam at each binding boundary (`BINDING_FAULT_POINTS`). A hook that returns true stops the
   * binding there as a crash would: `BindingCrash` is thrown and never caught by the binding code, so nothing after the
   * point runs. Without a hook, `ORCH_CRASH_AT` naming the point exits the daemon with code 137, like `src/crash.ts`.
   */
  bindingFault: ((point: BindingFaultPoint) => boolean | void) | undefined;
  /** Launches whose binding this process is completing right now: the rollback and reset passes leave them alone. */
  private readonly bindingsInFlight = new Set<string>();

  private fault(point: BindingFaultPoint): void {
    if (this.bindingFault) {
      if (this.bindingFault(point) === true) throw new BindingCrash(point);
      return;
    }
    if (process.env['ORCH_CRASH_AT'] === point) {
      try {
        process.stderr.write(`[crashPoint] exiting at ${point}\n`);
      } catch {
        /* ignore */
      }
      process.exit(137);
    }
  }

  /**
   * Stage a pending binding's target artifacts (task 3.3), step one of completing it. Local: the rebuilt brief is
   * written next to the source brief under staged names (each file through a temporary name and a rename), so the
   * source brief stays in place while the reservation can still lapse into an exact claim. Then, in one transaction
   * that rechecks the reservation, the artifact record (digests and file names only) is written onto the pending
   * binding. Idempotent: the same reservation stages the same revision again, and leftovers of an earlier staging that
   * a crash cut short are removed first (task 3.4). Nothing is handed to anyone here. `counted` marks a failure that
   * spends one of the reservation's `prepareFailureLimit` preparation tries.
   */
  async stageBindingArtifacts(launchId: string): Promise<{ ok: true; artifacts: BindingArtifacts } | { ok: false; reason: string; counted?: true; code?: BindingFailureCode }> {
    const launch = this.store.getLaunch(launchId);
    const now = this.now();
    const b = launch ? unexpiredBinding(launch, now) : undefined;
    if (!launch || launch.status !== 'claimable' || !b) return { ok: false, reason: 'no active reservation' };
    if (b.promotion) return { ok: false, reason: 'a promotion is in progress' };
    const local = accessOf(launch) !== 'remote';
    if (local && (!launch.worktree || !existsSync(launch.worktree))) return { ok: false, reason: `the worktree ${launch.worktree} is missing`, counted: true, code: 'worktreeMissing' };
    const set = this.composeBindingArtifacts(launch, b);
    const revision = b.bindingId;
    const staged: string[] = [];
    if (local) {
      const dir = path.join(launch.worktree, '.orchestrator');
      await this.removeBindingScratch(launch);
      await writeAtomic(path.join(dir, stagedName('brief.json', revision)), JSON.stringify(set.briefJson, null, 2));
      await writeAtomic(path.join(dir, stagedName('brief.md', revision)), set.briefMarkdown);
      staged.push(stagedName('brief.json', revision), stagedName('brief.md', revision));
    }
    this.fault('binding.afterStageWrite');
    const artifacts: BindingArtifacts = { revision, digest: set.digest, stagedAt: now, access: local ? 'local' : 'remote', ...(local ? { staged } : {}) };
    const recorded = this.store.transaction((): boolean => {
      const cur = this.store.getLaunch(launchId);
      const cb = cur ? unexpiredBinding(cur, this.now()) : undefined;
      if (cur?.status !== 'claimable' || cb?.bindingId !== b.bindingId || cb.promotion) return false;
      this.store.updateLaunch(launchId, { pendingBinding: { ...cb, artifacts } });
      this.store.appendEvent({ kind: 'launch.bindingStaged', taskId: cur.taskId, launchId, payload: { bindingId: b.bindingId, revision, digest: set.digest, access: artifacts.access } }, this.now());
      return true;
    });
    if (!recorded) {
      // The reservation lapsed or changed meanwhile: what was just staged belongs to nobody.
      if (local) await this.removeBindingScratch(launch);
      return { ok: false, reason: 'the reservation changed while its artifacts were staged' };
    }
    this.fault('binding.afterStageRecord');
    return { ok: true, artifacts };
  }

  /**
   * Complete a staged binding. Every step before the bind transaction can be undone, and each destructive one follows a
   * durable record (task 3.4):
   * 1. Read the staged artifacts and check their digest against the durable record; recompose a remote brief. A
   *    mismatch or an unreadable staged file resets the artifacts (counted) so the next pass stages them afresh.
   * 2. Gate: `staleArtifactProblems` over exactly what will be handed over (brief, Markdown, claim-response runner
   *    fields and blocks, agent environment, the files left once other kinds' runner files are gone). Any problem
   *    refuses completion (counted); nothing on disk has changed and the launch stays pending.
   * 3. Intent: one transaction records `promotion` on the reservation. From here the launch is reserved whatever its
   *    expiry, until the bind transaction or a rollback with the source brief restored.
   * 4. Remove every runner file of another kind and rename the staged brief over the source brief.
   * 5. Bind: one transaction that rechecks the reservation (unexpired, same binding, same promotion), the mode, task
   *    ownership and the worker writes the bound row: the target's runner, model, effort and commit policy, `binding`
   *    (frozen, with its artifact record), live with the worker, and the task's lease. A refused transaction, or an
   *    error in step 4, restores the source brief and only then clears the intent.
   * Only after step 5 is a token served: the owner's repeated claim answers from the bound row.
   */
  async completeNegotiatedBinding(launchId: string): Promise<{ ok: true; launch: Launch } | { ok: false; reason: string; problems?: string[]; counted?: true }> {
    const launch = this.store.getLaunch(launchId);
    const b = launch ? unexpiredBinding(launch, this.now()) : undefined;
    if (!launch || launch.status !== 'claimable' || !b) return { ok: false, reason: 'no active reservation' };
    if (b.promotion) return { ok: false, reason: 'a promotion is in progress' };
    if (!b.artifacts || b.artifacts.revision !== b.bindingId) return { ok: false, reason: 'the artifacts are not staged' };
    if (this.effectiveMode() !== 'pull') return { ok: false, reason: `the run is in ${this.effectiveMode()} mode` };
    if (this.bindingsInFlight.has(launchId)) return { ok: false, reason: 'the binding is being completed' };
    this.bindingsInFlight.add(launchId);
    try {
      return await this.completeStaged(launch, b);
    } finally {
      this.bindingsInFlight.delete(launchId);
    }
  }

  private async completeStaged(launch: Launch, b: PendingBinding): Promise<{ ok: true; launch: Launch } | { ok: false; reason: string; problems?: string[]; counted?: true }> {
    const launchId = launch.launchId;
    const artifacts = b.artifacts!;
    const local = accessOf(launch) !== 'remote';
    const view = boundView(launch, b.target);
    const dir = path.join(launch.worktree, '.orchestrator');
    let briefJson: Record<string, unknown>;
    let briefMarkdown: string;
    if (local) {
      try {
        briefJson = JSON.parse(await readFile(path.join(dir, stagedName('brief.json', b.bindingId)), 'utf8')) as Record<string, unknown>;
        briefMarkdown = await readFile(path.join(dir, stagedName('brief.md', b.bindingId)), 'utf8');
      } catch (err) {
        const reason = `the staged brief cannot be read: ${String(err)}`;
        await this.resetBindingArtifacts(launchId, b.bindingId, reason, { code: 'stagedUnreadable' });
        return { ok: false, reason, counted: true };
      }
      if (artifactDigest({ briefJson, briefMarkdown, settings: { fields: boundFields(b.target), blocks: this.settingsOf(view) } }) !== artifacts.digest) {
        const reason = 'the staged artifacts do not match their recorded digest; they are staged again';
        await this.resetBindingArtifacts(launchId, b.bindingId, reason, { code: 'digestMismatch' });
        return { ok: false, reason, counted: true };
      }
    } else {
      const set = this.composeBindingArtifacts(launch, b);
      if (set.digest !== artifacts.digest) {
        const reason = 'the target artifacts changed since they were staged; they are staged again';
        await this.resetBindingArtifacts(launchId, b.bindingId, reason, { code: 'digestMismatch' });
        return { ok: false, reason, counted: true };
      }
      briefJson = set.briefJson;
      briefMarkdown = set.briefMarkdown;
    }
    // The gate runs before anything on disk changes, over the files as they will be once other kinds' are removed.
    const stale: string[] = [];
    let files: string[] | undefined;
    if (local) {
      for (const [kind, names] of Object.entries(RUNNER_ARTIFACT_FILES)) {
        if (kind === b.target.runner) continue;
        for (const name of names) if (existsSync(path.join(dir, name))) stale.push(name);
      }
      files = (await readdir(dir)).filter((n) => !isBindingScratch(n) && !stale.includes(n));
    }
    // The bound row as it will be: what the claim response and the environment are computed from.
    const boundRow: Launch = { ...view, binding: completeBinding(b, this.now()), pendingBinding: undefined, status: 'live', worker: { id: b.workerId, claimedAt: this.now() } };
    const response = { ...boundFields(b.target), ...this.runnerBlocks(boundRow), runner: runnerOf(boundRow), commitPolicy: commitPolicyOf(boundRow), model: boundRow.model, effort: boundRow.effort };
    const problems = staleArtifactProblems({ briefJson, briefMarkdown, response, env: this.agentEnv(boundRow), ...(files ? { files } : {}) }, b);
    if (problems.length) {
      this.log.error('a negotiated binding was not completed: its rebuilt artifacts are inconsistent', { launchId, bindingId: b.bindingId, problems });
      this.recordBindingFailure(launchId, b.bindingId, 'gateRefused', `the rebuilt artifacts are inconsistent: ${problems[0]}`);
      return { ok: false, reason: 'the rebuilt artifacts are inconsistent', problems };
    }
    // The intent, durable before the worktree is touched.
    const intended = this.store.transaction((): boolean => {
      const cur = this.store.getLaunch(launchId);
      const cb = cur ? unexpiredBinding(cur, this.now()) : undefined;
      if (cur?.status !== 'claimable' || cb?.bindingId !== b.bindingId || cb.promotion || cb.artifacts?.digest !== artifacts.digest) return false;
      this.store.updateLaunch(launchId, { pendingBinding: { ...cb, promotion: { revision: b.bindingId, at: this.now() } } });
      return true;
    });
    if (!intended) return { ok: false, reason: 'the reservation changed before it could be completed' };
    this.fault('binding.afterIntent');
    try {
      if (local) {
        for (const name of stale) await rm(path.join(dir, name), { force: true });
        this.fault('binding.afterRemove');
        await rename(path.join(dir, stagedName('brief.json', b.bindingId)), path.join(dir, 'brief.json'));
        this.fault('binding.afterPromoteJson');
        await rename(path.join(dir, stagedName('brief.md', b.bindingId)), path.join(dir, 'brief.md'));
      }
    } catch (err) {
      if (err instanceof BindingCrash) throw err;
      const reason = `the staged brief could not be promoted: ${String(err)}`;
      await this.resetBindingArtifacts(launchId, b.bindingId, reason, { code: 'promotionFailed' });
      return { ok: false, reason, counted: true };
    }
    this.fault('binding.afterPromote');
    const now = this.now();
    const done = this.store.transaction((): Launch | undefined => {
      const cur = this.store.getLaunch(launchId);
      const cb = cur ? unexpiredBinding(cur, now) : undefined;
      if (cur?.status !== 'claimable' || cb?.bindingId !== b.bindingId || cb.promotion?.revision !== b.bindingId || !this.ownsLaunch(cur) || this.effectiveMode() !== 'pull') return undefined;
      // Task 3.5: never retarget a launch that was ever claimed, spawned or bound, or one not parked as portable.
      if (retargetRefusal(cur)) return undefined;
      // Task 3.6: the target still satisfies the launch's access and the commit policy its runner is authorized for.
      if (this.constraintProblem(cur, cb)) return undefined;
      if (this.heldBy(b.workerId) || this.limitHold(b.target.runner as RunnerKind, b.target.model)) return undefined;
      const entry = this.entry(cur.taskId);
      const bound = completeBinding({ ...cb, artifacts: { ...artifacts, ...(stale.length ? { removed: stale } : {}) } }, now);
      // Task 5.1: the final provenance, projected once from the frozen record and written with it.
      const profileResolution = profileResolutionOf(bound);
      const f = boundFields(b.target);
      this.store.updateLaunch(launchId, {
        status: 'live',
        runner: f.runner,
        model: f.model,
        effort: f.effort,
        commitPolicy: f.commitPolicy,
        pendingBinding: undefined,
        binding: bound,
        profileResolution,
        ...(local ? {} : { briefJson, briefMarkdown }),
        worker: {
          id: b.workerId, claimedAt: now,
          ...(b.attachment ? { attachment: b.attachment } : {}),
          ...(b.nativeCoordinator ? { native: { coordinator: b.nativeCoordinator } } : {}),
        },
        progressAt: now,
        lastSignal: 'claimed',
      });
      this.store.setEntry(cur.taskId, { ...entry, lease: { ...entry.lease!, claimedAt: now, expiresAt: now + this.config.leaseTtlMs }, carry: undefined, updatedAt: now });
      this.store.appendEvent({ kind: 'launch.profileBound', taskId: cur.taskId, launchId, payload: { ...publicBinding(bound), stage: 'final', profileResolution, provisional: { runner: runnerOf(cur), model: cur.model, ...(cur.effort !== undefined ? { effort: cur.effort } : {}), commitPolicy: commitPolicyOf(cur) } } }, now);
      this.store.appendEvent({ kind: 'launch.claimed', taskId: cur.taskId, launchId, payload: { workerId: b.workerId, access: accessOf(cur), bindingId: b.bindingId } }, now);
      return this.store.getLaunch(launchId);
    });
    if (!done) {
      // The reservation lapsed or changed: put the source brief back, then clear the intent. Not counted; a lapsed
      // reservation is rolled back by the next pass.
      await this.resetBindingArtifacts(launchId, b.bindingId, 'the reservation changed before it could be completed', {});
      return { ok: false, reason: 'the reservation changed before it could be completed' };
    }
    this.fault('binding.afterBind');
    if (local) {
      try {
        this.store.updateLaunch(launchId, { fingerprint: await this.workspace.fingerprint(done) });
      } catch {
        /* no worktree in logic tests */
      }
    }
    this.wake();
    return { ok: true, launch: this.store.getLaunch(launchId) ?? done };
  }

  /** Remove a parked launch's staged briefs and atomic-write temporaries from `.orchestrator/` (none for a remote launch). */
  private async removeBindingScratch(launch: Launch): Promise<string[]> {
    if (accessOf(launch) === 'remote' || !launch.worktree) return [];
    const dir = path.join(launch.worktree, '.orchestrator');
    let names: string[];
    try {
      names = (await readdir(dir)).filter(isBindingScratch);
    } catch {
      return [];
    }
    for (const n of names) await rm(path.join(dir, n), { force: true });
    return names;
  }

  /** Whether the brief on disk of a parked launch is a translated one (it names a binding), so it must be restored. */
  private async briefNamesBinding(launch: Launch): Promise<boolean> {
    if (accessOf(launch) === 'remote' || !launch.worktree) return false;
    try {
      const json = JSON.parse(await readFile(path.join(launch.worktree, '.orchestrator', 'brief.json'), 'utf8')) as Record<string, unknown>;
      return json['binding'] !== undefined;
    } catch {
      return false;
    }
  }

  /** Put the source brief back on a parked, still-exact launch when a promotion was recorded or its brief names a binding. */
  private async restoreIfPromoted(launch: Launch, b: PendingBinding): Promise<boolean> {
    if (accessOf(launch) === 'remote' || !launch.worktree || !existsSync(launch.worktree)) return false;
    if (!b.promotion && !(await this.briefNamesBinding(launch))) return false;
    await this.restoreSourceBrief(launch.launchId);
    return true;
  }

  /**
   * Back a reservation to its reserved state (task 3.4): the source brief restored if it was promoted, staged files and
   * temporaries removed, then, in one transaction, its artifact record and promotion intent cleared, a counted failure
   * recorded when `counted`, and `launch.bindingReset` appended. The reservation itself stays, so its worker keeps its
   * receipt and the next pass stages again. Used for a digest mismatch, a failed or interrupted promotion, a refused bind
   * transaction and, at startup, every surviving reservation.
   */
  async resetBindingArtifacts(launchId: string, bindingId: string, reason: string, opts: { code?: BindingFailureCode }): Promise<void> {
    const launch = this.store.getLaunch(launchId);
    const b = launch?.pendingBinding;
    if (!launch || launch.status !== 'claimable' || launch.binding || b?.bindingId !== bindingId) return;
    const restored = await this.restoreIfPromoted(launch, b);
    const removed = await this.removeBindingScratch(launch);
    this.store.transaction(() => {
      const cur = this.store.getLaunch(launchId);
      const cb = cur?.pendingBinding;
      if (cur?.status !== 'claimable' || cb?.bindingId !== bindingId) return;
      const { artifacts: _artifacts, promotion: _promotion, ...rest } = cb;
      const failures = opts.code ? { count: (cb.failures?.count ?? 0) + 1, last: opts.code, at: this.now() } : cb.failures;
      this.store.updateLaunch(launchId, { pendingBinding: { ...rest, ...(failures ? { failures } : {}) } });
      this.store.appendEvent(
        { kind: 'launch.bindingReset', taskId: cur.taskId, launchId, payload: { bindingId, reason, counted: opts.code !== undefined, ...(opts.code ? { code: opts.code } : {}), promoted: cb.promotion !== undefined, restored, removed: removed.length, failures: failures?.count ?? 0 } },
        this.now(),
      );
    });
  }

  /** Count one failed preparation try of a reservation (task 3.4), leaving its staged artifacts as they are. */
  private recordBindingFailure(launchId: string, bindingId: string, code: BindingFailureCode, reason: string): void {
    this.store.transaction(() => {
      const cur = this.store.getLaunch(launchId);
      const cb = cur?.pendingBinding;
      if (cur?.status !== 'claimable' || cb?.bindingId !== bindingId) return;
      const failures = { count: (cb.failures?.count ?? 0) + 1, last: code, at: this.now() };
      this.store.updateLaunch(launchId, { pendingBinding: { ...cb, failures } });
      this.store.appendEvent({ kind: 'launch.bindingFailed', taskId: cur.taskId, launchId, payload: { bindingId, code, reason, failures: failures.count, limit: this.config.prepareFailureLimit } }, this.now());
    });
  }

  /**
   * Roll a reservation back (task 3.4): the source brief restored if it was promoted, staged files removed, then, in one
   * transaction, `pendingBinding` cleared and `launch.bindingRolledBack` appended. The launch stays parked and
   * claimable with the same launch id, token, attempt and task lease: no model ran, so no attempt is spent and no work
   * is destroyed. After repeated failures the target is backed off on the launch for one reservation lifetime. False
   * when there was nothing to roll back (already bound, claimed, or another reservation).
   */
  async rollbackBinding(launchId: string, bindingId: string, reason: BindingRollbackReason): Promise<boolean> {
    const launch = this.store.getLaunch(launchId);
    const b = launch?.pendingBinding;
    if (!launch || launch.status !== 'claimable' || launch.binding || b?.bindingId !== bindingId) return false;
    const restored = await this.restoreIfPromoted(launch, b);
    const removed = await this.removeBindingScratch(launch);
    return this.store.transaction((): boolean => {
      const cur = this.store.getLaunch(launchId);
      const cb = cur?.pendingBinding;
      if (cur?.status !== 'claimable' || cb?.bindingId !== bindingId) return false;
      const now = this.now();
      const key = targetKeyOf(cb.target);
      if (this.store.getKv('dispatch.capacity') !== undefined) this.store.setKv('dispatch.retry.' + launchId, bindingId);
      const backoff = reason === 'preparationFailed' ? { bindingBackoff: [...(cur.bindingBackoff ?? []).filter((x) => x.until > now && x.target !== key), { target: key, reason: cb.failures?.last ?? reason, at: now, until: now + this.config.leaseTtlMs }] } : {};
      this.store.updateLaunch(launchId, { pendingBinding: undefined, ...backoff });
      this.store.appendEvent(
        {
          kind: 'launch.bindingRolledBack',
          taskId: cur.taskId,
          launchId,
          payload: { bindingId, workerId: cb.workerId, reason, staged: cb.artifacts !== undefined, promoted: cb.promotion !== undefined, restored, removed: removed.length, failures: cb.failures?.count ?? 0, ...(cb.failures ? { lastFailure: cb.failures.last } : {}) },
        },
        now,
      );
      return true;
    });
  }

  /** Recompose the brief of a still-exact launch from its row, over a promoted translated brief. */
  async restoreSourceBrief(launchId: string): Promise<void> {
    const cur = this.store.getLaunch(launchId);
    if (!cur || cur.binding || !cur.worktree) return;
    const dir = path.join(cur.worktree, '.orchestrator');
    const { markdown, json } = composeBrief(this.briefInput(cur), { fallbackPath: path.join(dir, 'report.json') });
    await writeAtomic(path.join(dir, 'brief.md'), markdown);
    await writeAtomic(path.join(dir, 'brief.json'), JSON.stringify(json, null, 2));
  }

  /**
   * Startup recovery of negotiated bindings (task 3.4), run by `recover` before parked launches are inspected and
   * before the first tick. No completion is in flight after a restart, so every surviving reservation is settled from
   * its durable record alone: an expired one is rolled back; an unexpired one with anything staged or promoted is reset
   * to its reserved state (source brief restored if a promotion was recorded or the brief on disk names a binding,
   * staged files removed, artifact record and intent cleared), so the tick stages and completes it afresh for the same
   * worker. A bound launch needs nothing: its bind transaction committed after the renames. A parked launch without a
   * reservation loses any staged leftovers and gets its source brief back if a translated one is on disk.
   */
  async recoverNegotiatedBindings(): Promise<Array<{ launchId: string; bindingId: string; action: 'rolledBack' | 'reset' }>> {
    const out: Array<{ launchId: string; bindingId: string; action: 'rolledBack' | 'reset' }> = [];
    const now = this.now();
    for (const l of this.store.listLaunches({ status: 'claimable' })) {
      if (accessOf(l) !== 'remote' && (!l.worktree || !existsSync(l.worktree))) {
        // A lost worktree: recovery prepares it again from the row (the source brief); only the record needs settling.
        const b = l.pendingBinding;
        if (b && b.expiresAt <= now && (await this.rollbackBinding(l.launchId, b.bindingId, 'expired'))) out.push({ launchId: l.launchId, bindingId: b.bindingId, action: 'rolledBack' });
        else if (b && (b.artifacts || b.promotion)) {
          await this.resetBindingArtifacts(l.launchId, b.bindingId, 'recovered at startup', {});
          out.push({ launchId: l.launchId, bindingId: b.bindingId, action: 'reset' });
        }
        continue;
      }
      const b = l.pendingBinding;
      if (!b) {
        await this.removeBindingScratch(l);
        if (await this.briefNamesBinding(l)) await this.restoreSourceBrief(l.launchId);
        continue;
      }
      if (b.expiresAt <= now) {
        if (await this.rollbackBinding(l.launchId, b.bindingId, 'expired')) out.push({ launchId: l.launchId, bindingId: b.bindingId, action: 'rolledBack' });
        continue;
      }
      const dirty = b.artifacts !== undefined || b.promotion !== undefined || (await this.briefNamesBinding(l));
      if (!dirty && (await this.removeBindingScratch(l)).length === 0) continue;
      await this.resetBindingArtifacts(l.launchId, b.bindingId, 'recovered at startup', {});
      out.push({ launchId: l.launchId, bindingId: b.bindingId, action: 'reset' });
    }
    if (out.length) this.log.info('recovery: negotiated bindings settled', { bindings: out });
    return out;
  }

  /**
   * The tick's pass over pending negotiated bindings.
   * 1. In every mode, paused or held or not (task 3.4): a reservation past its lifetime is rolled back, and one whose
   *    promotion intent survives with no completion in flight (an interrupted completion) is reset, counted.
   * 2. In pull mode, not paused or held (task 3.3): stage, then complete, each unexpired reservation. A counted failure
   *    spends one of its `prepareFailureLimit` tries; the last one rolls the reservation back and backs the target off.
   */
  /**
   * Task 3.6: why a pending binding's target no longer satisfies its launch's execution constraints under the
   * configuration in force: the reservation's access against the launch's, the commit policy the target's runner is
   * authorized for now against the recorded one, and a remote launch's push/seal contract. Undefined when it does.
   */
  private constraintProblem(launch: Launch, b: PendingBinding): ReturnType<typeof executionConstraintRefusal> {
    if (b.nativeCoordinator && !this.store.listAttachments().some(a => a.id === b.attachment && !a.ended && a.session?.id === b.nativeCoordinator)) {
      return { reason: 'coordinatorEnded', detail: 'the native coordinator attachment ended before handover' };
    }
    return executionConstraintRefusal({ launchAccess: accessOf(launch), workerAccess: b.access, target: b.target, authorizedCommitPolicy: this.commitPolicyFor(b.target.runner), ...this.opencodeCommandFact() });
  }

  /** Task 3.7: the OpenCode command template in force, which an omission target's route must not let send an effort. */
  private opencodeCommandFact(): { opencodeCommand?: string } {
    const command = this.effective().config.runner.opencode.command;
    return command === undefined ? {} : { opencodeCommand: command };
  }

  async settleNegotiatedBindings(): Promise<void> {
    const pull = this.effectiveMode() === 'pull';
    for (const l of this.store.listLaunches({ status: 'claimable' })) {
      const b = l.pendingBinding;
      if (!b || b.state !== 'pending' || this.bindingsInFlight.has(l.launchId)) continue;
      try {
        // Task 3.5: outside pull mode a binding can never complete (setMode refuses the change while one is pending, so
        // this is a restart under another configured mode): roll it back now rather than leave it until expiry.
        if (!pull) {
          if (await this.rollbackBinding(l.launchId, b.bindingId, 'modeChanged')) this.log.warn('a negotiated binding was pending outside pull mode; rolled back', { launchId: l.launchId, bindingId: b.bindingId, mode: this.effectiveMode() });
        } else if (b.expiresAt > this.now() && !b.promotion && this.constraintProblem(l, b)) {
          // Task 3.6: the target no longer satisfies the launch's constraints (its runner's commit policy changed while
          // the binding was pending). It is never bound under a policy its runner is not authorized for: roll it back.
          const why = this.constraintProblem(l, b)!;
          if (await this.rollbackBinding(l.launchId, b.bindingId, 'constraintsChanged')) this.log.warn('a negotiated binding no longer satisfies its launch constraints; rolled back', { launchId: l.launchId, bindingId: b.bindingId, reason: why.reason });
        } else if (b.expiresAt <= this.now()) {
          if (await this.rollbackBinding(l.launchId, b.bindingId, 'expired')) this.log.warn('a negotiated binding expired before completion; rolled back', { launchId: l.launchId, bindingId: b.bindingId });
        } else if (b.promotion) {
          await this.resetBindingArtifacts(l.launchId, b.bindingId, 'an interrupted promotion was undone', { code: 'promotionInterrupted' });
          await this.rollbackIfExhausted(l.launchId, b.bindingId);
        }
      } catch (err) {
        if (err instanceof BindingCrash) throw err;
        this.log.error('a negotiated binding could not be rolled back; tried again on the next tick', { launchId: l.launchId, err: String(err) });
      }
    }
    // Like both claim paths and the spawn pass: nothing is handed over while the run is paused or held.
    if (this.effectiveMode() !== 'pull' || this.dispatchHeld()) return;
    const now = this.now();
    for (const l of this.store.listLaunches({ status: 'claimable' })) {
      const b = unexpiredBinding(l, now);
      if (!b || b.promotion || this.bindingsInFlight.has(l.launchId)) continue;
      try {
        if (!b.artifacts) {
          const s = await this.stageBindingArtifacts(l.launchId);
          if (!s.ok) {
            if (s.counted) this.recordBindingFailure(l.launchId, b.bindingId, s.code ?? 'stageFailed', s.reason);
            this.log.warn('a negotiated binding could not be staged; tried again on the next tick', { launchId: l.launchId, bindingId: b.bindingId, reason: s.reason });
            await this.rollbackIfExhausted(l.launchId, b.bindingId);
            continue;
          }
        }
        const c = await this.completeNegotiatedBinding(l.launchId);
        if (!c.ok) {
          this.log.warn('a negotiated binding could not be completed; tried again on the next tick', { launchId: l.launchId, bindingId: b.bindingId, reason: c.reason });
          await this.rollbackIfExhausted(l.launchId, b.bindingId);
        }
      } catch (err) {
        if (err instanceof BindingCrash) throw err;
        this.log.error('a negotiated binding could not be settled; tried again on the next tick', { launchId: l.launchId, err: String(err) });
        this.recordBindingFailure(l.launchId, b.bindingId, 'settleFailed', String(err));
        await this.rollbackIfExhausted(l.launchId, b.bindingId).catch(() => undefined);
      }
    }
  }

  /** Roll a reservation back once its counted preparation failures reach `prepareFailureLimit`. */
  private async rollbackIfExhausted(launchId: string, bindingId: string): Promise<void> {
    const cb = this.store.getLaunch(launchId)?.pendingBinding;
    if (cb?.bindingId !== bindingId || (cb.failures?.count ?? 0) < this.config.prepareFailureLimit) return;
    if (await this.rollbackBinding(launchId, bindingId, 'preparationFailed')) {
      this.log.warn('a negotiated binding failed its preparation too often; rolled back and its target backed off', { launchId, bindingId, failures: cb.failures?.count, last: cb.failures?.last });
    }
  }

  /**
   * A bound launch whose lease lapsed before its token was ever handed over (task 3.4, `undelivered`): released to
   * `unstarted` through the uncharged `released` row and ended, so the task is prepared again with no attempt spent.
   * True when it did; the tick and startup recovery ask this before `expireClaim`, which would charge the attempt.
   */
  async expireUndelivered(launch: Launch): Promise<boolean> {
    this.noteClock();
    this.recordGaps();
    const cur = this.store.getLaunch(launch.launchId);
    const e = this.entry(launch.taskId);
    if (!cur || cur.status !== 'live' || !undelivered(cur) || e.status.kind !== 'running' || e.lease?.launchId !== cur.launchId || e.lease.expiresAt > this.now()) return false;
    await this.releaseUndelivered(cur, `no contact from worker for ${this.config.leaseTtlMs}ms`);
    return true;
  }

  private async releaseUndelivered(launch: Launch, message: string): Promise<'released'> {
    this.store.transaction(() => {
      this.store.appendEvent(
        {
          kind: 'launch.released',
          taskId: launch.taskId,
          launchId: launch.launchId,
          payload: { reason: `${message}; the negotiated launch token was never handed over`, reasonCode: 'bindingUndelivered', progressed: false, workerId: launch.worker?.id, bindingId: launch.binding?.bindingId },
        },
        this.now(),
      );
      this.transition(launch.taskId, { kind: 'unstarted' }, 'orchestrator', 'released', {}, { reason: 'bindingUndelivered' });
      this.endLaunch(launch, 'bindingUndelivered');
    });
    await this.workspace.remove(launch);
    this.wake();
    return 'released';
  }

  /**
   * The claim response of a remote launch: every field of a local one but `worktree` and `briefPath`, plus the URL to
   * clone, the integration branch and the brief from the launch row (never read from disk). `carry` is the stored
   * brief's context when it holds `interrupted`, so a repeated claim answers the same. See specs/pull-runner "Claim".
   */
  private async remoteClaimResponse(launch: Launch, repeated: boolean): Promise<Record<string, unknown>> {
    const { worktree: _worktree, briefPath: _briefPath, brief: _brief, ...rest } = await this.localShapedResponse(launch, repeated);
    const context = launch.briefJson?.['context'] as Record<string, unknown> | undefined;
    const repoUrl = await this.workerRepoUrl();
    return {
      ...rest,
      access: 'remote',
      ...(repoUrl !== undefined ? { repoUrl } : {}),
      integrationBranch: this.config.integrationBranch,
      brief: launch.briefJson,
      briefMarkdown: launch.briefMarkdown,
      ...(context && context['interrupted'] ? { carry: context } : {}),
    };
  }

  /** The URL a remote worker clones: `git.workerOriginUrl`, else `git.originUrl`, else the clone's `origin` remote; as written. */
  async workerRepoUrl(): Promise<string | undefined> {
    const configured = this.config.git.workerOriginUrl ?? this.config.git.originUrl;
    if (configured) return configured;
    const r = await git(this.config.repoPath, ['remote', 'get-url', 'origin'], { allowFail: true });
    const url = r.stdout.trim();
    return r.code === 0 && url ? url : undefined;
  }

  /**
   * Hand a claimed launch back. Without progress the task returns to unstarted at no
   * cost; with progress it is a failed attempt, unless `keep` and the task's kept
   * releases are under the bound: then the work is preserved on the branch and the
   * task returns to unstarted with an `interrupted` context. See specs/pull-runner "Release".
   */
  async release(launchId: string, reason: string, opts: { keep?: boolean; reasonCode?: string; headSha?: unknown; wipCommit?: unknown; limit?: unknown; unstarted?: boolean; attempt?: unknown } = {}): Promise<ApiResponse> {
    const launch = this.store.getLaunch(launchId);
    // INVARIANT: a pre-start handback never ends a launch whose first-start receipt exists; a lost reply or a repeat claim does not prove the authorized start is idle.
    const startRefused = (): ApiResponse | undefined => opts.unstarted && this.startAuthorizedFor(launchId, opts.attempt)
      ? { status: 409, body: { ok: false, code: 'startAuthorized', reason: `a start was already authorized for launch ${launchId}` } }
      : undefined;
    const authorizedBefore = startRefused();
    if (authorizedBefore) return authorizedBefore;
    if (!launch || launch.status !== 'live' || !launch.worker) {
      return { status: 409, body: { ok: false, reason: `launch ${launchId} is not a live claimed launch` } };
    }
    const entry = this.entry(launch.taskId);
    if (entry.lease?.launchId !== launchId || (entry.status.kind !== 'running' && entry.status.kind !== 'waiting')) {
      return { status: 409, body: { ok: false, reason: `launch ${launchId} is superseded; task is ${entry.status.kind}` } };
    }
    if (accessOf(launch) === 'remote') return this.releaseRemote(launch, reason, opts);
    let fingerprint: string | undefined;
    try {
      fingerprint = await this.workspace.fingerprint(launch);
    } catch {
      fingerprint = undefined;
    }
    const authorizedDuring = startRefused();
    if (authorizedDuring) return authorizedDuring;
    const touched = fingerprint !== undefined && launch.fingerprint !== undefined && fingerprint !== launch.fingerprint;
    const called = launch.lastSignal !== undefined && launch.lastSignal !== 'claimed' && launch.lastSignal !== 'spawned';
    // INVARIANT: a launch handed back as unstarted had no agent, so a heartbeat during its setup is not progress.
    const progressed = !opts.unstarted && (touched || called);
    const bound = this.config.daemon.maxKeptReleases;
    const interruptions = entry.interruptions ?? 0;
    const wantsKeep = Boolean(opts.keep) && (progressed || entry.status.kind === 'waiting');
    const underBound = bound === 0 || interruptions < bound;
    let preserved: { headSha: string; wipCommit?: string } | undefined;
    let keepError: string | undefined;
    if (wantsKeep && underBound) {
      try {
        preserved = await this.workspace.preserve(launch);
      } catch (err) {
        keepError = String(err);
        this.log.warn('could not preserve the worktree; releasing without keep', { launchId, err: keepError });
      }
    } else if (wantsKeep) {
      keepError = `kept releases exhausted (${interruptions} of ${bound})`;
    }
    const authorizedAfter = startRefused();
    if (authorizedAfter) return authorizedAfter;
    const currentEntry = this.entry(launch.taskId);
    if (this.store.getLaunch(launchId)?.status !== 'live' || currentEntry.lease?.launchId !== launchId ||
        currentEntry.status.kind !== entry.status.kind) {
      return { status: 409, body: { ok: false, reason: 'The launch changed while its worktree was inspected.' } };
    }
    const kept = preserved !== undefined;
    const interrupted: InterruptedContext | undefined = kept
      ? { priorLaunchId: launchId, priorBranch: launch.branch, headSha: preserved!.headSha, ...(preserved!.wipCommit ? { wipCommit: preserved!.wipCommit } : {}), reason: opts.reasonCode ?? reason, interruptions: interruptions + 1 }
      : undefined;
    const limit = limitFailureOf(opts.limit);
    let outcome: 'unstarted' | 'failed' | 'blocked';
    const recorded: Array<{ pool: string; resetAt: number }> = [];
    this.store.transaction(() => {
      const limited = limit ? this.recordLimitRelease(launch, limit) : undefined;
      if (limited) recorded.push({ pool: limited.name, resetAt: limited.resetAt });
      this.store.appendEvent({ kind: 'launch.released', taskId: launch.taskId, launchId, payload: { reason, progressed, keep: Boolean(opts.keep), kept, workerId: launch.worker?.id } }, this.now());
      const keptPatch: Partial<Entry> = interrupted ? { carry: { ...(entry.carry ?? {}), interrupted }, interruptions: interrupted.interruptions } : {};
      if (entry.status.kind === 'waiting') {
        this.transition(launch.taskId, { kind: 'blocked', reason: { ...entry.status.question, answer: entry.status.answer } }, 'orchestrator', 'maxWaitOrDead', keptPatch);
        outcome = 'blocked';
      } else if (!progressed || limited) {
        // INVARIANT: a limit hit never charges an attempt, with or without progress; kept work still rides in the carry.
        this.transition(launch.taskId, { kind: 'unstarted' }, 'orchestrator', 'released', progressed ? keptPatch : { ...this.unusedCarry(launch, entry), ...keptPatch }, limited ? { reason: 'providerLimit', pool: limited.name, resetAt: limited.resetAt } : undefined);
        outcome = 'unstarted';
      } else if (kept) {
        this.transition(launch.taskId, { kind: 'unstarted' }, 'orchestrator', 'released', keptPatch);
        outcome = 'unstarted';
      } else {
        const out = this.fail(launch.taskId, { kind: 'released', message: reason }, 'orchestrator', 'deadOrExpired');
        outcome = out.status.kind === 'blocked' ? 'blocked' : 'failed';
      }
      this.endLaunch(launch, 'released');
    });
    await this.workspace.remove(launch);
    this.wake();
    return {
      status: 200,
      body: { ok: true, launchId, taskId: launch.taskId, outcome: outcome!, progressed, kept, ...(kept ? { branch: launch.branch, headSha: preserved!.headSha, ...(preserved!.wipCommit ? { wipCommit: preserved!.wipCommit } : {}) } : {}), ...(keepError ? { keepError } : {}), ...(recorded.length ? { limit: recorded[0] } : {}) },
    };
  }

  /**
   * Release a remote launch. The daemon holds no tree for it: progress is any agent API call since the claim, or a
   * reported `headSha` other than the base; the work is never fingerprinted, preserved or removed. A kept release
   * requires the branch tip at origin to equal `headSha` (fetched through origin): otherwise it answers 409
   * (`branchNotPushed`, `shaMismatch`) or 503 (`originUnreachable`, `originRefused`) and the launch stays live.
   * A keep without `headSha` cannot be kept and is released without keep, with `keepError` naming the field.
   * See specs/pull-runner "Release".
   */
  private async releaseRemote(launch: Launch, reason: string, opts: { keep?: boolean; reasonCode?: string; headSha?: unknown; wipCommit?: unknown; limit?: unknown; unstarted?: boolean; attempt?: unknown }): Promise<ApiResponse> {
    const launchId = launch.launchId;
    const head = optionalFullSha(opts.headSha, 'headSha');
    if (!head.ok) return { status: 400, body: { error: head.error, field: head.field } };
    const wip = optionalFullSha(opts.wipCommit, 'wipCommit');
    if (!wip.ok) return { status: 400, body: { error: wip.error, field: wip.field } };
    const headSha = head.sha;
    let entry = this.entry(launch.taskId);
    const called = launch.lastSignal !== undefined && launch.lastSignal !== 'claimed' && launch.lastSignal !== 'spawned';
    const progressed = !opts.unstarted && (called || (headSha !== undefined && headSha !== launch.baseSha.toLowerCase()));
    const bound = this.config.daemon.maxKeptReleases;
    const interruptions = entry.interruptions ?? 0;
    const wantsKeep = Boolean(opts.keep) && (progressed || entry.status.kind === 'waiting');
    const underBound = bound === 0 || interruptions < bound;
    let preserved: { headSha: string; wipCommit?: string } | undefined;
    let keepError: string | undefined;
    if (wantsKeep && underBound && headSha === undefined) {
      keepError = 'a remote release with keep needs headSha, the launch branch tip pushed to origin';
    } else if (wantsKeep && underBound) {
      // The pushed tip, fetched into the clone as a remote submit is sealed. A refusal changes nothing.
      const seal = await this.workspace.seal(launch, { sealedSha: headSha });
      if (!seal.ok) return sealRefusal(seal);
      preserved = { headSha: seal.sealedSha, ...(wip.sha ? { wipCommit: wip.sha } : {}) };
      // A call, a report or another release may have ended the launch while origin was fetched.
      const cur = this.store.getLaunch(launchId);
      entry = this.entry(launch.taskId);
      if (cur?.status !== 'live' || entry.lease?.launchId !== launchId || (entry.status.kind !== 'running' && entry.status.kind !== 'waiting')) {
        return { status: 409, body: { ok: false, reason: `launch ${launchId} is superseded; task is ${entry.status.kind}` } };
      }
    } else if (wantsKeep) {
      keepError = `kept releases exhausted (${interruptions} of ${bound})`;
    }
    if (opts.unstarted && this.startAuthorizedFor(launchId, opts.attempt)) return { status: 409, body: { ok: false, code: 'startAuthorized', reason: `a start was already authorized for launch ${launchId}` } };
    const kept = preserved !== undefined;
    const interrupted: InterruptedContext | undefined = kept
      ? { priorLaunchId: launchId, priorBranch: launch.branch, headSha: preserved!.headSha, ...(preserved!.wipCommit ? { wipCommit: preserved!.wipCommit } : {}), reason: opts.reasonCode ?? reason, interruptions: interruptions + 1 }
      : undefined;
    const limit = limitFailureOf(opts.limit);
    let outcome: 'unstarted' | 'failed' | 'blocked';
    const recorded: Array<{ pool: string; resetAt: number }> = [];
    this.store.transaction(() => {
      const limited = limit ? this.recordLimitRelease(launch, limit) : undefined;
      if (limited) recorded.push({ pool: limited.name, resetAt: limited.resetAt });
      this.store.appendEvent({ kind: 'launch.released', taskId: launch.taskId, launchId, payload: { reason, progressed, keep: Boolean(opts.keep), kept, workerId: launch.worker?.id, access: 'remote', ...(headSha ? { headSha } : {}) } }, this.now());
      const keptPatch: Partial<Entry> = interrupted ? { carry: { ...(entry.carry ?? {}), interrupted }, interruptions: interrupted.interruptions } : {};
      if (entry.status.kind === 'waiting') {
        this.transition(launch.taskId, { kind: 'blocked', reason: { ...entry.status.question, answer: entry.status.answer } }, 'orchestrator', 'maxWaitOrDead', keptPatch);
        outcome = 'blocked';
      } else if (!progressed || limited) {
        // INVARIANT: a limit hit never charges an attempt, with or without progress; kept work still rides in the carry.
        this.transition(launch.taskId, { kind: 'unstarted' }, 'orchestrator', 'released', progressed ? keptPatch : { ...this.unusedCarry(launch, entry), ...keptPatch }, limited ? { reason: 'providerLimit', pool: limited.name, resetAt: limited.resetAt } : undefined);
        outcome = 'unstarted';
      } else if (kept) {
        this.transition(launch.taskId, { kind: 'unstarted' }, 'orchestrator', 'released', keptPatch);
        outcome = 'unstarted';
      } else {
        const out = this.fail(launch.taskId, { kind: 'released', message: reason }, 'orchestrator', 'deadOrExpired');
        outcome = out.status.kind === 'blocked' ? 'blocked' : 'failed';
      }
      this.endLaunch(launch, 'released');
    });
    // No worktree on this host: nothing is removed. See specs/remote-workspace.
    this.wake();
    return {
      status: 200,
      body: { ok: true, launchId, taskId: launch.taskId, outcome: outcome!, progressed, kept, ...(kept ? { branch: launch.branch, headSha: preserved!.headSha, ...(preserved!.wipCommit ? { wipCommit: preserved!.wipCommit } : {}) } : {}), ...(keepError ? { keepError } : {}), ...(recorded.length ? { limit: recorded[0] } : {}) },
    };
  }

  pause(): void {
    this.store.transaction(() => {
      this.operatorEvent('pause', undefined, {});
      this.store.setKv('paused', '1');
      this.store.setKv('pausedReason', 'operator');
    });
  }

  /** Admission stops when the run cost reaches the ceiling. See specs/health-monitoring "Run cost budget". */
  pauseForBudget(runUsd: number, ceiling: number): void {
    this.store.transaction(() => {
      this.store.appendEvent({ kind: 'budget.exceeded', payload: { runUsd, ceilingUsd: ceiling } }, this.now());
      this.store.setKv('paused', '1');
      this.store.setKv('pausedReason', 'costBudget');
    });
    this.log.warn('run cost budget reached; admission paused', { runUsd, ceiling });
  }

  resume(opts: { overrideBudget?: boolean } = {}): { ok: true } | { ok: false; reason: string; runUsd?: number; ceilingUsd?: number } {
    const ceiling = ceilingUsd(this.config, this.store);
    const cost = runCostUsd(this.store);
    const over = ceiling !== undefined && cost >= ceiling;
    if (over && !opts.overrideBudget) {
      return { ok: false, reason: `costBudget: run cost ${cost} USD is at or above the ceiling ${ceiling} USD; resume with overrideBudget to raise it`, runUsd: cost, ceilingUsd: ceiling };
    }
    this.store.transaction(() => {
      if (over && opts.overrideBudget) {
        const overrides = budgetOverrides(this.store) + 1;
        this.store.setKv('budgetOverrides', String(overrides));
        this.store.appendEvent({ kind: 'budget.overridden', payload: { runUsd: cost, ceilingUsd: ceilingUsd(this.config, this.store), overrides } }, this.now());
      }
      this.operatorEvent('resume', undefined, { overrideBudget: Boolean(opts.overrideBudget) });
      this.store.setKv('paused', '0');
      this.store.setKv('pausedReason', '');
    });
    this.wake();
    return { ok: true };
  }

  dispatchHeld(): boolean {
    if (this.isPaused() || this.inHold()) return true;
    const ceiling = ceilingUsd(this.config, this.store);
    if (ceiling === undefined) return false;
    const cost = runCostUsd(this.store);
    if (cost < ceiling) return false;
    this.pauseForBudget(cost, ceiling);
    return true;
  }

  isPaused(): boolean {
    return this.store.getKv('paused') === '1';
  }

  pausedReason(): PausedReason | undefined {
    if (!this.isPaused()) return undefined;
    return this.store.getKv('pausedReason') === 'costBudget' ? 'costBudget' : 'operator';
  }

  /** Review bundle for a submitted gated milestone. See operator-control "Review bundle". */
  async reviewBundle(id: Id): Promise<{ ok: true; bundle: Record<string, unknown> } | { ok: false; reason: string }> {
    const node = this.graph().nodes.get(id);
    if (!node || node.kind !== 'milestone') return { ok: false, reason: `${id} is not a milestone` };
    const entry = this.entry(id);
    if (entry.status.kind !== 'submitted' || !entry.integrationSha) return { ok: false, reason: `${id} is ${entry.status.kind}, not submitted` };
    const baseline = this.store.getKv('baselineHead') ?? '';
    const diffStat = baseline ? await this.workspace.diffStat(baseline, entry.integrationSha) : '';
    const closure = [...q.closure(this.graph(), id)]
      .filter((t) => this.graph().nodes.get(t)?.kind === 'task')
      .map((t) => {
        const published = this.store.listJobs({ taskId: t, status: 'published' }).at(-1);
        const report = this.store.getCompletionReport(t);
        return {
          taskId: t,
          status: this.entry(t).status.kind,
          publishedSha: published?.publishedSha,
          summary: report ? String(report.body['summary'] ?? '') : undefined,
          acceptance: report?.body['acceptance'],
        };
      });
    return {
      ok: true,
      bundle: {
        milestone: id,
        integrationSha: entry.integrationSha,
        reviewVersion: entry.reviewVersion,
        tag: `milestone/${id}/v${entry.reviewVersion}`,
        baseline,
        diffStat,
        closure,
        acceptanceCriteria: this.acceptanceCriteria(node),
      },
    };
  }

  /**
   * The store facts behind every work verdict, shared by status() (the per-kind `workByKind`) and previewClaims() (one
   * worker's verdict), so both read identical run facts. Read-only. See specs/operator-control "Work verdict".
   */
  private workFacts(): {
    claimable: Launch[];
    preparing: Launch[];
    prepareRetry: ReturnType<typeof pendingPrepareRetries>;
    ownership: Id[];
    /** Ready tasks whose pool is exhausted: pending work for a worker of their kind, not idle. */
    heldTasks: Id[];
    heldParked: Id[];
    preparingByKind: Record<RunnerKind, number>;
    claimableByKind: Record<RunnerKind, number>;
    working: Launch[];
    counts: Record<RunnerKind, WorkCounts>;
    run: WorkRunFacts;
  } {
    const g = this.graph();
    const o = this.overlay();
    const live = new Set<Id>();
    for (const node of g.nodes.values()) {
      if (node.kind === 'external') continue;
      const k = this.entry(node.id).status.kind;
      if (k === 'running' || k === 'waiting') live.add(node.id);
    }
    const claimable = [...this.store.listLaunches({ status: 'claimable' })].sort((a, b) => (a.claimableAt ?? a.createdAt) - (b.claimableAt ?? b.createdAt));
    // Launches being prepared and prepare retries, from the store only. See specs/operator-control "Status report: launches being prepared".
    const preparing = [...this.store.listLaunches({ status: ['preparing', 'launching'] })].sort((a, b) => a.createdAt - b.createdAt);
    const preparingTasks = new Set(preparing.map((l) => l.taskId));
    const prepareRetry = (this.config.prepareCommand ? pendingPrepareRetries(this) : [])
      .filter((r) => !preparingTasks.has(r.taskId))
      .sort((a, b) => a.retryAt - b.retryAt || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
    const preparingByKind = countByKind(preparing);
    const ownership = ownershipPending(this);
    for (const id of ownership) preparingByKind[this.selectionFor(id).runner] += 1;
    for (const r of prepareRetry) preparingByKind[this.selectionFor(r.taskId).runner] += 1;
    // INVARIANT: work held by an exhausted pool is pending for its kind, never claimable and never idle: the worker waits for the reset instead of stopping.
    const holds = activeHolds(this.store, this.now());
    const heldTasks = holds.size
      ? q.ready(g, o).filter((id) => {
          return this.routeHold(id, holds);
        })
      : [];
    for (const id of heldTasks) preparingByKind[this.selectionFor(id).runner] += 1;
    const heldParked = claimable.filter((l) => holds.size > 0 && this.launchHold(l, holds));
    for (const l of heldParked) preparingByKind[runnerOf(l)] += 1;
    const heldParkedTasks = heldParked.map((l) => l.taskId);
    const claimableByKind = countByKind(claimable.filter((l) => !heldParked.includes(l)));
    // Working: live launches whose task runs or waits on them, the predicate of claim(). See specs/operator-control "Work verdict: working launches".
    const working = this.store.listLaunches({ status: 'live' }).filter((l) => {
      const e = this.entry(l.taskId);
      return e.lease?.launchId === l.launchId && (e.status.kind === 'running' || e.status.kind === 'waiting');
    });
    const workingByKind = countByKind(working);
    const awaitingReview = q.awaitingReview(g, o);
    const counts = Object.fromEntries(
      RUNNER_KINDS.map((k) => [k, { claimable: claimableByKind[k], preparing: preparingByKind[k], working: workingByKind[k] }]),
    ) as Record<RunnerKind, WorkCounts>;
    const run: WorkRunFacts = {
      finished: q.finished(g, o),
      stalled: q.stalled(g, o, live),
      paused: this.isPaused(),
      verifying: withoutHeld(this, awaitingReview.filter((id) => g.nodes.get(id)?.kind === 'task')).length,
      heldForAccept: heldReport(this).length,
      openQuestions: q.openQuestions(g, o).length,
      milestonesAwaitingReview: awaitingReview.filter((id) => g.nodes.get(id)?.kind === 'milestone').length,
    };
    return { claimable, preparing, prepareRetry, ownership, heldTasks, heldParked: heldParkedTasks, preparingByKind, claimableByKind, working, counts, run };
  }

  status(): StatusReport {
    const g = this.graph();
    const o = this.overlay();
    const report = this.configReport();
    const byStatus: Record<StatusKind, Id[]> = { unstarted: [], running: [], waiting: [], submitted: [], done: [], failed: [], blocked: [], cancelled: [] };
    for (const node of g.nodes.values()) {
      if (node.kind === 'external') continue;
      byStatus[this.entry(node.id).status.kind].push(node.id);
    }
    // Elapsed and idle time are awake time: gaps in the daemon's clock are left out.
    this.noteClock();
    const now = this.now();
    const liveLaunches = this.store.listLaunches({ status: 'live' }).map((l) => ({
      launchId: l.launchId,
      taskId: l.taskId,
      pid: l.pid,
      elapsedMs: elapsedMs(l, now, this),
      progressAt: l.progressAt,
      lastSignal: l.lastSignal,
      idleMs: idleMsOf(l, now, this),
      stuck: l.stuckSince !== undefined,
      costUsd: l.costUsd,
      tokens: l.tokens,
      interruptions: l.interruptions ?? 0,
      runner: runnerOf(l),
      model: l.model,
      effort: l.effort,
      ...withResolution(l),
    }));
    const { claimable, preparing, prepareRetry, ownership, preparingByKind, claimableByKind, counts, run } = this.workFacts();
    const { finished, stalled, paused } = run;
    const awaitingReview = q.awaitingReview(g, o);
    const verifying = withoutHeld(this, awaitingReview.filter((id) => g.nodes.get(id)?.kind === 'task'));
    const openQuestions = q.openQuestions(g, o);
    const workByKind = workByKindOf(run, counts);
    return {
      finished,
      stalled,
      paused,
      graphRev: g.rev,
      graphRejected: this._graphRejected,
      byStatus,
      external: q.externals(g),
      stallRoots: q.stallRoots(g, o),
      awaitingReview,
      verifying,
      openQuestions,
      liveLaunches,
      substitutionWarnings: this.store
        .listLaunches()
        .map((l) => substitutionWarningOf(l))
        .filter((w): w is SubstitutionWarning => w !== undefined),
      stuck: liveLaunches.filter((l) => l.stuck).map((l) => l.taskId),
      pausedReason: this.pausedReason(),
      cost: { runUsd: runCostUsd(this.store), byTask: costByTask(this.store), ceilingUsd: ceilingUsd(this.config, this.store), overrides: budgetOverrides(this.store), unpricedLaunches: unpricedLaunches(this.store), unmeteredLaunches: unmeteredLaunches(this.store), ...discrepancyField(usageDiscrepancies(this.store)) },
      tokens: tokensOf(this.store),
      // The limits in force, overrides applied; the run cost budget is a start-time key. See specs/operator-control "Status report: limits in force".
      budgets: {
        maxLaunchMs: this.effective().config.budgets.maxLaunchMs,
        maxRunCostUsd: this.config.budgets.maxRunCostUsd,
        stuckAfterMs: this.effective().config.health.stuckAfterMs,
        stuckFailAfterMs: this.effective().config.health.stuckFailAfterMs,
      },
      foreignCommits: this.foreignCommits,
      runDir: this.config.runDir ?? this.config.dataDir,
      graphPath: this.config.graphPath,
      daemonPid: process.pid,
      daemonUrl: this.apiBaseUrl,
      // The durable sequence number: a cursor for /v1/events that names no unflushed event. See specs/state-backend "Durable cursor in the status".
      latestSeq: this.store.durability().eventSeq,
      ...storeLag(this.store),
      proposals: this.store.listProposals({ status: 'pending' }).map((p) => ({ id: p.id, taskId: p.taskId, title: p.payload.title })),
      runner: { mode: this.effectiveMode(), claimWindowMs: this.config.runner.claimWindowMs, confirmProfile: this.confirmProfile() },
      profiles: this.profiles(),
      runnerAvailability: this.runnerAvailabilityReport(),
      claimable: claimable.map((l) => l.taskId),
      claimableByKind,
      preparing: preparing.map((l) => l.taskId),
      prepareRetry,
      preparingByKind,
      workByKind,
      workers: this.store.listLaunches({ status: 'live' }).filter((l) => l.worker).map((l) => ({ id: l.worker!.id, launchId: l.launchId, taskId: l.taskId, claimedAt: l.worker!.claimedAt, ...(l.worker!.native ? { native: l.worker!.native } : workerShimFields(l)) })),
      tracker: trackerOf(this.store),
      ownershipPending: ownership, outOfScope: outOfScopeReport(this.store),
      ...heldField(this),
      outboxPending: this.store.countOutbox('pending'),
      trackerErrors: this.trackerErrors(),
      deferred: this.isPaused() ? [] : this._deferred,
      limitPools: this.limitPools(),
      idle: { quiescent: this.quiescent(), idleMs: this.idleMs(), exitAfterMs: this.config.daemon.idleExitMs },
      attachments: this.attachments(),
      config: report.config,
      toolchain: report.toolchain,
      needsConfig: report.needsConfig,
    };
  }

  /**
   * The demand counts `GET /v1/metrics` serves, read from the store only, every runner kind (and access) present.
   * Worker demand, by runner kind and launch access: claimable launches (none while the run is paused, since a claim
   * is then refused) plus the launches workers hold (live, claimed by a worker, and still the task's lease while it runs
   * or waits). Verifier demand: the jobs waiting for or under verification, queued (unless held for want of a check
   * command), offered and not yet claimed, or claimed and without a result. No task, launch, worker or verifier id
   * leaves this method. See specs/cluster-runtime "Demand metrics: worker demand" and "Demand metrics: verifier demand".
   */
  demandMetrics(): DemandMetrics {
    const paused = this.isPaused();
    const byAccess = (): Record<RunnerKind, Record<RunnerAccess, number>> =>
      Object.fromEntries(RUNNER_KINDS.map((k) => [k, Object.fromEntries(RUNNER_ACCESSES.map((a) => [a, 0]))])) as Record<RunnerKind, Record<RunnerAccess, number>>;
    const claimable = byAccess();
    const held = byAccess();
    const preparing = zeroByKind();
    if (this.hasGraph()) {
      const facts = this.workFacts();
      for (const l of facts.claimable) claimable[runnerOf(l)][accessOf(l)] += 1;
      Object.assign(preparing, facts.preparingByKind);
      for (const l of facts.working) if (l.worker) held[runnerOf(l)][accessOf(l)] += 1;
    }
    const workerDemand = byAccess();
    for (const k of RUNNER_KINDS) for (const a of RUNNER_ACCESSES) workerDemand[k][a] = (paused ? 0 : claimable[k][a]) + held[k][a];
    // Each unapplied job is in exactly one of queued, offered or in flight, so their sum counts no job twice. A queued
    // job held because no check command is configured (one with commits ahead of its base) is never offered: it is
    // counted in orch_verify_queued but is no verifier demand. See specs/integration-pipeline "Check and verified tree".
    const checkConfig = this.effective().config;
    let verifyQueued = 0;
    let verifyQueuedHeld = 0;
    let verifyOffered = 0;
    let verifyInFlight = 0;
    for (const j of this.store.listJobs({ status: 'queued' })) {
      if (j.applied) continue;
      verifyQueued += 1;
      if (checkCommandForTask(checkConfig, j.taskId) === undefined && j.sealedSha !== j.baseSha) verifyQueuedHeld += 1;
    }
    for (const j of this.store.listJobs({ status: 'checking', applied: false })) {
      if (j.offer === undefined || j.result !== undefined) continue;
      if (j.verifier === undefined) verifyOffered += 1;
      else verifyInFlight += 1;
    }
    return {
      paused,
      claimable,
      held,
      preparing,
      workerDemand,
      verifyQueued,
      verifyOffered,
      verifyInFlight,
      verifierDemand: verifyQueued - verifyQueuedHeld + verifyOffered + verifyInFlight,
    };
  }

  trackerErrors(): TrackerError[] {
    return this.store.listOutbox({ status: 'failed' }).map((e) => ({ id: e.id, taskId: e.taskId, kind: e.kind, attempts: e.attempts, error: e.error }));
  }

  /** Phase 5 helper: refresh the foreign-commit list if the backend supports it. */
  async sweepForeignCommits(): Promise<void> {
    if (!this.verifier.foreignCommits) return;
    try {
      this.foreignCommits = await this.verifier.foreignCommits();
    } catch (err) {
      this.log.warn('foreign commit sweep failed', { err: String(err) });
    }
  }

  // ---- loop ----

  wake(): void {
    const r = this.wakeResolve;
    this.wakeResolve = undefined;
    r?.();
  }

  /** One tick; serialized. */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = runTick(this).finally(() => {
      this.ticking = undefined;
      this.noteTickEnded();
    });
    return this.ticking;
  }

  verifierBusy(): boolean {
    return this.verifierInFlight !== undefined;
  }

  /**
   * Start the verifier worker on the oldest queued job if idle. While no check
   * command is configured, a job with commits ahead of its base is held `queued`
   * (the task stays `submitted`, no attempt is spent); a declared no-op, whose sealed
   * sha equals its base sha, never reaches the check and is taken up regardless.
   * See specs/integration-pipeline "Check and verified tree".
   */
  startVerifierIfIdle(): void {
    if (this.verifierInFlight) return;
    // Nothing starts during the hold after a gap: no job and no deferred-job pass. See specs/health-monitoring "Hold after a gap".
    if (this.inHold()) return;
    if (this.deferredJobs.size && this.now() - this.deferredTriedAt >= DEFERRED_RETRY_MS) {
      this.deferredTriedAt = this.now();
      this.verifierInFlight = this.resolveDeferredJobs()
        .catch((err) => this.log.error('deferred verifier jobs: resolution failed', { err: String(err) }))
        .finally(() => {
          this.verifierInFlight = undefined;
          this.wake();
        });
      return;
    }
    // Under verifier.mode remote a kept offered job resumes first, in the same slot. See specs/verifier-pool "Remote verification and restarts".
    if (this.config.verifier?.mode === 'remote') {
      const offered = this.store.listJobs({ status: 'checking', applied: false }).find((j) => j.offer !== undefined);
      if (offered) {
        this.startVerifierRun(offered);
        return;
      }
    }
    const checkConfig = this.effective().config;
    const job = this.store.listJobs({ status: 'queued' }).find((j) => {
      if (this.deferredJobs.has(j.jobId)) return false;
      if (!pushRetryDue(this.store, j.jobId, this.now())) return false;
      if (checkCommandForTask(checkConfig, j.taskId) !== undefined || j.sealedSha === j.baseSha) return true;
      if (!this.heldJobsLogged.has(j.jobId)) {
        this.heldJobsLogged.add(j.jobId);
        this.log.warn('verification held: no check command is configured for this repository; set it with configure or orchestrator-ctl config', { jobId: j.jobId, taskId: j.taskId });
      }
      return false;
    });
    if (!job) return;
    this.heldJobsLogged.delete(job.jobId);
    crashPoint('verify.afterQueued');
    this.startVerifierRun(job);
  }

  /** Take the single verifier slot for one run of `job` (a queued job, or a resumed offered one) and record how it ends. */
  private startVerifierRun(job: VerifierJob): void {
    // The run's start, after a note: a failed check whose run overlapped a gap is run again once. See specs/integration-pipeline "Failed check across a gap".
    this.noteClock();
    const startedAt = this.now();
    this.verifierInFlight = this.runVerifierJob(job, startedAt)
      .then(
        () => true,
        (err) => {
          if (err instanceof JobDroppedError) {
            this.log.info('verifier job dropped mid-flight', { jobId: job.jobId });
            return true;
          }
          if (err instanceof JobEndedError) {
            this.log.info('verifier job ended while it waited for a result', { jobId: job.jobId, status: err.status });
            return true;
          }
          if (err instanceof VerifierStoppedError) {
            // The row stays as it is; the next start resumes the job when recovery keeps it. See specs/verifier-pool "Remote verification and restarts: stop".
            this.log.info('verifier job stopped while it waited for a result', { jobId: job.jobId });
            return false;
          }
          if (err instanceof StoreFatalError) {
            // Nothing is recorded: the store takes no more work, and the job is decided at the next start.
            this.log.error('verifier job stopped before publication: the store is fatal', { jobId: job.jobId });
            return false;
          }
          this.log.error('verifier job crashed', { jobId: job.jobId, err: String(err) });
          try {
            this.failVerifierJob(job, startedAt, 'checkFailed', String(err));
          } catch (failErr) {
            // Nothing was written: the ref is kept, and the job is decided at the next start.
            if (failErr instanceof StoreFatalError) this.log.error('verifier job: the failure could not be written, the store is fatal', { jobId: job.jobId });
            else this.log.error('verifier job: the failure could not be written', { jobId: job.jobId, err: String(failErr) });
            return false;
          }
          return true;
        },
      )
      // After the outcome is written: the remote backend deletes the verify ref here. See specs/verifier-pool "Verify ref: deletion".
      // The call is gated on durability (VERIFIER_METHODS): it waits for the outcome's batch, and on a fatal store it
      // rejects with StoreFatalError and the ref is kept. See specs/state-backend "Durability before effects".
      // A run whose job has ended (applied, published, failed or dropped) deletes the ref too. See "Verify ref: deletion: sweep".
      .then((written) => this.verifier.afterOutcome?.(job, { written, ended: written && verifyJobEnded(this.store.getJob(job.jobId)) }))
      .catch((err) => {
        if (err instanceof StoreFatalError) this.log.error('verifier job: after-outcome step skipped, the store is fatal; the verify ref is kept', { jobId: job.jobId });
        else this.log.error('verifier job: after-outcome step failed', { jobId: job.jobId, err: String(err) });
      })
      .finally(() => {
        this.verifierInFlight = undefined;
        this.wake();
      });
  }

  /**
   * Write a failed verifier run. A run that failed its check (`checkFailed`, `checkTimeout`, or a thrown run) and
   * overlapped a gap in the daemon's clock is put back to `queued` once per job instead: no attempt is spent, and
   * `verify.requeued` carries the reason and `gap: { failureKind, gapMs }`. A second such failure is written as
   * `failed`, gap or no gap. The clock is noted first, so a gap not yet seen by the note timer still counts.
   * See specs/integration-pipeline "Failed check across a gap".
   */
  private failVerifierJob(job: VerifierJob, startedAt: number, failureKind: string, output: string | undefined): void {
    this.noteClock();
    const endedAt = this.now();
    const gapMs = endedAt - startedAt - this.awakeMs(startedAt, endedAt);
    const current = this.store.getJob(job.jobId);
    const live = current !== undefined && current.status !== 'dropped' && !current.applied;
    // A job a cascade dropped (or one already applied) keeps its row: no write. See specs/verifier-pool "Remote verification outcomes: dropped job".
    if (!live) {
      this.log.info('verifier failure discarded; job no longer live', { jobId: job.jobId, failureKind });
      return;
    }
    if (gapMs > 0 && GAP_REQUEUE_KINDS.has(failureKind) && (current.gapRequeues ?? 0) < 1) {
      const reason = `check ${failureKind} after a run that overlapped a ${gapMs}ms gap in the daemon's clock; run again once without spending an attempt`;
      this.log.warn('verifier job requeued after a gap', { jobId: job.jobId, taskId: job.taskId, failureKind, gapMs });
      this.store.transaction(() => {
        this.store.appendEvent({ kind: 'verify.requeued', taskId: job.taskId, launchId: job.launchId, payload: { jobId: job.jobId, reason, gap: { failureKind, gapMs } } }, endedAt);
        this.store.updateJob(job.jobId, { status: 'queued', expectedHead: undefined, rebasedSha: undefined, verifiedSha: undefined, squashSha: undefined, ...NO_CLAIM, gapRequeues: (current.gapRequeues ?? 0) + 1, updatedAt: endedAt });
      });
      return;
    }
    this.store.updateJob(job.jobId, { status: 'failed', failureKind, output, ...NO_CLAIM, updatedAt: endedAt });
  }

  private async runVerifierJob(job: VerifierJob, startedAt: number): Promise<void> {
    const report = this.store.getReport(job.launchId);
    const summary = String(report?.body['summary'] ?? job.taskId);
    const noChanges = Boolean(report?.body['noChanges']);
    let warned = false;
    const outcome = await this.verifier.run(job, {
      summary,
      noChanges,
      progress: (patch) => {
        // A job dropped by a cascade must not advance; throwing here stops the verifier before it publishes.
        const cur = this.store.getJob(job.jobId);
        if (!cur || cur.status === 'dropped') throw new JobDroppedError(job.jobId);
        this.store.updateJob(job.jobId, { ...patch, updatedAt: this.now() });
      },
      publishedSince: async (baseSha) => this.publishedSince(baseSha),
      durable: async () => {
        await this.waitDurable();
        const cur = this.store.getJob(job.jobId);
        if (!cur || cur.status === 'dropped') throw new JobDroppedError(job.jobId);
      },
      // Under verifier.mode remote: the row is read after each change until a result is stored. See specs/verifier-pool "Remote verification run: the wait".
      awaitResult: async () => {
        for (;;) {
          // The read and the waiter's registration are one synchronous step: no change is missed between them.
          const cur = this.store.getJob(job.jobId);
          if (!cur || cur.status === 'dropped') throw new JobDroppedError(job.jobId);
          if (this.stopping) throw new VerifierStoppedError(job.jobId);
          if (cur.result !== undefined) return cur.result;
          if (cur.status !== 'checking') throw new JobEndedError(job.jobId, cur.status);
          if (!warned && cur.verifier === undefined && cur.offer !== undefined && this.now() - cur.offer.at >= this.config.leaseTtlMs) {
            warned = true;
            this.log.warn('verify job waits for a verifier', { jobId: job.jobId, taskId: job.taskId, waitedMs: this.now() - cur.offer.at });
          }
          await verifyJobChanged(this, job.jobId);
        }
      },
    });
    const current = this.store.getJob(job.jobId);
    if (!current || current.status === 'dropped' || current.applied) {
      this.log.info('verifier outcome discarded; job no longer live', { jobId: job.jobId });
      return;
    }
    if (outcome.kind === 'published') {
      publishJob(this, job, { publishedSha: outcome.publishedSha, verifiedSha: outcome.verifiedSha, changedFiles: outcome.changedFiles, ...NO_CLAIM, updatedAt: this.now() });
    } else if (outcome.kind === 'requeue') {
      // A refused or unreachable push waits a backoff; refusals up to git.pushRefusalLimit, then the task is blocked. See specs/integration-pipeline "Push failures are classified".
      // The refusal count, the event and the row are one write: a crash in between never charges a refusal twice for one result.
      const retry = this.store.transaction(() => {
        const r = outcome.retry ? recordPushRetry(this.store, job.jobId, outcome.retry, this.config.git, this.now()) : undefined;
        if (r?.blocked && outcome.retry) {
          this.store.updateJob(job.jobId, { status: 'failed', failureKind: PUSH_REFUSED, output: outcome.retry.message, ...NO_CLAIM, updatedAt: this.now() });
          return r;
        }
        this.store.appendEvent({ kind: 'verify.requeued', taskId: job.taskId, launchId: job.launchId, payload: { jobId: job.jobId, ...(outcome.reason ? { reason: outcome.reason } : {}), ...(r && outcome.retry ? { retry: outcome.retry.kind, retryAt: r.state.retryAt, retryInMs: r.delayMs, refusals: r.state.refusals } : {}) } }, this.now());
        this.store.updateJob(job.jobId, { status: 'queued', expectedHead: undefined, rebasedSha: undefined, verifiedSha: undefined, squashSha: undefined, ...NO_CLAIM, updatedAt: this.now() });
        return r;
      });
      if (retry?.blocked && outcome.retry) {
        this.log.error('publication push refused; task blocked', { jobId: job.jobId, taskId: job.taskId, refusals: retry.state.refusals, reason: outcome.retry.message });
        return;
      }
      if (outcome.reason) this.log.warn('verifier job requeued', { jobId: job.jobId, taskId: job.taskId, reason: outcome.reason, ...(retry ? { retryInMs: retry.delayMs } : {}) });
    } else if (outcome.kind === 'failed') {
      this.failVerifierJob(job, startedAt, outcome.reason.kind, outcome.reason.output ?? outcome.reason.message);
    } else if (outcome.kind === 'held') {
      recordHeld(this, job, outcome);
    } else {
      this.store.updateJob(job.jobId, { status: 'conflict', conflictFiles: outcome.files, conflictSince: outcome.since, ...NO_CLAIM, updatedAt: this.now() });
    }
  }

  /**
   * Wait until everything committed so far is durable. A journal that went fatal never resolves `durable()`; this
   * notices and throws StoreFatalError so the caller stops with no outside effect. See specs/integration-pipeline "Durable publishing record".
   */
  waitDurable(): Promise<void> {
    return waitDurable(this.store);
  }

  /** Decide the jobs recovery deferred, now that origin may answer. */
  private async resolveDeferredJobs(): Promise<void> {
    const { decideJobsOnOrigin } = await import('../launch/recovery.js');
    await decideJobsOnOrigin(this, [...this.deferredJobs]);
  }

  /** Tasks published since a base sha, from the job log (order of publication). */
  publishedSince(baseSha: string): Id[] {
    const published = this.store.listJobs({ status: 'published' });
    const idx = published.findIndex((j) => j.publishedSha === baseSha);
    return published.slice(idx + 1).map((j) => j.taskId);
  }

  /** Start the configured prepare command for a launch; false when none is set. See specs/pull-runner "Prepare command". */
  startPrepareCommand(launch: Launch): boolean {
    return startPrepareCommand(this, launch);
  }

  /** Every prepare job has called its runner (or ended without a call). Tests only. */
  async prepareStarted(): Promise<void> {
    await Promise.all([...this.prepareJobs.values()].map((j) => j.started));
  }

  /** Every prepare job has stored its outcome. Tests only. */
  async prepareSettled(): Promise<void> {
    await Promise.all([...this.prepareJobs.values()].map((j) => j.done));
  }

  /** Wait for in-flight verification, then tick, until nothing is in flight. Tests only. */
  async settle(maxTicks = 20): Promise<void> {
    for (let i = 0; i < maxTicks; i++) {
      await this.tick();
      if (this.verifierInFlight) {
        await this.verifierInFlight;
        continue;
      }
      const pending = this.store.listJobs({ applied: false }).filter((j) => j.status !== 'queued' && j.status !== 'checking' && j.status !== 'verified' && j.status !== 'publishing' && j.status !== 'held');
      if (pending.length === 0 && this.store.listJobs({ status: 'queued' }).length === 0) return;
    }
  }

  async start(): Promise<void> {
    // Remote access needs a pull run with origin as the source of truth and no prepare command. See specs/pull-runner "Access modes".
    // The kind and its commit policy in force count, as the mode does.
    const eff = this.effective();
    const accessError = remoteAccessError({ ...this.config, runner: { ...eff.config.runner, kind: eff.kind.value, access: this.config.runner.access } }, this.effectiveMode());
    if (accessError) {
      this.log.error(accessError, { access: this.config.runner.access, mode: this.effectiveMode(), pushIntegration: this.config.git.pushIntegration, prepareCommand: this.config.prepareCommand !== undefined });
      throw new Error(accessError);
    }
    // Remote verification needs remote access. See specs/verifier-pool "Verifier mode: start refusal".
    const verifierError = remoteVerifierError(this.config);
    if (verifierError) {
      this.log.error(verifierError, { mode: this.config.verifier?.mode, access: this.config.runner.access });
      throw new Error(verifierError);
    }
    // See specs/state-backend "Postgres store without push integration".
    const durability = this.config.store && this.config.git ? storeDurabilityWarning(this.config) : undefined;
    if (durability) {
      this.log.warn(durability, { storeKind: this.config.store.kind, pushIntegration: this.config.git.pushIntegration });
      this.store.appendEvent({ kind: 'config.warning', payload: { code: 'postgresWithoutPushIntegration', message: durability } }, this.now());
    }
    holdClaims(this); await this.loadGraph();
    const { recover } = await import('../launch/recovery.js');
    // Cleared before recovery, which starts the prepare command again for a launch it relaunches.
    this.stopping = false;
    await recover(this);
    this.armNoteTimer();
    void this.loop();
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      try {
        await this.tick();
      } catch (err) {
        this.log.error('tick failed', { err: String(err) });
      }
      if (!this.stopping && this.idleExitDue()) {
        const idleMs = this.idleMs();
        this.store.appendEvent({ kind: 'daemon.idleExit', payload: { idleMs } }, this.now());
        this.log.info('idle; exiting', { idleMs, exitAfterMs: this.config.daemon.idleExitMs });
        if (this.requestShutdown) {
          this.requestShutdown('idle', false);
          return;
        }
        this.stopping = true;
        this.clearNoteTimer();
        return;
      }
      await new Promise<void>((resolve) => {
        this.wakeResolve = resolve;
        this.timer = setTimeout(resolve, this.config.tickIntervalMs);
      });
      if (this.timer) clearTimeout(this.timer);
    }
  }

  async stop(opts: { reap?: boolean } = {}): Promise<void> {
    this.stopping = true;
    this.clearNoteTimer();
    this.wake();
    if (this.ticking) await this.ticking;
    // The reap comes before the prepare and verifier waits, so a check in flight cannot use up the shutdown deadline
    // before any launch is signalled. See specs/operator-control "Shutdown: reap before the verifier wait".
    if (opts.reap) await this.reapLive();
    // Prepare commands are aborted and nothing is applied; their rows stay for the next start. See specs/pull-runner "Prepare command and a task that left".
    await stopPrepareJobs(this, this.prepareStopWaitMs);
    // A run that waits for a verifier's result ends at once and records nothing; its row stays for the next start.
    // See specs/verifier-pool "Remote verification and restarts: stop".
    wakeVerifyWaiters(this);
    if (this.verifierInFlight) await this.verifierInFlight;
  }

  /**
   * A reaping shutdown's reap: one runner call for every live launch no worker holds (SIGTERM to all, one grace,
   * SIGKILL), then per launch, in listing order, its usage, its task and its end.
   * See specs/operator-control "Shutdown: launches reaped together".
   */
  private async reapLive(): Promise<void> {
    // the daemon cannot terminate a worker; its lease governs it
    const launches = this.store.listLaunches({ status: 'live' }).filter((l) => !l.worker);
    if (launches.length === 0) return;
    await this.runner.reapAll(launches);
    for (const l of launches) {
      await this.recordUsage(l);
      const e = this.entry(l.taskId);
      if ((e.status.kind === 'running' || e.status.kind === 'waiting') && e.lease?.launchId === l.launchId) {
        if (e.status.kind === 'waiting') {
          this.transition(l.taskId, { kind: 'blocked', reason: { ...e.status.question, answer: e.status.answer } }, 'orchestrator', 'maxWaitOrDead');
        } else {
          this.fail(l.taskId, { kind: 'reaped', message: 'daemon shutdown with --reap' }, 'orchestrator', 'deadOrExpired');
        }
      }
      this.endLaunch(l, 'reaped');
    }
  }
}

/** Write a file through a temporary name and a rename, so a reader sees the old content or the new, never a part. 0600: briefs carry the launch token. */
async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, file);
}

/** A launch row or a runner's read counts as usage through any of cost, turns, duration, or tokens. */
/** `status.cost.usageDiscrepancies` only when there is one, so status without bound launches is unchanged. */
function discrepancyField(d: UsageDiscrepancy[]): { usageDiscrepancies?: UsageDiscrepancy[] } {
  return d.length > 0 ? { usageDiscrepancies: d } : {};
}

function hasUsage(u: Pick<Usage, 'costUsd' | 'turns' | 'durationMs' | 'tokens'>): boolean {
  return u.costUsd !== undefined || u.turns !== undefined || u.durationMs !== undefined || u.tokens !== undefined;
}

const attemptOf = (v: unknown): string | undefined => (typeof v === 'string' && /^[A-Za-z0-9._:-]{8,100}$/.test(v) ? v : undefined);

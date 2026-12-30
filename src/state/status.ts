/**
 * Node status, overlay entries, and leases. See specs/task-lifecycle.
 */
import type { Id } from '../graph/model.js';

export type StatusKind =
  | 'unstarted'
  | 'running'
  | 'waiting'
  | 'submitted'
  | 'done'
  | 'failed'
  | 'blocked'
  | 'cancelled';

export const STATUS_KINDS: readonly StatusKind[] = [
  'unstarted',
  'running',
  'waiting',
  'submitted',
  'done',
  'failed',
  'blocked',
  'cancelled',
];

export type BlockedKind =
  | 'needsDecision'
  | 'needsAccess'
  | 'impossible'
  | 'dependencyCancelled'
  | 'outOfScope'
  | 'insufficientSpec'
  | 'milestoneRejected'
  /** Set by the prerequisite operation only: the task first needs another task or an outside issue. Agents cannot block with it through `block`. */
  | 'needsPrerequisite'
  /** Set by the verifier only: origin refused the publication push git.pushRefusalLimit times. Agents cannot block with it. */
  | 'pushRefused'
  /** Set by the orchestrator only: the prepare command failed prepareFailureLimit times in a row. Agents cannot block with it. */
  | 'prepareFailed'
  /** Set by the orchestrator only: on a remote run the task's runner kind has commit policy daemon. Agents cannot block with it. */
  | 'remoteNeedsAgentCommit';

export const BLOCKED_KINDS: readonly BlockedKind[] = [
  'needsDecision',
  'needsAccess',
  'impossible',
  'dependencyCancelled',
  'outOfScope',
  'insufficientSpec',
  'milestoneRejected',
  'needsPrerequisite',
  'pushRefused',
  'prepareFailed',
  'remoteNeedsAgentCommit',
];

/** What a task found it first needs: another task of the graph, or an issue outside it. */
export type PrerequisiteRef = { kind: 'task'; id: Id } | { kind: 'issue'; ref: string };

/** A question an agent asks while blocking (live or via fallback). */
export interface Question {
  kind: BlockedKind;
  message: string;
  options?: string[];
}

export interface BlockedReason extends Question {
  /** Human answer, present once answered (carried into the next brief). */
  answer?: string;
  /** For insufficientSpec: the missing slots. */
  missing?: string[];
  /** For needsDecision from remediation: the candidate payload overlay. */
  candidate?: Record<string, unknown>;
  /** For milestoneRejected: the reviewer's note. */
  note?: string;
  /** For needsPrerequisite: what the task first needs. */
  prerequisite?: PrerequisiteRef;
  /** For needsPrerequisite: the dependency proposal this block waits on; accepting any other proposal never clears it. */
  proposal?: string;
}

export type FailedKind =
  | 'agentFail'
  | 'exitedWithoutReport'
  | 'leaseExpired'
  | 'checkFailed'
  | 'checkTimeout'
  /** A remote verify job lost its verifier three times (lease expiries and `verifierError` releases). See specs/verifier-pool "Verify lease: cycle cap". */
  | 'verifierLost'
  | 'emptySubmission'
  | 'missingAcceptanceEvidence'
  | 'integrationCapExceeded'
  /** The operator rejected a green job held for modifying or deleting a protected file; the message is their reason. */
  | 'heldRejected'
  | 'reaped'
  | 'malformedReport'
  | 'stuck'
  | 'timeBudget'
  | 'released'
  /** A queued job's sealed commit is missing from a fresh clone. Not charged. See specs/crash-recovery "Startup on a fresh clone". */
  | 'commitLost'
  /** A claimed launch's worktree is missing from a fresh clone. Not charged. */
  | 'worktreeLost';

export interface FailedReason {
  kind: FailedKind;
  message?: string;
  /** Agent fail report body or verifier output. */
  detail?: Record<string, unknown>;
  output?: string;
}

export type Status =
  | { kind: 'unstarted' }
  | { kind: 'running' }
  | { kind: 'waiting'; question: Question; answer?: string; askedAt: number; seq: number }
  | { kind: 'submitted' }
  | { kind: 'done' }
  | { kind: 'failed'; reason: FailedReason }
  | { kind: 'blocked'; reason: BlockedReason }
  | { kind: 'cancelled'; reason: string; releasesDependents: boolean };

export const UNSTARTED: Status = { kind: 'unstarted' };

export interface Lease {
  launchId: string;
  token: string;
  claimedAt: number;
  spawnedAt?: number;
  expiresAt: number;
  baseSha: string;
  graphRev: string;
}

export interface Entry {
  status: Status;
  /** Failure budget. Reset on human unblock/reopen/uncancel. */
  attempts: number;
  /** Rebase conflict counter. Reset with attempts. */
  integrationRetries: number;
  /** Monotone process counter. Never reset. Names branches and worktrees. */
  launches: number;
  /** Kept releases since the task last submitted; bounded by daemon.maxKeptReleases. Absent in rows written before it existed. */
  interruptions?: number;
  lease?: Lease;
  updatedAt: number;
  /** Milestones only. */
  reviewVersion: number;
  integrationSha?: string;
  /** Milestones only: accepted {sha, version}. */
  accepted?: { sha: string; version: number };
  /** Context for the next launch's brief; cleared when the launch goes live. */
  carry?: AttemptContext;
}

export function defaultEntry(now = 0): Entry {
  return {
    status: UNSTARTED,
    attempts: 0,
    integrationRetries: 0,
    launches: 0,
    interruptions: 0,
    updatedAt: now,
    reviewVersion: 0,
  };
}

export type Overlay = ReadonlyMap<Id, Entry>;

export function entryOf(overlay: Overlay, id: Id): Entry {
  return overlay.get(id) ?? defaultEntry();
}

export function statusOf(overlay: Overlay, id: Id): Status {
  return entryOf(overlay, id).status;
}

export const TERMINAL_KINDS: readonly StatusKind[] = ['done', 'cancelled'];

export function isTerminal(status: Status): boolean {
  return status.kind === 'done' || status.kind === 'cancelled';
}

/** "Started" for the reopen guard and reload compatibility. */
export function isStarted(status: Status): boolean {
  return (
    status.kind === 'running' ||
    status.kind === 'waiting' ||
    status.kind === 'submitted' ||
    status.kind === 'done'
  );
}

/** A dependency counts as satisfied when done, or cancelled with release. */
export function isSatisfied(status: Status): boolean {
  return status.kind === 'done' || (status.kind === 'cancelled' && status.releasesDependents);
}

/** Conflict details carried into the next launch's brief. */
export interface ConflictContext {
  files: string[];
  /** Tasks published since this task's base. */
  since: Id[];
  /** Absent when the branch was lost with a previous clone. See specs/crash-recovery "Context naming lost work". */
  previousBranch?: string;
}

/** Why a task is relaunched after reopen, uncancel, or a cascade reset. See specs/agent-protocol "Revision context in the brief". */
export interface RevisionContext {
  cause: 'reopened' | 'upstreamReopened';
  upstream?: Id;
  priorLaunchId: string;
  /** Absent when the branch was lost with a previous clone. See specs/crash-recovery "Context naming lost work". */
  priorBranch?: string;
  priorPublishedSha?: string;
  priorReportSummary?: string;
}

/** Attempt context composed into the next brief, then cleared at launch. */
export interface AttemptContext {
  priorFailure?: FailedReason;
  verifierOutput?: string;
  conflict?: ConflictContext;
  question?: Question;
  answer?: string;
  revision?: RevisionContext;
  /** A kept release handed the launch back with its branch intact. See specs/pull-runner "Release". */
  interrupted?: InterruptedContext;
  /** The branch and sealed commit of a launch whose submission failed verification. See specs/agent-protocol "Failed work in the brief". */
  failedWork?: FailedWorkContext;
  /** Kept work a previous clone held and the current clone lacks: replaces `interrupted`. See specs/crash-recovery "Context naming lost work". */
  lostWork?: LostWorkContext;
}

/** Where a failed submission's work sits: the launch's branch, which holds `sealedSha`, the commit the submission sealed. */
export interface FailedWorkContext {
  priorLaunchId: string;
  priorBranch: string;
  sealedSha: string;
  /** Read from the prior launch's row when a brief is composed, never stored: `git diff baseSha sealedSha` is the sealed work's net change. */
  baseSha?: string;
}

/** The work a failed launch left for its retry, for the failures that sealed real work: a red or timed-out check, missing acceptance evidence, an operator-rejected hold. */
export function failedWorkOf(kind: string, launch: { launchId: string; branch: string } | undefined, sealedSha: string): FailedWorkContext | undefined {
  if (!launch || (kind !== 'checkFailed' && kind !== 'checkTimeout' && kind !== 'missingAcceptanceEvidence' && kind !== 'heldRejected')) return undefined;
  return { priorLaunchId: launch.launchId, priorBranch: launch.branch, sealedSha };
}

/** What remains of an `interrupted` context whose branch or commits were lost with the previous clone. */
export interface LostWorkContext {
  priorLaunchId: string;
  reason: string;
}

/** Context for the launch after a release with keep: where the previous launch's work sits. */
export interface InterruptedContext {
  priorLaunchId: string;
  priorBranch: string;
  headSha: string;
  /** Present when uncommitted changes were committed as a work-in-progress commit. */
  wipCommit?: string;
  reason: string;
  /** Kept releases this task has absorbed since it last submitted. */
  interruptions: number;
}

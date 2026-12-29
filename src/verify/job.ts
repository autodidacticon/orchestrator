/**
 * Verifier backend contract. The real backend (verifier.ts) rebases, checks,
 * squashes, and publishes with compare-and-swap. The fake scripts outcomes.
 */
import type { Id } from '../graph/model.js';
import type { FailedReason } from '../state/status.js';
import type { VerifierJob } from '../state/store.js';

export type VerifierOutcome =
  | { kind: 'published'; publishedSha: string; verifiedSha: string; changedFiles?: string[] }
  | { kind: 'failed'; reason: FailedReason }
  /** The check passed, but the diff modifies or deletes `files` that match `verifier.protectedPaths`: nothing is published until the operator accepts. */
  | { kind: 'held'; files: string[]; head: string; rebasedSha: string; verifiedSha: string; fingerprint: string }
  | { kind: 'conflict'; files: string[]; since: Id[] }
  /**
   * Compare-and-swap or lease lost: the integration head moved. The job goes back to queued. With `retry`, origin
   * refused the push or could not be reached: the job waits a backoff first, and refusals are counted against
   * `git.pushRefusalLimit`. See specs/integration-pipeline "Push failures are classified".
   */
  | { kind: 'requeue'; reason?: string; retry?: { kind: 'refused' | 'unreachable'; message: string } };

export interface VerifierProgress {
  /** Persist intermediate job state (checking, verified, publishing) durably. */
  (patch: Partial<VerifierJob>): void;
}

export interface VerifierContext {
  progress: VerifierProgress;
  /** Report summary for the squash commit message. */
  summary: string;
  /** Tasks published since the job's base, for conflict context. */
  publishedSince: (baseSha: string) => Promise<Id[]>;
  /** Submit report declared no changes. */
  noChanges: boolean;
  /**
   * Resolves when every progress record made so far is durable. Awaited once, between the `publishing` record and
   * the compare-and-swap, so publication never runs ahead of its record. Rejects (and the run stops with no effect)
   * when the store went fatal or the job was dropped while waiting. See specs/integration-pipeline "Durable publishing record".
   */
  durable?: () => Promise<void>;
  /**
   * Under `verifier.mode: remote`: resolves with the result a verifier stored for this job, reading the row after each
   * change. Rejects with `JobDroppedError` when the row is gone or dropped and with `VerifierStoppedError` when the
   * daemon stops. Optional, as `durable` is: the in-process backend never calls it. See specs/verifier-pool
   * "Remote verification run: the wait".
   */
  awaitResult?: () => Promise<NonNullable<VerifierJob['result']>>;
}

/** Thrown by `awaitResult` when the daemon stops while a remote job waits: nothing is recorded and the row stays. */
export class VerifierStoppedError extends Error {
  constructor(public readonly jobId: string) {
    super(`verifier job ${jobId} stopped while it waited for a result`);
    this.name = 'VerifierStoppedError';
  }
}

/**
 * The patch that removes a job's claim fields. Every job write that sets `queued`, `held`, `published`, `failed` or
 * `conflict` spreads it; progress records and drops keep the fields. See specs/verifier-pool
 * "Remote verification outcomes: job fields".
 */
export const NO_CLAIM = { offer: undefined, verifier: undefined, token: undefined, result: undefined } as const satisfies Partial<VerifierJob>;

/** The `failureKind` of a held job the operator rejected. */
export const HELD_REJECTED = 'heldRejected' as const;

/**
 * A job that has ended for good: applied, or `published`, `failed` or `dropped`. Its verify ref, if origin holds one,
 * is no longer read. See specs/verifier-pool "Verify ref: deletion: sweep".
 */
export function verifyJobEnded(job: Pick<VerifierJob, 'status' | 'applied'> | undefined): boolean {
  if (!job) return false;
  return job.applied || job.status === 'published' || job.status === 'failed' || job.status === 'dropped';
}

export interface VerifierBackend {
  run(job: VerifierJob, ctx: VerifierContext): Promise<VerifierOutcome>;
  /** Resolve a job found in `publishing` after a restart by inspecting the integration branch. */
  recoverPublishing?(job: VerifierJob, opts?: { originUnreachable?: boolean }): Promise<'published' | 'requeue'>;
  /** Commits on the integration branch without an Orchestrator-Launch trailer. */
  foreignCommits?(): Promise<string[]>;
  /**
   * Called once a run has ended: `written` when its outcome (or its failure) was written or the job was found no longer
   * live, not when nothing was written because the daemon stops or the store went fatal; `ended` when the job's row,
   * read after the write, has ended (`verifyJobEnded`). See specs/verifier-pool "Verify ref: deletion".
   */
  afterOutcome?(job: VerifierJob, opts: { written: boolean; ended?: boolean }): Promise<void>;
  /**
   * Called at startup recovery once every verifier job is settled: delete each ref under `refs/verify/` on origin whose
   * job `ended` answers true for. Never throws. See specs/verifier-pool "Verify ref: deletion: sweep".
   */
  sweepVerifyRefs?(ended: (jobId: string) => boolean): Promise<void>;
  /**
   * Delete each ref that keeps a held job's verified commit reachable whose job `keep` does not answer true for. A job
   * keeps its ref while it is held, requeued after an accept, or running; the ref goes once the job has ended.
   */
  sweepHeld?(keep: (jobId: string) => boolean | Promise<boolean>): Promise<void>;
  /** Remove temporary verification worktrees left by a crash. Called at recovery. */
  sweepTemp?(): Promise<void>;
}

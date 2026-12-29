/**
 * Jobs held for the operator because their diff modifies or deletes a protected file: recording the hold, the report
 * of what is held, and the operator's accept and reject. See specs/integration-pipeline "Protected paths hold a green job".
 */
import type { Id } from '../graph/model.js';
import type { Store, VerifierJob } from '../state/store.js';
import { HELD_REJECTED, NO_CLAIM, type VerifierOutcome, verifyJobEnded } from '../verify/job.js';
import type { Orchestrator } from './orchestrator.js';

type Result = { ok: true } | { ok: false; reason: string };
type Held = Extract<VerifierOutcome, { kind: 'held' }>;
type Core = Pick<Orchestrator, 'store' | 'now' | 'wake' | 'log' | 'entry'>;

/** One entry per job waiting for an accept, oldest first: what `status.heldForAccept` and the wait digest report. */
export function heldReport(store: Store): Array<{ taskId: Id; jobId: string; files: string[] }> {
  return store.listJobs({ status: 'held', applied: false }).map((j) => ({ taskId: j.taskId, jobId: j.jobId, files: j.held?.files ?? [] }));
}

/** The tasks whose job waits for the operator: a human wait, never verification work a worker should stay for. */
export function heldTaskIds(store: Store): Set<Id> {
  return new Set(heldReport(store).map((h) => h.taskId));
}

/** The report field for held jobs: present only while one waits, so a run with no protected path keeps its status as before. */
export function heldField(store: Store): { heldForAccept?: ReturnType<typeof heldReport> } {
  const held = heldReport(store);
  return held.length ? { heldForAccept: held } : {};
}

/** Record a verifier's `held` outcome. */
export function recordHeld(o: Core, job: VerifierJob, outcome: Held): void {
  // INVARIANT: the held record and its event are one write, so a crash never leaves a held job the operator cannot see.
  o.store.transaction(() => {
    o.store.updateJob(job.jobId, { status: 'held', held: { files: outcome.files, head: outcome.head, rebasedSha: outcome.rebasedSha, fingerprint: outcome.fingerprint }, verifiedSha: outcome.verifiedSha, ...NO_CLAIM, updatedAt: o.now() });
    o.store.appendEvent({ kind: 'verify.held', taskId: job.taskId, launchId: job.launchId, payload: { jobId: job.jobId, files: outcome.files } }, o.now());
  });
  o.log.warn('verifier job held for a protected path', { jobId: job.jobId, taskId: job.taskId, files: outcome.files });
}

/** The task's held job, only while the task still awaits it: a held job of a cancelled or reopened task is stale and decides nothing. */
function heldJobOf(o: Core, taskId: Id): (VerifierJob & { held: NonNullable<VerifierJob['held']> }) | undefined {
  if (o.entry(taskId).status.kind !== 'submitted') return undefined;
  const job = o.store.listJobs({ taskId, status: 'held', applied: false }).at(-1);
  return job?.held ? { ...job, held: job.held } : undefined;
}

const noHeld = (taskId: Id): Result => ({ ok: false, reason: `task ${taskId} has no job held for a protected path` });

/** Put a held job back in the queue as accepted: it publishes when its head is unchanged, else it is rebased and checked again first. */
export function acceptHeld(o: Core, taskId: Id): Result {
  const job = heldJobOf(o, taskId);
  if (!job) return noHeld(taskId);
  o.store.transaction(() => {
    o.store.appendEvent({ kind: 'operator.acceptHeld', taskId, payload: { jobId: job.jobId, files: job.held.files } }, o.now());
    o.store.updateJob(job.jobId, { status: 'queued', held: { ...job.held, accepted: true }, expectedHead: undefined, rebasedSha: undefined, verifiedSha: undefined, squashSha: undefined, ...NO_CLAIM, updatedAt: o.now() });
  });
  o.wake();
  return { ok: true };
}

/** Fail a held job with the operator's reason; the tick fails the task and the retry's brief carries the reason. */
export function rejectHeld(o: Core, taskId: Id, reason: string): Result {
  const job = heldJobOf(o, taskId);
  if (!job) return noHeld(taskId);
  const text = reason.trim();
  if (!text) return { ok: false, reason: 'a reason is required' };
  o.store.transaction(() => {
    o.store.appendEvent({ kind: 'operator.rejectHeld', taskId, payload: { jobId: job.jobId, files: job.held.files, reason: text } }, o.now());
    o.store.updateJob(job.jobId, { status: 'failed', failureKind: HELD_REJECTED, output: text, ...NO_CLAIM, updatedAt: o.now() });
  });
  o.wake();
  return { ok: true };
}

/**
 * The one place a held job's ref is deleted: every ref whose job has ended (published, failed, dropped or applied) or has
 * no row goes, whichever path ended it. A held, queued or running job keeps its ref through every retry.
 */
export async function sweepHeldRefs(o: Pick<Orchestrator, 'store' | 'verifier' | 'log'>): Promise<void> {
  try {
    await o.verifier.sweepHeld?.((jobId) => {
      const job = o.store.getJob(jobId);
      return job !== undefined && !verifyJobEnded(job);
    });
  } catch (err) {
    o.log.warn('held refs could not be swept; the next tick tries again', { err: String(err) });
  }
}

/**
 * Jobs held for the operator because their diff modifies or deletes a protected file: recording the hold, the report
 * of what is held, and the operator's accept and reject. See specs/integration-pipeline "Protected paths hold a green job".
 */
import type { Id } from '../graph/model.js';
import type { Store, VerifierJob } from '../state/store.js';
import { HELD_REJECTED, NO_CLAIM, type VerifierOutcome } from '../verify/job.js';
import type { Orchestrator } from './orchestrator.js';

type Result = { ok: true } | { ok: false; reason: string };
type Held = Extract<VerifierOutcome, { kind: 'held' }>;
type Core = Pick<Orchestrator, 'store' | 'now' | 'wake' | 'log'>;

/** One entry per job waiting for an accept, oldest first: what `status.heldForAccept` and the wait digest report. */
export function heldReport(store: Store): Array<{ taskId: Id; jobId: string; files: string[] }> {
  return store.listJobs({ status: 'held', applied: false }).map((j) => ({ taskId: j.taskId, jobId: j.jobId, files: j.held?.files ?? [] }));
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
    o.store.updateJob(job.jobId, { status: 'held', held: { files: outcome.files, head: outcome.head, rebasedSha: outcome.rebasedSha }, verifiedSha: outcome.verifiedSha, ...NO_CLAIM, updatedAt: o.now() });
    o.store.appendEvent({ kind: 'verify.held', taskId: job.taskId, launchId: job.launchId, payload: { jobId: job.jobId, files: outcome.files } }, o.now());
  });
  o.log.warn('verifier job held for a protected path', { jobId: job.jobId, taskId: job.taskId, files: outcome.files });
}

function heldJobOf(store: Store, taskId: Id): (VerifierJob & { held: NonNullable<VerifierJob['held']> }) | undefined {
  const job = store.listJobs({ taskId, status: 'held', applied: false }).at(-1);
  return job?.held ? { ...job, held: job.held } : undefined;
}

const noHeld = (taskId: Id): Result => ({ ok: false, reason: `task ${taskId} has no job held for a protected path` });

/** Put a held job back in the queue as accepted: it publishes when its head is unchanged, else it is rebased and checked again first. */
export function acceptHeld(o: Core, taskId: Id): Result {
  const job = heldJobOf(o.store, taskId);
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
  const job = heldJobOf(o.store, taskId);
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

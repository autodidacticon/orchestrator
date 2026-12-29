/**
 * Jobs held for the operator because their diff modifies or deletes a protected file: recording the hold, the report
 * of what is held, and the operator's accept and reject. See specs/integration-pipeline "Protected paths hold a green job".
 */
import { randomUUID } from 'node:crypto';
import type { Id } from '../graph/model.js';
import type { VerifierJob } from '../state/store.js';
import { HELD_REJECTED, NO_CLAIM, type VerifierOutcome, verifyJobEnded } from '../verify/job.js';
import type { Orchestrator } from './orchestrator.js';

type Result = { ok: true } | { ok: false; reason: string };
type Held = Extract<VerifierOutcome, { kind: 'held' }>;
type Core = Pick<Orchestrator, 'store' | 'now' | 'wake' | 'log' | 'entry'>;
type Reader = Pick<Orchestrator, 'store' | 'entry'>;

/** The job belongs to the task's current submission: the task awaits verification and the job's launch is its newest. A job of an earlier launch, or of a cancelled task, decides nothing. */
export function currentSubmission(o: Reader, job: Pick<VerifierJob, 'taskId' | 'launchId'>): boolean {
  if (o.entry(job.taskId).status.kind !== 'submitted') return false;
  const newest = o.store.listLaunches({ taskId: job.taskId }).reduce<{ launchNo: number; launchId: string } | undefined>((best, l) => (best && best.launchNo >= l.launchNo ? best : l), undefined);
  return newest?.launchId === job.launchId;
}

/** One entry per job waiting for an accept, oldest first: what `status.heldForAccept` and the wait digest report. */
export function heldReport(o: Reader): Array<{ taskId: Id; jobId: string; holdId: string; files: string[] }> {
  return o.store
    .listJobs({ status: 'held', applied: false })
    .filter((j) => currentSubmission(o, j))
    .map((j) => ({ taskId: j.taskId, jobId: j.jobId, holdId: j.held?.holdId ?? '', files: j.held?.files ?? [] }));
}

/** The tasks whose job waits for the operator: a human wait, never verification work a worker should stay for. */
export function heldTaskIds(o: Reader): Set<Id> {
  return new Set(heldReport(o).map((h) => h.taskId));
}

/** The tasks without a held job: a held task waits for the operator and is not verification work. */
export function withoutHeld(o: Reader, ids: readonly Id[]): Id[] {
  const held = heldTaskIds(o);
  return ids.filter((id) => !held.has(id));
}

/** The report field for held jobs: present only while one waits, so a run with no protected path keeps its status as before. */
export function heldField(o: Reader): { heldForAccept?: ReturnType<typeof heldReport> } {
  const held = heldReport(o);
  return held.length ? { heldForAccept: held } : {};
}

/** Record a verifier's `held` outcome. */
export function recordHeld(o: Core, job: VerifierJob, outcome: Held): void {
  // INVARIANT: a task cancelled or reopened while its check ran has no submission to decide, so its hold is dropped, never offered.
  if (!currentSubmission(o, job)) {
    o.log.info('held outcome discarded; the task no longer awaits verification', { jobId: job.jobId, taskId: job.taskId });
    o.store.updateJob(job.jobId, { status: 'dropped', applied: true, ...NO_CLAIM, updatedAt: o.now() });
    return;
  }
  // INVARIANT: the held record and its event are one write, so a crash never leaves a held job the operator cannot see.
  o.store.transaction(() => {
    o.store.updateJob(job.jobId, { status: 'held', held: { holdId: randomUUID(), files: outcome.files, head: outcome.head, rebasedSha: outcome.rebasedSha, fingerprint: outcome.fingerprint }, verifiedSha: outcome.verifiedSha, ...NO_CLAIM, updatedAt: o.now() });
    o.store.appendEvent({ kind: 'verify.held', taskId: job.taskId, launchId: job.launchId, payload: { jobId: job.jobId, files: outcome.files } }, o.now());
  });
  o.log.warn('verifier job held for a protected path', { jobId: job.jobId, taskId: job.taskId, files: outcome.files });
}

/** The task's held job, only while the task still awaits it: a held job of a cancelled or reopened task is stale and decides nothing. */
function heldJobOf(o: Core, taskId: Id): (VerifierJob & { held: NonNullable<VerifierJob['held']> }) | undefined {
  const job = o.store.listJobs({ taskId, status: 'held', applied: false }).at(-1);
  return job?.held && currentSubmission(o, job) ? { ...job, held: job.held } : undefined;
}

/** The hold a decision names, or why none: a decision applies only to the hold the operator saw, so an answer to an earlier hold of the same task is refused. */
function heldDecision(o: Core, taskId: Id, holdId: string): { job: NonNullable<ReturnType<typeof heldJobOf>> } | { refusal: Result } {
  const job = heldJobOf(o, taskId);
  if (!job) return { refusal: { ok: false, reason: `task ${taskId} has no job held for a protected path` } };
  if (job.held.holdId !== holdId) return { refusal: { ok: false, reason: `hold ${holdId || '(none given)'} is not the hold task ${taskId} now waits on; read heldForAccept in status` } };
  return { job };
}

/** Put a held job back in the queue as accepted: it publishes when its head is unchanged, else it is rebased and checked again first. */
export function acceptHeld(o: Core, taskId: Id, holdId: string): Result {
  const decision = heldDecision(o, taskId, holdId);
  if ('refusal' in decision) return decision.refusal;
  const { job } = decision;
  o.store.transaction(() => {
    o.store.appendEvent({ kind: 'operator.acceptHeld', taskId, payload: { jobId: job.jobId, files: job.held.files } }, o.now());
    o.store.updateJob(job.jobId, { status: 'queued', held: { ...job.held, accepted: true }, expectedHead: undefined, rebasedSha: undefined, verifiedSha: undefined, squashSha: undefined, ...NO_CLAIM, updatedAt: o.now() });
  });
  o.wake();
  return { ok: true };
}

/** Fail a held job with the operator's reason; the tick fails the task and the retry's brief carries the reason. */
export function rejectHeld(o: Core, taskId: Id, holdId: string, reason: string): Result {
  const decision = heldDecision(o, taskId, holdId);
  if ('refusal' in decision) return decision.refusal;
  const { job } = decision;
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
export async function sweepHeldRefs(o: Pick<Orchestrator, 'store' | 'verifier' | 'log' | 'waitDurable'>): Promise<void> {
  const live = (jobId: string) => {
    const job = o.store.getJob(jobId);
    return job !== undefined && !verifyJobEnded(job);
  };
  try {
    // INVARIANT: the ref goes only after the ending it was judged on is durable, and is judged again after that wait; a cancel or reject written while refs were listed never costs the commit before its batch lands.
    await o.verifier.sweepHeld?.(async (jobId) => {
      if (live(jobId)) return true;
      await o.waitDurable();
      return live(jobId);
    });
  } catch (err) {
    o.log.warn('held refs could not be swept; the next tick tries again', { err: String(err) });
  }
}

/**
 * The files a published job changed outside its task's declared scope: recorded with the publication, never a hold.
 * See specs/integration-pipeline "Out-of-scope files".
 */
import type { Id } from '../graph/model.js';
import type { Store, VerifierJob } from '../state/store.js';
import type { Orchestrator } from './orchestrator.js';
import { scopeOf } from './schedule.js';
import { outOfScope } from './scope-match.js';

type Recorder = Pick<Orchestrator, 'store' | 'now' | 'hasGraph' | 'graph'>;

/** Write the job's published row and, when files lie outside its task's scope, their list and one `verify.outOfScope` event: one transaction. */
export function publishJob(o: Recorder, job: VerifierJob, patch: Partial<VerifierJob>): void {
  const files = outOfScope(patch.changedFiles ?? [], o.hasGraph() ? scopeOf(o.graph().nodes.get(job.taskId)) : undefined);
  o.store.transaction(() => {
    o.store.updateJob(job.jobId, { ...patch, status: 'published', ...(files.length ? { outOfScopeFiles: files } : {}) });
    if (files.length) o.store.appendEvent({ kind: 'verify.outOfScope', taskId: job.taskId, launchId: job.launchId, payload: { jobId: job.jobId, files } }, o.now());
  });
}

/** The latest published job of each task that has files outside its scope, in the order their publications were recorded. */
export function outOfScopeReport(store: Store): Array<{ taskId: Id; files: string[] }> {
  const latest = new Map<Id, VerifierJob>();
  for (const j of store.listJobs({ status: 'published' })) latest.set(j.taskId, j);
  if (![...latest.values()].some((j) => j.outOfScopeFiles?.length)) return [];
  const report = new Map<Id, string[]>();
  for (const e of store.listEvents({ kind: 'verify.outOfScope' })) {
    const job = e.taskId ? latest.get(e.taskId) : undefined;
    if (e.taskId && job?.outOfScopeFiles?.length && job.jobId === e.payload?.['jobId']) report.set(e.taskId, job.outOfScopeFiles);
  }
  return [...report].map(([taskId, files]) => ({ taskId, files }));
}

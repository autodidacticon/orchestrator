/** Routes and digest facts of the tracker refresh. See specs/tracker-sync "Tracker refresh on an interval". */
import { z } from 'zod';
import type { ApiServer } from '../agent/server.js';
import type { Orchestrator } from '../loop/orchestrator.js';
import { setTracker, type TrackerRecord, trackerOf } from '../state/store.js';
import { changedIdentities, type IssueObservation, markTrackerAttempt, markTrackerRead, observationSchema, signaturesOf, trackerReadAt, trackerRefreshDue } from '../tracker/index.js';

export const refreshIsDue = (orch: Orchestrator): boolean => trackerRefreshDue(orch.config, orch.store, orch.now());

/** `trackerRefreshMs` tells a session that a refresh can run, so a stall may clear without an answer; it is absent unless the run has a tracker recorded with the root to import again. The rest is present only while a refresh is due, with the recorded tracker, root, import options and observed values. */
export function refreshFacts(orch: Orchestrator): Record<string, unknown> {
  const every = orch.config.tracker.refreshMs;
  if (every <= 0 || !trackerOf(orch.store)?.importRoot) return {};
  return refreshIsDue(orch) ? { trackerRefreshMs: every, trackerRefreshDue: true, trackerReadAt: trackerReadAt(orch.store), trackerImport: trackerOf(orch.store), trackerAcceptedBlockers: acceptedOutsideIssues(orch) } : { trackerRefreshMs: every };
}

/** The outside issues an operator accepted as a task's prerequisite: the host reads them with the rest of a refresh, because the tracker may not link them to the task. `node` is the graph node standing for the issue. */
export function acceptedOutsideIssues(orch: Orchestrator): Array<{ task: string; ref: string; node: string }> {
  return orch.store.listProposals({ status: 'accepted' }).flatMap((p) => (p.kind === 'dependency' && p.edge?.prerequisite.kind === 'issue' && p.nodeId ? [{ task: p.edge.task, ref: p.edge.prerequisite.ref, node: p.nodeId }] : []));
}

/** Why an import was refused: the messages, and the reload codes a session can name. */
export function refusal(orch: Orchestrator, accepted: boolean): { reasons: string[]; reasonCodes: string[] } {
  const rejected = orch.graphRejected();
  return accepted ? { reasons: [], reasonCodes: [] } : { reasons: rejected?.reasons ?? [], reasonCodes: rejected?.codes ?? [] };
}

export function registerTrackerRefreshRoute(server: ApiServer, orch: Orchestrator): void {
  server.addRoute('POST', /^\/v1\/tracker\/refreshed$/, async (_req, body) => {
    const recorded = trackerOf(orch.store);
    if (!recorded) return { status: 409, body: { ok: false, reason: 'no tracker recorded' } };
    if (body['failed'] === true) {
      markTrackerAttempt(orch.store, orch.now());
      return { status: 200, body: { ok: true } };
    }
    const observed = observedOf(body['observed']);
    if (body['observed'] !== undefined && !observed) return { status: 400, body: { ok: false, reason: 'observed must map each tracker identity to its observed fields' } };
    const changed = observed ? changedIdentities(recorded.observed, signaturesOf(observed)) : [];
    if (changed.length) return { status: 200, body: { ok: true, unchanged: false, changed } };
    markTrackerRead(orch.store, orch.now());
    return { status: 200, body: { ok: true, unchanged: true, readAt: trackerReadAt(orch.store) } };
  });
}

const observedSchema = z.record(z.union([z.string(), observationSchema]));

function observedOf(value: unknown): Record<string, string | IssueObservation> | undefined {
  const parsed = observedSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** What an import that names the tracker replaced, so one that fails can put the whole previous record back. */
export interface TrackerWrite {
  observed?: Record<string, string>;
  before?: TrackerRecord;
}

type TrackerInput = Omit<TrackerRecord, 'recordedAt' | 'observed'> & { observed?: Record<string, string | IssueObservation> };

/** Records the tracker an import names, without its `observed` values: those are kept only after the import completes, so an operational failure leaves the previous recipe and checkpoint and the next refresh looks again. */
export function recordTracker(orch: Orchestrator, tracker: TrackerInput): TrackerWrite {
  const { observed, ...fields } = tracker;
  const before = trackerOf(orch.store);
  const rec = { ...fields, ...(before?.observed ? { observed: before.observed } : {}), recordedAt: orch.now() };
  orch.store.transaction(() => {
    setTracker(orch.store, rec);
    orch.store.appendEvent({ kind: 'tracker.recorded', payload: { ...fields, recordedAt: rec.recordedAt } }, orch.now());
  });
  return { observed: observed ? signaturesOf(observed) : undefined, before };
}

/** Runs the graph write. A completed import, accepted or deliberately refused, keeps the new tracker and `observed`; a write that throws, or a graph that could not be read, puts the previous tracker record back whole (or none, for a first import) and restarts the interval only, so the unapplied edit is looked for again. */
export async function settleTracker<T extends { body: unknown }>(orch: Orchestrator, written: TrackerWrite | undefined, write: () => Promise<T>): Promise<T> {
  if (!written) return write();
  const abandon = (): void => {
    orch.store.setKv('tracker', written.before ? JSON.stringify(written.before) : '');
    markTrackerAttempt(orch.store, orch.now());
  };
  let answer: T;
  try {
    answer = await write();
  } catch (err) {
    abandon();
    throw err;
  }
  const codes = (answer.body as { reasonCodes?: string[] }).reasonCodes ?? [];
  const rec = trackerOf(orch.store);
  if (codes.includes('graphReadFailed')) abandon();
  else if (written.observed && rec) setTracker(orch.store, { ...rec, observed: written.observed });
  return answer;
}

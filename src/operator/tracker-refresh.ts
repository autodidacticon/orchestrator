/** Routes and digest facts of the tracker refresh. See specs/tracker-sync "Tracker refresh on an interval". */
import type { ApiServer } from '../agent/server.js';
import type { Orchestrator } from '../loop/orchestrator.js';
import { setTracker, type TrackerRecord, trackerOf } from '../state/store.js';
import { markTrackerAttempt, markTrackerRead, trackerReadAt, trackerRefreshDue } from '../tracker/index.js';

export const refreshIsDue = (orch: Orchestrator): boolean => trackerRefreshDue(orch.config, orch.store, orch.now());

/** `trackerRefreshMs` tells a session that a refresh can run, so a stall may clear without an answer; it is absent unless the run has a tracker recorded with the root to import again. The rest is present only while a refresh is due, with the recorded tracker, root, import options and observed values. */
export function refreshFacts(orch: Orchestrator): Record<string, unknown> {
  const every = orch.config.tracker.refreshMs;
  if (every <= 0 || !trackerOf(orch.store)?.importRoot) return {};
  return refreshIsDue(orch) ? { trackerRefreshMs: every, trackerRefreshDue: true, trackerReadAt: trackerReadAt(orch.store), trackerImport: trackerOf(orch.store) } : { trackerRefreshMs: every };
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
    const observed = observedOf(body['observed']);
    if (body['failed'] === true) markTrackerAttempt(orch.store, orch.now());
    else {
      if (observed) setTracker(orch.store, { ...recorded, observed });
      markTrackerRead(orch.store, orch.now());
    }
    return { status: 200, body: { ok: true, readAt: trackerReadAt(orch.store) } };
  });
}

function observedOf(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  return entries.every(([, v]) => typeof v === 'string') ? (Object.fromEntries(entries) as Record<string, string>) : undefined;
}

/** What an import that names the tracker changed, so a failed import can put the read time back and keep the previous `observed`. */
export interface TrackerWrite {
  observed?: Record<string, string>;
  previousAt?: number;
}

/** Records the tracker an import names, without its `observed` values: those are kept only after the import completes, so an operational failure leaves the previous checkpoint and the next refresh looks again. */
export function recordTracker(orch: Orchestrator, tracker: Omit<TrackerRecord, 'recordedAt'>): TrackerWrite {
  const { observed, ...fields } = tracker;
  const before = trackerOf(orch.store);
  const rec = { ...fields, ...(before?.observed ? { observed: before.observed } : {}), recordedAt: orch.now() };
  orch.store.transaction(() => {
    setTracker(orch.store, rec);
    orch.store.appendEvent({ kind: 'tracker.recorded', payload: { ...fields, recordedAt: rec.recordedAt } }, orch.now());
  });
  return { observed, previousAt: before?.recordedAt };
}

/** Runs the graph write. A completed import, accepted or deliberately refused, keeps the new `observed`; a write that throws, or a graph that could not be read, puts the read time back and restarts the interval only, so the unapplied edit is looked for again. */
export async function settleTracker<T extends { body: unknown }>(orch: Orchestrator, written: TrackerWrite | undefined, write: () => Promise<T>): Promise<T> {
  if (!written) return write();
  const abandon = (): void => {
    const rec = trackerOf(orch.store);
    if (rec && written.previousAt !== undefined) setTracker(orch.store, { ...rec, recordedAt: written.previousAt });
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

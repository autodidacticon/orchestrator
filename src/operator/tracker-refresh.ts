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

/** Records the tracker an import names, without its `observed` values: those are kept only after the import completes, so a graph write that fails leaves the previous checkpoint and the next refresh looks again. */
export function recordTracker(orch: Orchestrator, tracker: Omit<TrackerRecord, 'recordedAt'>): Record<string, string> | undefined {
  const { observed, ...fields } = tracker;
  const previous = trackerOf(orch.store)?.observed;
  const rec = { ...fields, ...(previous ? { observed: previous } : {}), recordedAt: orch.now() };
  orch.store.transaction(() => {
    setTracker(orch.store, rec);
    orch.store.appendEvent({ kind: 'tracker.recorded', payload: { ...fields, recordedAt: rec.recordedAt } }, orch.now());
  });
  return observed;
}

export function checkpointObserved(orch: Orchestrator, observed: Record<string, string> | undefined): void {
  const rec = trackerOf(orch.store);
  if (observed && rec) setTracker(orch.store, { ...rec, observed });
}

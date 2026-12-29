/** Routes and digest facts of the tracker refresh. See specs/tracker-sync "Tracker refresh on an interval". */
import type { ApiServer } from '../agent/server.js';
import type { ApiResponse, Orchestrator } from '../loop/orchestrator.js';
import { trackerOf } from '../state/store.js';
import { markTrackerRead, trackerReadAt, trackerRefreshDue } from '../tracker/index.js';

export const refreshIsDue = (orch: Orchestrator): boolean => trackerRefreshDue(orch.config, orch.store, orch.now());

/** Present only while a refresh is due, so a quiet digest carries nothing for it. */
export function refreshFacts(orch: Orchestrator): Record<string, unknown> {
  return refreshIsDue(orch) ? { trackerRefreshDue: true, trackerReadAt: trackerReadAt(orch.store) } : {};
}

/** An import that names the tracker is a read of it whether or not the reload is accepted, so a refused reload is not retried at the next digest. */
export async function importAsTrackerRead(orch: Orchestrator, hasTracker: boolean, write: () => Promise<ApiResponse>): Promise<ApiResponse> {
  if (hasTracker) markTrackerRead(orch.store, orch.now());
  return write();
}

/** Why an import was refused: the messages, and the reload codes a session can name. */
export function refusal(orch: Orchestrator, accepted: boolean): { reasons: string[]; reasonCodes: string[] } {
  const rejected = orch.graphRejected();
  return accepted ? { reasons: [], reasonCodes: [] } : { reasons: rejected?.reasons ?? [], reasonCodes: rejected?.codes ?? [] };
}

export function registerTrackerRefreshRoute(server: ApiServer, orch: Orchestrator): void {
  server.addRoute('POST', /^\/v1\/tracker\/refreshed$/, async () => {
    if (!trackerOf(orch.store)) return { status: 409, body: { ok: false, reason: 'no tracker recorded' } };
    markTrackerRead(orch.store, orch.now());
    return { status: 200, body: { ok: true, readAt: trackerReadAt(orch.store) } };
  });
}

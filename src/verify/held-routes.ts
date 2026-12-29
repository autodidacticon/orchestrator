import type { ApiServer } from '../agent/server.js';
import type { ApiResponse, Orchestrator } from '../loop/orchestrator.js';
import { acceptHeld, rejectHeld } from '../loop/schedule.js';

/** The task id of a percent-encoded path segment; a malformed escape is the caller's error, not the server's. */
function withTaskId(segment: string, run: (task: string) => ApiResponse): ApiResponse {
  try {
    return run(decodeURIComponent(segment));
  } catch (err) {
    if (err instanceof URIError) return { status: 400, body: { ok: false, reason: 'the task id is not a valid percent-encoded segment' } };
    throw err;
  }
}

const result = (r: { ok: true } | { ok: false; reason: string }): ApiResponse => (r.ok ? { status: 200, body: { ok: true } } : { status: 409, body: { ok: false, reason: r.reason } });

/**
 * The operator's decisions on a green job held for a protected path. See specs/operator-control "Held jobs".
 * INVARIANT: always the credentialed class, never chosen from the current protected-path list, because a hold persisted
 * under an earlier configuration stays decidable after the list is emptied and must still need the operator token.
 */
export function registerHeldRoutes(server: ApiServer, orch: Orchestrator): void {
  const holdOf = (body: Record<string, unknown>) => String(body['hold'] ?? '');
  server.addRoute('POST', /^\/v1\/tasks\/([^/]+)\/accept-held$/, async (_req, body, [id]) => withTaskId(id as string, (task) => result(acceptHeld(orch, task, holdOf(body)))), 'credentialed');
  server.addRoute('POST', /^\/v1\/tasks\/([^/]+)\/reject-held$/, async (_req, body, [id]) => withTaskId(id as string, (task) => result(rejectHeld(orch, task, holdOf(body), String(body['reason'] ?? '')))), 'credentialed');
}

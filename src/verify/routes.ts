/**
 * The verify-job routes a verifier outside the daemon calls. All four are worker routes: with auth on they need the
 * worker token in `Authorization: Bearer` (src/agent/auth.ts). Heartbeat, result and release also read the job token,
 * from the `X-Orch-Job-Token` header. Neither a pause nor the hold after a gap stops them, and none appends an
 * operator event: an idle poll must not grow the event log. See specs/verifier-pool.
 */
import type http from 'node:http';
import type { ApiServer } from '../agent/server.js';
import type { Orchestrator } from '../loop/orchestrator.js';
import { registerHeldRoutes } from './held-routes.js';
import { claimVerifyJob, postVerifyResult, releaseVerifyJob, verifyHeartbeat } from './claims.js';

/** The header that carries a verify job's token. See specs/verifier-pool "Verify job token". */
export const JOB_TOKEN_HEADER = 'x-orch-job-token';

/** The job token of a request; a missing header reads as the empty token, which never authenticates. */
function jobToken(req: http.IncomingMessage): string {
  const h = req.headers[JOB_TOKEN_HEADER];
  return typeof h === 'string' ? h.trim() : '';
}

export function registerVerifyRoutes(server: ApiServer, orch: Orchestrator): void {
  registerHeldRoutes(server, orch);
  server.addRoute('POST', /^\/v1\/verify\/claims$/, async (_req, body) => claimVerifyJob(orch, body), 'worker');
  server.addRoute('POST', /^\/v1\/verify\/([^/]+)\/heartbeat$/, async (req, _body, [id]) => verifyHeartbeat(orch, id as string, jobToken(req)), 'worker');
  server.addRoute('POST', /^\/v1\/verify\/([^/]+)\/result$/, async (req, body, [id]) => postVerifyResult(orch, id as string, jobToken(req), body), 'worker');
  server.addRoute('POST', /^\/v1\/verify\/([^/]+)\/release$/, async (req, body, [id]) => releaseVerifyJob(orch, id as string, jobToken(req), body), 'worker');
}

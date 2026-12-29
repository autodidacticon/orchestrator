/**
 * The API's route classes and their credentials (M6). The daemon reads two static tokens from its environment,
 * supplied from Secrets: `ORCH_OPERATOR_TOKEN` for operator routes and `ORCH_WORKER_TOKEN` for worker routes. Each is
 * sent as `Authorization: Bearer <token>`. Agent routes keep their per-launch bearer and the health probes stay open.
 * With neither token set (laptop mode) every route is open, as before, except the `credentialed` ones (the held-job decisions); with either set, auth is on and a class whose
 * token is unset refuses every request. See specs/operator-control "API authentication".
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';

/**
 * `open`: health probes; `agent`: the launch token is checked by the handler; `operator`, `worker` and `metrics`: a
 * static token. `credentialed` is `operator` that laptop mode does not open: with no operator token configured it refuses every request. `metrics` is the read-only scrape credential of `GET /v1/metrics` and opens no other route.
 */
export type RouteClass = 'open' | 'agent' | 'operator' | 'worker' | 'metrics' | 'credentialed';

export const OPERATOR_TOKEN_VAR = 'ORCH_OPERATOR_TOKEN';
export const WORKER_TOKEN_VAR = 'ORCH_WORKER_TOKEN';
/** The optional read-only scrape token for `GET /v1/metrics`. See specs/cluster-runtime "Demand metrics endpoint". */
export const METRICS_TOKEN_VAR = 'ORCH_METRICS_TOKEN';
/** The credential variables: never passed to an agent or a check command. See specs/agent-protocol "Agent environment". */
export const CREDENTIAL_VARS = [OPERATOR_TOKEN_VAR, WORKER_TOKEN_VAR, METRICS_TOKEN_VAR] as const;

export interface ApiTokens {
  operator?: string;
  worker?: string;
  metrics?: string;
}

/** The tokens from an environment; a blank value counts as unset. */
export function tokensFromEnv(env: NodeJS.ProcessEnv = process.env): ApiTokens {
  const read = (k: string) => env[k]?.trim() || undefined;
  const operator = read(OPERATOR_TOKEN_VAR);
  const worker = read(WORKER_TOKEN_VAR);
  const metrics = read(METRICS_TOKEN_VAR);
  return { ...(operator ? { operator } : {}), ...(worker ? { worker } : {}), ...(metrics ? { metrics } : {}) };
}

/**
 * True when any token is configured: every operator, worker and metrics route then needs a token of a class it
 * accepts. The metrics token alone turns auth on, like either of the other two, so setting a scrape credential never
 * leaves the other routes open.
 */
export function authEnabled(t: ApiTokens): boolean {
  return Boolean(t.operator || t.worker || t.metrics);
}

const digest = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();

/**
 * Compare a presented secret with the expected one in constant time: both are hashed to 32 bytes first, so neither
 * the length nor the content of the expected value leaks through timing. An empty or missing value never matches.
 */
export function secretEquals(presented: string | undefined, expected: string | undefined): boolean {
  if (typeof presented !== 'string' || typeof expected !== 'string' || presented === '' || expected === '') return false;
  return timingSafeEqual(digest(presented), digest(expected));
}

/** The SHA-256 hex of a secret, for storing a secret the daemon later compares with `secretEquals`-like care. */
export function secretHash(secret: string): string {
  return digest(secret).toString('hex');
}

/** Compare a presented secret with a stored `secretHash` in constant time. */
export function secretMatchesHash(presented: string | undefined, hash: string | undefined): boolean {
  if (typeof presented !== 'string' || presented === '' || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return false;
  return timingSafeEqual(digest(presented), Buffer.from(hash, 'hex'));
}

/** The bearer value of a request; a missing or malformed header reads as the empty string. */
export function bearerOf(req: http.IncomingMessage): string {
  const h = req.headers.authorization ?? '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

/**
 * Whether a request may use a route of this class. `open` and `agent` always pass here (an agent route checks its
 * launch token itself). `operator` and `worker` pass when auth is off, else only with the class's own token: the
 * other class's token is refused. `classes` lists every class the route accepts (GET /v1/status takes either token).
 */
export function authorized(req: http.IncomingMessage, classes: readonly RouteClass[], tokens: ApiTokens): boolean {
  if (classes.includes('open') || classes.includes('agent')) return true;
  if (classes.includes('credentialed')) return secretEquals(bearerOf(req), tokens.operator);
  if (!authEnabled(tokens)) return true;
  const presented = bearerOf(req);
  let ok = false;
  // Every listed class is compared, so the time taken does not tell which one matched.
  for (const c of classes) {
    const expected = c === 'operator' ? tokens.operator : c === 'worker' ? tokens.worker : c === 'metrics' ? tokens.metrics : undefined;
    if (secretEquals(presented, expected)) ok = true;
  }
  return ok;
}

/** The worker routes, by path: `/v1/claims` and its read-only `/v1/claims/preview`, a launch's `release` and `usage`, and everything under `/v1/verify/`. */
export function isWorkerRoute(route: string): boolean {
  const p = route.split('?')[0] ?? '';
  return p.startsWith('/v1/dispatch/codex/') || p === '/v1/dispatch/ready' || p === '/v1/claims' || p === '/v1/claims/preview' || /^\/v1\/launches\/[^/]+\/(release|usage)$/.test(p) || p.startsWith('/v1/verify/');
}

/**
 * The headers a client (orchestrator-ctl, the operator MCP server, the lifecycle helpers) sends on a route: the worker
 * token from `ORCH_WORKER_TOKEN` on a worker route, else the operator token from `ORCH_OPERATOR_TOKEN`; nothing when
 * that variable is unset, as in laptop mode.
 */
export function clientAuthHeaders(route: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const t = tokensFromEnv(env);
  const token = isWorkerRoute(route) ? t.worker : t.operator;
  return token ? { authorization: `Bearer ${token}` } : {};
}

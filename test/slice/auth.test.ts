/**
 * API authentication over HTTP (GH-34): route classes, the operator and worker tokens, the open probes, the agent routes'
 * launch token, laptop mode with no token, and one token set alone. See specs/operator-control "API authentication".
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { authorized, clientAuthHeaders, isWorkerRoute, secretEquals, secretHash, secretMatchesHash, tokensFromEnv } from '../../src/agent/auth.js';
import { call as ctlCall } from '../../src/operator/cli.js';
import { OperatorClient } from '../../src/operator/mcp-server.js';
import { makeSlice, single, type SliceHarness } from './harness.js';

const harnesses: SliceHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const OP = 'operator-secret-0123456789';
const WK = 'worker-secret-0123456789';
const GRAPH = single('hang', ', description: d, acceptanceCriteria: [a]');
const pull = { runner: { mode: 'pull' as const, claimWindowMs: 60_000 }, health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 } };

async function slice(tokens?: { operator?: string; worker?: string }): Promise<SliceHarness> {
  const h = await makeSlice({ graph: GRAPH, config: pull, ...(tokens ? { tokens } : {}) });
  harnesses.push(h);
  return h;
}

async function call(h: SliceHarness, method: 'GET' | 'POST' | 'PUT', route: string, bearer?: string, body: Record<string, unknown> = {}) {
  const res = await fetch(`${h.orch.apiBaseUrl}${route}`, {
    method,
    headers: { 'content-type': 'application/json', ...(bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {}) },
    body: method === 'GET' ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const UNAUTH = { status: 401, body: { error: 'unauthorized' } };

/** One route of each kind the classes cover; the worker routes use ids that need not exist, since a 401 comes before the handler. */
const OPERATOR_ROUTES: Array<['GET' | 'POST' | 'PUT', string]> = [
  ['GET', '/v1/config'],
  ['GET', '/v1/events?limit=1'],
  ['POST', '/v1/pause'],
  ['GET', '/v1/proposals'],
  ['GET', '/v1/outbox'],
  ['POST', '/v1/tasks/T1/nudge'],
  ['PUT', '/v1/runner'],
  ['POST', '/v1/attachments/ended'],
  ['POST', '/v1/shutdown'],
];
const WORKER_ROUTES: Array<['GET' | 'POST' | 'PUT', string]> = [
  ['POST', '/v1/claims'],
  ['POST', '/v1/launches/L-none/release'],
  ['POST', '/v1/launches/L-none/usage'],
  ['POST', '/v1/verify/claims'],
  ['POST', '/v1/verify/job-none/heartbeat'],
  ['POST', '/v1/verify/job-none/result'],
  ['POST', '/v1/verify/job-none/release'],
];

describe('API authentication: route classes (GH-34)', () => {
  it('criterion 1: operator routes answer 401 without a token, with a wrong token and with the worker token; the operator token passes', async () => {
    const h = await slice({ operator: OP, worker: WK });
    for (const [method, route] of OPERATOR_ROUTES) {
      for (const bad of [undefined, '', 'wrong', WK, `${OP}x`, OP.slice(0, -1)]) {
        expect(await call(h, method, route, bad), `${method} ${route} with ${String(bad)}`).toEqual(UNAUTH);
      }
    }
    expect(await call(h, 'GET', '/v1/config', OP)).toMatchObject({ status: 200 });
    expect(await call(h, 'POST', '/v1/pause', OP)).toEqual({ status: 200, body: { ok: true, paused: true } });
    expect(await call(h, 'POST', '/v1/resume', OP)).toMatchObject({ status: 200, body: { ok: true, paused: false } });
    expect(await call(h, 'PUT', '/v1/runner', OP, { mode: 'pull' })).toMatchObject({ status: 200, body: { ok: true } });
    // A refused request changed nothing: the run was never paused by the 401s above.
    expect(h.orch.isPaused()).toBe(false);
  });

  it('criteria 1 and 2: worker routes (claims, launch release and usage, /v1/verify/*) answer 401 without a token, with a wrong one and with the operator token; the worker token passes', async () => {
    const h = await slice({ operator: OP, worker: WK });
    for (const [method, route] of WORKER_ROUTES) {
      for (const bad of [undefined, 'wrong', OP, `${WK}x`]) {
        expect(await call(h, method, route, bad), `${method} ${route} with ${String(bad)}`).toEqual(UNAUTH);
      }
    }
    await h.orch.tick();
    const c = await call(h, 'POST', '/v1/claims', WK, { workerId: 'w1' });
    expect(c).toMatchObject({ status: 200, body: { taskId: 'T1' } });
    const launchId = String(c.body['launchId']);
    // A worker route reached with the worker token runs its handler: an unknown verify job is the handler's 401 for its job token,
    // a claim with nothing offered its 404.
    expect(await call(h, 'POST', '/v1/verify/claims', WK, { verifierId: 'v1' })).toEqual({ status: 404, body: { error: 'nothing to verify' } });
    expect(await call(h, 'POST', `/v1/launches/${launchId}/release`, WK, { reason: 'test' })).toMatchObject({ status: 200 });
  });

  it('criterion 2: agent routes keep the per-launch bearer with no class token; health probes stay open; status takes either token', async () => {
    const h = await slice({ operator: OP, worker: WK });
    await h.orch.tick();
    const c = await call(h, 'POST', '/v1/claims', WK, { workerId: 'w1' });
    const launchId = String(c.body['launchId']);
    const token = String(c.body['token']);
    expect(await call(h, 'POST', `/v1/launches/${launchId}/heartbeat`, token, { progress: 'p' })).toMatchObject({ status: 200, body: { ok: true } });
    expect(await call(h, 'GET', `/v1/launches/${launchId}/inbox`, token)).toMatchObject({ status: 200 });
    expect(await call(h, 'POST', `/v1/launches/${launchId}/renew`, token)).toMatchObject({ status: 200 });
    // The class tokens are no launch token.
    for (const bad of [OP, WK, undefined]) expect(await call(h, 'POST', `/v1/launches/${launchId}/heartbeat`, bad, {})).toEqual(UNAUTH);
    for (const route of ['/healthz', '/readyz']) {
      const r = await fetch(`${h.orch.apiBaseUrl}${route}`);
      expect(r.status).toBe(200);
    }
    expect(await call(h, 'GET', '/v1/status')).toEqual(UNAUTH);
    expect(await call(h, 'GET', '/v1/status?probe=1', 'wrong')).toEqual(UNAUTH);
    const byOp = await call(h, 'GET', '/v1/status', OP);
    expect(byOp.status).toBe(200);
    expect((await call(h, 'GET', '/v1/status', WK)).status).toBe(200);
    // The status a worker reads carries no launch token.
    expect(JSON.stringify(byOp.body)).not.toContain(token);
  });

  it('criterion 3: laptop mode, no token configured: every route answers without a credential', async () => {
    const h = await slice();
    expect((await call(h, 'GET', '/v1/status')).status).toBe(200);
    expect((await call(h, 'GET', '/v1/config')).status).toBe(200);
    await h.orch.tick();
    expect(await call(h, 'POST', '/v1/claims', undefined, { workerId: 'w1' })).toMatchObject({ status: 200, body: { taskId: 'T1' } });
    expect(await call(h, 'POST', '/v1/verify/claims', undefined, { verifierId: 'v1' })).toEqual({ status: 404, body: { error: 'nothing to verify' } });
  });

  it('one token set alone turns auth on: the other class refuses every request', async () => {
    const op = await slice({ operator: OP });
    expect((await call(op, 'GET', '/v1/config', OP)).status).toBe(200);
    for (const bearer of [undefined, OP, '']) expect(await call(op, 'POST', '/v1/claims', bearer, { workerId: 'w1' })).toEqual(UNAUTH);
    const wk = await slice({ worker: WK });
    expect((await call(wk, 'POST', '/v1/verify/claims', WK, { verifierId: 'v1' })).status).toBe(404);
    for (const bearer of [undefined, WK, '']) expect(await call(wk, 'GET', '/v1/config', bearer)).toEqual(UNAUTH);
  });
});

describe('API authentication: clients (GH-34)', () => {
  it('criterion 3: the operator MCP client sends the operator token on status and the worker token on claim and release, from its own environment', async () => {
    const h = await slice({ operator: OP, worker: WK });
    await h.orch.tick();
    const client = new OperatorClient({ env: { ORCH_OPERATOR_TOKEN: OP, ORCH_WORKER_TOKEN: WK } });
    // The daemon discovery is not under test: the client is pointed at the slice's server.
    (client as unknown as { url: () => Promise<string> }).url = async () => h.orch.apiBaseUrl!;
    const c = client.at(undefined);
    expect((await c.call('GET', '/v1/status')).status).toBe(200);
    const claim = await c.call('POST', '/v1/claims', { workerId: 'w-mcp' });
    expect(claim).toMatchObject({ status: 200, body: { taskId: 'T1' } });
    expect((await c.call('POST', `/v1/launches/${String(claim.body['launchId'])}/heartbeat`, { progress: 'p' }, 30_000, { authorization: `Bearer ${String(claim.body['token'])}` })).status).toBe(200);
    expect((await c.call('POST', `/v1/launches/${String(claim.body['launchId'])}/release`, { reason: 'r' })).status).toBe(200);
    // Without the variables the same client is refused.
    const bare = new OperatorClient({ env: {} });
    (bare as unknown as { url: () => Promise<string> }).url = async () => h.orch.apiBaseUrl!;
    expect((await bare.at(undefined).call('GET', '/v1/status')).status).toBe(401);
  });

  // GH-40: a kubectl port-forward puts the cluster's daemon on a loopback URL. With ORCH_REMOTE=1 the MCP server's own
  // daemon discovery (not overridden here) uses that URL as is: no attachment, nothing spawned under its ORCH_HOME.
  // See specs/operator-control "Container mode: port-forwarded daemon".
  it('the operator MCP client reaches a loopback ORCH_URL under ORCH_REMOTE=1 with the operator token, registers no attachment, and spawns nothing', async () => {
    const h = await slice({ operator: OP, worker: WK });
    await h.orch.tick();
    const home = mkdtempSync(path.join(tmpdir(), 'orch-pf-home-'));
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'orch-pf-cwd-'));
    try {
      expect(h.orch.apiBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const env = { ORCH_URL: h.orch.apiBaseUrl!, ORCH_REMOTE: '1', ORCH_OPERATOR_TOKEN: OP, ORCH_HOME: home, ORCH_REPO: elsewhere };
      const res = await new OperatorClient({ env }).at(undefined).call('GET', '/v1/status');
      expect(res.status).toBe(200);
      expect(res.body['attachments']).toEqual([]);
      expect(readdirSync(home)).toEqual([]);
      // Without the token the same path is refused, and still nothing is spawned.
      const { ORCH_OPERATOR_TOKEN: _t, ...noToken } = env;
      const refused = await new OperatorClient({ env: noToken }).at(undefined).call('GET', '/v1/status').then((r) => r.status, (e: Error) => e.message);
      expect(String(refused)).toMatch(/401|unauthorized|requires API tokens/);
      expect(readdirSync(home)).toEqual([]);
      // Control: without ORCH_REMOTE the loopback URL is taken as a local daemon's, so the port-forward is ignored and the
      // client looks for a daemon of the current repository instead (the gap ORCH_REMOTE closes).
      const { ORCH_REMOTE: _r, ...local } = env;
      await expect(new OperatorClient({ env: local }).at(undefined).call('GET', '/v1/status')).rejects.toThrow(/no running daemon for/);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('criterion 3: orchestrator-ctl sends ORCH_OPERATOR_TOKEN on operator routes and ORCH_WORKER_TOKEN on worker routes', async () => {
    const h = await slice({ operator: OP, worker: WK });
    await h.orch.tick();
    const saved = { op: process.env['ORCH_OPERATOR_TOKEN'], wk: process.env['ORCH_WORKER_TOKEN'] };
    try {
      delete process.env['ORCH_OPERATOR_TOKEN'];
      delete process.env['ORCH_WORKER_TOKEN'];
      expect((await ctlCall(h.orch.apiBaseUrl!, 'GET', '/v1/status')).status).toBe(401);
      process.env['ORCH_OPERATOR_TOKEN'] = OP;
      process.env['ORCH_WORKER_TOKEN'] = WK;
      expect((await ctlCall(h.orch.apiBaseUrl!, 'GET', '/v1/config')).status).toBe(200);
      expect(await ctlCall(h.orch.apiBaseUrl!, 'POST', '/v1/claims', { workerId: 'w-ctl' })).toMatchObject({ status: 200 });
    } finally {
      for (const [k, v] of [['ORCH_OPERATOR_TOKEN', saved.op], ['ORCH_WORKER_TOKEN', saved.wk]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('a route registered with no class is an operator route', async () => {
    const h = await slice({ operator: OP, worker: WK });
    h.server.addRoute('GET', /^\/v1\/unclassed$/, async () => ({ status: 200, body: { ok: true } }));
    expect(await call(h, 'GET', '/v1/unclassed')).toEqual(UNAUTH);
    expect(await call(h, 'GET', '/v1/unclassed', WK)).toEqual(UNAUTH);
    expect(await call(h, 'GET', '/v1/unclassed', OP)).toEqual({ status: 200, body: { ok: true } });
  });
});

describe('API authentication: helpers (GH-34)', () => {
  it('criterion 5: secretEquals compares in constant time over digests; an empty or missing value never matches', () => {
    expect(secretEquals('abc', 'abc')).toBe(true);
    expect(secretEquals('abc', 'abd')).toBe(false);
    expect(secretEquals('abc', 'abcd')).toBe(false);
    expect(secretEquals('', '')).toBe(false);
    expect(secretEquals(undefined, 'abc')).toBe(false);
    expect(secretEquals('abc', undefined)).toBe(false);
    const hash = secretHash('k'.repeat(32));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(secretMatchesHash('k'.repeat(32), hash)).toBe(true);
    expect(secretMatchesHash('k'.repeat(31), hash)).toBe(false);
    expect(secretMatchesHash('k'.repeat(32), undefined)).toBe(false);
    expect(secretMatchesHash('k'.repeat(32), 'not-hex')).toBe(false);
  });

  it('criterion 3: tokensFromEnv trims and drops blanks; clients send the worker token on worker routes and the operator token elsewhere', () => {
    expect(tokensFromEnv({ ORCH_OPERATOR_TOKEN: ' a ', ORCH_WORKER_TOKEN: '  ' })).toEqual({ operator: 'a' });
    const env = { ORCH_OPERATOR_TOKEN: OP, ORCH_WORKER_TOKEN: WK };
    for (const r of ['/v1/claims', '/v1/launches/L1/release', '/v1/launches/L1/usage', '/v1/verify/claims', '/v1/verify/j/result']) {
      expect(isWorkerRoute(r)).toBe(true);
      expect(clientAuthHeaders(r, env)).toEqual({ authorization: `Bearer ${WK}` });
    }
    for (const r of ['/v1/status', '/v1/status?probe=1', '/v1/config', '/v1/launches/L1/renew', '/v1/tasks/T1/cancel', '/v1/shutdown']) {
      expect(isWorkerRoute(r)).toBe(false);
      expect(clientAuthHeaders(r, env)).toEqual({ authorization: `Bearer ${OP}` });
    }
    expect(clientAuthHeaders('/v1/status', {})).toEqual({});
    expect(clientAuthHeaders('/v1/claims', { ORCH_OPERATOR_TOKEN: OP })).toEqual({});
  });

  it('authorized: open and agent routes always pass here; a route that lists two classes takes either token', () => {
    const req = (bearer?: string) => ({ headers: bearer === undefined ? {} : { authorization: `Bearer ${bearer}` } }) as never;
    const t = { operator: OP, worker: WK };
    expect(authorized(req(), ['open'], t)).toBe(true);
    expect(authorized(req(), ['agent'], t)).toBe(true);
    expect(authorized(req(WK), ['operator', 'worker'], t)).toBe(true);
    expect(authorized(req(OP), ['operator', 'worker'], t)).toBe(true);
    expect(authorized(req('x'), ['operator', 'worker'], t)).toBe(false);
    expect(authorized(req(), ['operator'], {})).toBe(true);
  });
});

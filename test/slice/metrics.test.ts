/**
 * GET /v1/metrics over HTTP (GH-37): the Prometheus text exposition, its auth (operator or the read-only metrics token,
 * never the worker token; the metrics token opens nothing else), no ids or secrets in it, no activity and no event, and
 * the demand gauges across a launch's and a verify job's lifecycle on a remote pull run with a bare origin.
 * See specs/cluster-runtime "Demand metrics endpoint".
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { authorized, tokensFromEnv } from '../../src/agent/auth.js';
import { renderMetrics } from '../../src/operator/metrics.js';
import { isolationEnv, withoutStore } from '../../src/runs/childEnv.js';
import type { Launch } from '../../src/state/store.js';
import { gitIn, makeRepo, makeSlice, single, type SliceHarness } from './harness.js';

const harnesses: SliceHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const OP = 'operator-secret-0123456789';
const WK = 'worker-secret-0123456789';
const MT = 'metrics-secret-0123456789';
const KINDS = ['claude-code', 'codex', 'opencode', 'agy'];

function fixture(): { dir: string; repo: string; bare: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-metrics-'));
  const repo = makeRepo(dir);
  const bare = path.join(dir, 'origin.git');
  gitIn(dir, 'clone', '-q', '--bare', repo, bare);
  return { dir, repo, bare };
}

const health = { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 };
const remoteRun = (bare: string) => ({
  leaseTtlMs: 60_000,
  runner: { mode: 'pull' as const, access: 'remote' as const, claimWindowMs: 60_000 },
  git: { pushIntegration: true, originUrl: bare, fetchIntervalMs: 0 },
  health,
});
const GRAPH = single('hang', ', description: d, acceptanceCriteria: [a]');

async function slice(opts: { tokens?: { operator?: string; worker?: string; metrics?: string }; bare?: { dir: string; repo: string; bare: string } } = {}): Promise<SliceHarness> {
  const f = opts.bare;
  const h = await makeSlice({
    graph: GRAPH,
    ...(f ? { dir: f.dir, repo: f.repo, config: remoteRun(f.bare) } : { config: { runner: { mode: 'pull' as const, claimWindowMs: 60_000 }, health } }),
    ...(opts.tokens ? { tokens: opts.tokens } : {}),
  });
  harnesses.push(h);
  return h;
}

async function scrape(h: SliceHarness, bearer?: string): Promise<{ status: number; type: string | null; text: string }> {
  const res = await fetch(`${h.orch.apiBaseUrl}/v1/metrics`, { headers: bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {} });
  return { status: res.status, type: res.headers.get('content-type'), text: await res.text() };
}

async function post(h: SliceHarness, route: string, body: Record<string, unknown>, bearer?: string, jobToken?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (bearer) headers['authorization'] = `Bearer ${bearer}`;
  if (jobToken) headers['x-orch-job-token'] = jobToken;
  const res = await fetch(`${h.orch.apiBaseUrl}${route}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The samples of an exposition: `name{labels}` (or `name`) to value. */
function samples(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*(?:\{[^}]*\})?) (\S+)$/.exec(line);
    if (!m) throw new Error(`not a sample line: ${JSON.stringify(line)}`);
    out.set(m[1] as string, Number(m[2]));
  }
  return out;
}

/** The value of a metric, summed over the samples whose labels match `filter` (all of them when it is empty). */
function value(text: string, name: string, filter: { runner?: string; access?: string } = {}): number {
  let n = 0;
  let seen = false;
  for (const [key, v] of samples(text)) {
    const m = /^([a-z_]+)(?:\{(.*)\})?$/.exec(key)!;
    if (m[1] !== name) continue;
    seen = true;
    const labels = Object.fromEntries([...(m[2] ?? '').matchAll(/([a-z_]+)="([^"]*)"/g)].map((x) => [x[1], x[2]]));
    if (Object.entries(filter).every(([k, want]) => labels[k] === want)) n += v;
  }
  if (!seen) throw new Error(`no ${name} in the metrics`);
  return n;
}

/** Validate the text exposition format 0.0.4 strictly enough for a Prometheus parser. */
function expectValidExposition(text: string): void {
  expect(text.endsWith('\n')).toBe(true);
  const typed = new Set<string>();
  for (const line of text.trimEnd().split('\n')) {
    if (line.startsWith('# HELP ')) {
      expect(line).toMatch(/^# HELP [a-zA-Z_:][a-zA-Z0-9_:]* \S.*$/);
    } else if (line.startsWith('# TYPE ')) {
      const m = /^# TYPE ([a-zA-Z_:][a-zA-Z0-9_:]*) (gauge|counter|untyped)$/.exec(line);
      expect(m, line).not.toBeNull();
      expect(typed.has(m![1]!), `TYPE repeated for ${m![1]}`).toBe(false);
      typed.add(m![1]!);
    } else {
      const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{([a-zA-Z_][a-zA-Z0-9_]*="[^"\\\n]*")(,[a-zA-Z_][a-zA-Z0-9_]*="[^"\\\n]*")*\})? (-?\d+(\.\d+)?)$/.exec(line);
      expect(m, line).not.toBeNull();
      // Every sample follows its family's TYPE line.
      expect(typed.has(m![1]!), `sample before TYPE: ${line}`).toBe(true);
    }
  }
}

/** The worker's own clone of origin, on the launch branch at its base, with one commit pushed. */
function pushWork(f: { dir: string; bare: string }, launch: Launch): string {
  const clone = path.join(f.dir, `worker-${launch.launchNo}`);
  gitIn(f.dir, 'clone', '-q', f.bare, clone);
  gitIn(clone, 'checkout', '-q', '-b', launch.branch, launch.baseSha);
  writeFileSync(path.join(clone, 'T1.txt'), 'T1\n');
  gitIn(clone, 'add', 'T1.txt');
  gitIn(clone, 'commit', '-q', '-m', 'add T1');
  gitIn(clone, 'push', '-q', 'origin', `HEAD:refs/heads/${launch.branch}`);
  return gitIn(clone, 'rev-parse', 'HEAD');
}

describe('GET /v1/metrics: format and auth (GH-37)', () => {
  it('serves valid Prometheus text 0.0.4 with every family and every runner kind, zeros included, even before a graph has claimable work', async () => {
    const h = await slice();
    const r = await scrape(h);
    expect(r.status).toBe(200);
    expect(r.type).toBe('text/plain; version=0.0.4; charset=utf-8');
    expectValidExposition(r.text);
    for (const name of ['orch_claimable', 'orch_held', 'orch_worker_demand']) {
      for (const k of KINDS) for (const a of ['local', 'remote']) expect(samples(r.text).has(`${name}{runner="${k}",access="${a}"}`), `${name} ${k} ${a}`).toBe(true);
    }
    for (const k of KINDS) expect(samples(r.text).has(`orch_preparing{runner="${k}"}`), `orch_preparing ${k}`).toBe(true);
    for (const name of ['orch_paused', 'orch_verify_queued', 'orch_verify_offered', 'orch_verify_in_flight', 'orch_verifier_demand']) expect(samples(r.text).has(name), name).toBe(true);
    // The only labels are runner (a runner kind) and access (local or remote).
    for (const key of samples(r.text).keys()) expect(key).toMatch(/^orch_[a-z_]+(\{runner="(claude-code|codex|opencode|agy)"(,access="(local|remote)")?\})?$/);
  });

  it('the renderer also writes a full exposition for a run with no graph (all zeros)', () => {
    const zero = { 'claude-code': 0, codex: 0, opencode: 0, agy: 0 };
    const zeroAccess = {
      'claude-code': { local: 0, remote: 0 },
      codex: { local: 0, remote: 0 },
      opencode: { local: 0, remote: 0 },
      agy: { local: 0, remote: 0 },
    };
    const text = renderMetrics({ paused: false, claimable: zeroAccess, held: zeroAccess, preparing: zero, workerDemand: zeroAccess, verifyQueued: 0, verifyOffered: 0, verifyInFlight: 0, verifierDemand: 0 });
    expectValidExposition(text);
    expect([...samples(text).values()].every((v) => v === 0)).toBe(true);
    expect(samples(text).size).toBe(4 * 6 + 4 + 5);
  });

  it('auth on: the operator and metrics tokens pass; no token, a wrong one and the worker token get 401; the metrics token opens no other route', async () => {
    const h = await slice({ tokens: { operator: OP, worker: WK, metrics: MT } });
    expect((await scrape(h, OP)).status).toBe(200);
    expect((await scrape(h, MT)).status).toBe(200);
    for (const bad of [undefined, '', 'wrong', WK, `${MT}x`, MT.slice(0, -1)]) {
      const r = await scrape(h, bad);
      expect(r.status, String(bad)).toBe(401);
      expect(JSON.parse(r.text)).toEqual({ error: 'unauthorized' });
    }
    for (const [method, route] of [['GET', '/v1/status'], ['GET', '/v1/config'], ['GET', '/v1/events?limit=1'], ['POST', '/v1/pause'], ['POST', '/v1/claims'], ['POST', '/v1/verify/claims']] as const) {
      const res = await fetch(`${h.orch.apiBaseUrl}${route}`, { method, headers: { authorization: `Bearer ${MT}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
      expect(res.status, `${method} ${route}`).toBe(401);
    }
    expect(h.orch.isPaused()).toBe(false);
  });

  it('auth on without a metrics token: only the operator token scrapes; the metrics token alone also turns auth on', async () => {
    const h = await slice({ tokens: { operator: OP, worker: WK } });
    expect((await scrape(h)).status).toBe(401);
    expect((await scrape(h, WK)).status).toBe(401);
    expect((await scrape(h, MT)).status).toBe(401);
    expect((await scrape(h, OP)).status).toBe(200);
    // Only ORCH_METRICS_TOKEN set: auth is on, so no operator route is left open.
    const t = tokensFromEnv({ ORCH_METRICS_TOKEN: ` ${MT} ` });
    expect(t).toEqual({ metrics: MT });
    const req = (bearer?: string) => ({ headers: bearer ? { authorization: `Bearer ${bearer}` } : {} }) as never;
    expect(authorized(req(), ['operator'], t)).toBe(false);
    expect(authorized(req(MT), ['operator'], t)).toBe(false);
    expect(authorized(req(MT), ['operator', 'metrics'], t)).toBe(true);
    expect(authorized(req(), ['operator', 'metrics'], {})).toBe(true);
  });

  it('auth off (laptop mode): open; a scrape writes no event and is not activity for the idle exit', async () => {
    const h = await slice();
    const seq = h.store.latestEventSeq();
    const idleBefore = h.orch.idleMs();
    await new Promise((r) => setTimeout(r, 30));
    for (let i = 0; i < 3; i++) expect((await scrape(h)).status).toBe(200);
    expect(h.store.latestEventSeq()).toBe(seq);
    expect(h.orch.idleMs()).toBeGreaterThanOrEqual(idleBefore + 25);
  });

  it('the metrics token is a credential: removed from every child environment', () => {
    expect(isolationEnv('/tmp/x')['ORCH_METRICS_TOKEN']).toBe('');
    expect(withoutStore({ ORCH_METRICS_TOKEN: MT, KEEP: '1' })).toEqual({ KEEP: '1' });
  });
});

describe('GET /v1/metrics: demand across the lifecycle (GH-37)', () => {
  it('claimable, paused, claimed (held), released with and without keep, submitted (queued), offered, verifier-claimed, verifier-released, result posted', async () => {
    const f = fixture();
    const h = await slice({ bare: f, tokens: { operator: OP, worker: WK, metrics: MT } });
    const m = async () => (await scrape(h, MT)).text;
    const tokenFree = (text: string, extra: string[] = []) => {
      for (const secret of [OP, WK, MT, ...extra]) expect(text).not.toContain(secret);
      expect(text).not.toContain('T1');
    };

    // Before the first tick nothing is parked.
    expect(value(await m(), 'orch_worker_demand')).toBe(0);
    await h.orch.tick();
    let t = await m();
    expect(value(t, 'orch_claimable', { runner: 'claude-code', access: 'remote' })).toBe(1);
    expect(value(t, 'orch_claimable', { access: 'local' })).toBe(0);
    expect(value(t, 'orch_claimable', { runner: 'codex' })).toBe(0);
    expect(value(t, 'orch_held')).toBe(0);
    expect(value(t, 'orch_worker_demand', { runner: 'claude-code', access: 'remote' })).toBe(1);

    // Paused: still claimable, but no claim is granted, so no worker demand from it.
    expect((await post(h, '/v1/pause', {}, OP)).status).toBe(200);
    t = await m();
    expect(value(t, 'orch_paused')).toBe(1);
    expect(value(t, 'orch_claimable')).toBe(1);
    expect(value(t, 'orch_worker_demand')).toBe(0);
    expect((await post(h, '/v1/resume', {}, OP)).status).toBe(200);
    expect(value(await m(), 'orch_worker_demand')).toBe(1);

    // Claimed: held, no longer claimable; demand stays one.
    const claim = async () => {
      const c = await post(h, '/v1/claims', { workerId: 'w1', access: 'remote' }, WK);
      expect(c.status, JSON.stringify(c.body)).toBe(200);
      return h.store.getLaunch(String(c.body['launchId']))!;
    };
    let launch = await claim();
    t = await m();
    expect(value(t, 'orch_claimable')).toBe(0);
    expect(value(t, 'orch_held', { runner: 'claude-code', access: 'remote' })).toBe(1);
    expect(value(t, 'orch_worker_demand')).toBe(1);
    tokenFree(t, [launch.launchId, launch.token, 'w1']);

    // Released with keep, then without: the hold ends at once; the task is claimable again after a tick.
    for (const keep of [true, false]) {
      expect((await post(h, `/v1/launches/${launch.launchId}/release`, { reason: 'test', keep }, WK)).status).toBe(200);
      expect(value(await m(), 'orch_held')).toBe(0);
      await h.waitFor(() => h.store.listLaunches({ status: 'claimable' }).length === 1);
      t = await m();
      expect(value(t, 'orch_claimable')).toBe(1);
      expect(value(t, 'orch_worker_demand')).toBe(1);
      launch = await claim();
      expect(value(await m(), 'orch_held')).toBe(1);
    }

    // Completed: the worker pushes and submits; the hold ends and the job is queued, not yet offered. Queued work is
    // already verifier demand, so a pool at zero starts a verifier before the daemon offers the job.
    const tip = pushWork(f, launch);
    const sub = await post(h, `/v1/launches/${launch.launchId}/report`, { kind: 'submit', seq: 1, summary: 's', sealedSha: tip, acceptance: [{ criterion: 'a', evidence: 'e' }] }, launch.token);
    expect(sub.body, JSON.stringify(sub.body)).toMatchObject({ accepted: true });
    t = await m();
    expect(value(t, 'orch_held')).toBe(0);
    expect(value(t, 'orch_claimable')).toBe(0);
    expect(value(t, 'orch_worker_demand')).toBe(0);
    expect(value(t, 'orch_verify_queued')).toBe(1);
    expect(value(t, 'orch_verify_offered')).toBe(0);
    expect(value(t, 'orch_verifier_demand')).toBe(1);

    // Offered (by hand, before any tick, as test/slice/verify-routes.test.ts does): the job moves, demand stays one.
    const [job] = h.store.listJobs({ taskId: 'T1' });
    h.store.updateJob(job!.jobId, { status: 'checking', expectedHead: gitIn(f.bare, 'rev-parse', 'main'), offer: { at: h.orch.now(), checkCommand: 'true' } });
    t = await m();
    expect(value(t, 'orch_verify_queued')).toBe(0);
    expect(value(t, 'orch_verify_offered')).toBe(1);
    expect(value(t, 'orch_verify_in_flight')).toBe(0);
    expect(value(t, 'orch_verifier_demand')).toBe(1);

    // Claimed by a verifier: in flight, still one.
    const vc = await post(h, '/v1/verify/claims', { verifierId: 'v1' }, WK);
    expect(vc.status).toBe(200);
    t = await m();
    expect(value(t, 'orch_verify_offered')).toBe(0);
    expect(value(t, 'orch_verify_in_flight')).toBe(1);
    expect(value(t, 'orch_verifier_demand')).toBe(1);
    tokenFree(t, [String(vc.body['token']), job!.jobId, 'v1']);

    // Verifier released (pod terminating): offered again, so a replacement verifier is still wanted.
    const jobToken = String(vc.body['token']);
    expect((await post(h, `/v1/verify/${job!.jobId}/release`, { reason: 'podTerminating' }, WK, jobToken)).status).toBe(200);
    t = await m();
    expect(value(t, 'orch_verify_offered')).toBe(1);
    expect(value(t, 'orch_verifier_demand')).toBe(1);
    const vc2 = await post(h, '/v1/verify/claims', { verifierId: 'v2' }, WK);
    expect(vc2.status).toBe(200);
    expect(value(await m(), 'orch_verify_in_flight')).toBe(1);

    // Result posted: the verifier's part is done before the daemon applies it.
    const res = await post(h, `/v1/verify/${job!.jobId}/result`, { outcome: 'verified', rebasedSha: tip, output: 'ok' }, WK, String(vc2.body['token']));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    t = await m();
    expect(value(t, 'orch_verify_in_flight')).toBe(0);
    expect(value(t, 'orch_verifier_demand')).toBe(0);
  }, 60_000);

  it('completed: once the job is published and the task done, every demand gauge reads zero', async () => {
    const f = fixture();
    const h = await slice({ bare: f });
    await h.orch.tick();
    const c = await post(h, '/v1/claims', { workerId: 'w1', access: 'remote' });
    expect(c.status).toBe(200);
    const launch = h.store.getLaunch(String(c.body['launchId']))!;
    const tip = pushWork(f, launch);
    const sub = await post(h, `/v1/launches/${launch.launchId}/report`, { kind: 'submit', seq: 1, summary: 's', sealedSha: tip, acceptance: [{ criterion: 'a', evidence: 'e' }] }, launch.token);
    expect(sub.body, JSON.stringify(sub.body)).toMatchObject({ accepted: true });
    expect(value((await scrape(h)).text, 'orch_verify_queued')).toBe(1);
    // The in-process passthrough verifier publishes the queued job at the next ticks.
    await h.waitFor(() => h.orch.status().byStatus.done.includes('T1'), 30_000);
    const t = (await scrape(h)).text;
    for (const name of ['orch_claimable', 'orch_held', 'orch_preparing', 'orch_worker_demand', 'orch_verify_queued', 'orch_verify_offered', 'orch_verify_in_flight', 'orch_verifier_demand']) expect(value(t, name), name).toBe(0);
  }, 60_000);

  it('queue only: each queued job is verifier demand once; a job held for want of a check command is not', async () => {
    const queuedJob = async (h: SliceHarness, f: { dir: string; bare: string }) => {
      await h.orch.tick();
      const c = await post(h, '/v1/claims', { workerId: 'w1', access: 'remote' });
      expect(c.status, JSON.stringify(c.body)).toBe(200);
      const launch = h.store.getLaunch(String(c.body['launchId']))!;
      const tip = pushWork(f, launch);
      expect((await post(h, `/v1/launches/${launch.launchId}/report`, { kind: 'submit', seq: 1, summary: 's', sealedSha: tip, acceptance: [{ criterion: 'a', evidence: 'e' }] }, launch.token)).body).toMatchObject({ accepted: true });
      return h.store.listJobs({ taskId: 'T1' })[0]!;
    };
    // With a check command: one queued job is demand one; a second (written straight to the store) makes two.
    const f1 = fixture();
    const h1 = await slice({ bare: f1 });
    const job = await queuedJob(h1, f1);
    let t = (await scrape(h1)).text;
    expect([value(t, 'orch_verify_queued'), value(t, 'orch_verify_offered'), value(t, 'orch_verify_in_flight'), value(t, 'orch_verifier_demand')]).toEqual([1, 0, 0, 1]);
    h1.store.createJob({ ...job, jobId: `${job.jobId}-b` });
    t = (await scrape(h1)).text;
    expect([value(t, 'orch_verify_queued'), value(t, 'orch_verifier_demand')]).toEqual([2, 2]);

    // Without a check command: the job with commits ahead of its base is held queued and never offered, so it is no
    // demand; a declared no-op (sealed sha equal to its base) is still taken up, so it is.
    const f2 = fixture();
    const h2 = await makeSlice({ graph: GRAPH, dir: f2.dir, repo: f2.repo, config: { ...remoteRun(f2.bare), checkCommand: undefined } });
    harnesses.push(h2);
    expect(h2.orch.effective().config.checkCommand).toBeUndefined();
    const held = await queuedJob(h2, f2);
    t = (await scrape(h2)).text;
    expect([value(t, 'orch_verify_queued'), value(t, 'orch_verifier_demand')]).toEqual([1, 0]);
    h2.store.createJob({ ...held, jobId: `${held.jobId}-noop`, sealedSha: held.baseSha });
    t = (await scrape(h2)).text;
    expect([value(t, 'orch_verify_queued'), value(t, 'orch_verifier_demand')]).toEqual([2, 1]);
  });

  it('local access: a local-access launch is counted under access="local", never as remote demand', async () => {
    const h = await slice();
    await h.orch.tick();
    let t = (await scrape(h)).text;
    expect(value(t, 'orch_claimable', { access: 'local' })).toBe(1);
    expect(value(t, 'orch_worker_demand', { access: 'remote' })).toBe(0);
    const c = await post(h, '/v1/claims', { workerId: 'w1' });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    t = (await scrape(h)).text;
    expect(value(t, 'orch_held', { access: 'local' })).toBe(1);
    expect(value(t, 'orch_worker_demand', { access: 'local' })).toBe(1);
    expect(value(t, 'orch_worker_demand', { access: 'remote' })).toBe(0);
  });

  it('spawn mode: a spawned live launch (no worker) is neither claimable nor held', async () => {
    const h = await makeSlice({ graph: GRAPH, config: { health } });
    harnesses.push(h);
    await h.waitFor(() => h.store.listLaunches({ status: 'live' }).length === 1);
    const t = (await scrape(h)).text;
    expect(value(t, 'orch_claimable')).toBe(0);
    expect(value(t, 'orch_held')).toBe(0);
    expect(value(t, 'orch_worker_demand')).toBe(0);
  });

  it('a failed report ends the hold', async () => {
    const f = fixture();
    const h = await slice({ bare: f });
    await h.orch.tick();
    const c = await post(h, '/v1/claims', { workerId: 'w1', access: 'remote' });
    expect(c.status).toBe(200);
    const launch = h.store.getLaunch(String(c.body['launchId']))!;
    expect(value((await scrape(h)).text, 'orch_held')).toBe(1);
    const r = await post(h, `/v1/launches/${launch.launchId}/report`, { kind: 'fail', seq: 1, summary: 'cannot', why: 'w', tried: 't', whatWouldUnblock: 'u' }, launch.token);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(value((await scrape(h)).text, 'orch_held')).toBe(0);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { markExhausted } from '../../src/limits/index.js';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitIn, makeRepo, makeSlice, type SliceHarness } from './harness.js';

// See specs/scheduling-policy "Provider limit pools": a remote worker's typed provider-limit release is an uncharged outcome only with the launch's ownership proof.

let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const post = async (route: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => {
  const res = await fetch(`${h!.orch.apiBaseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

describe('a claimed remote launch that fails on a provider limit', () => {
  it('is released uncharged and holds its pool only when the release carries the launch token', async () => {
    h = await makeSlice({ graph: `nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }\n`, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000 } } });
    await h.orch.tick();
    const claim = await post('/v1/claims', { workerId: 'w1', taskId: 'T1' });
    expect(claim.status).toBe(200);
    const launchId = String(claim.body['launchId']);
    h.store.setKv(`dispatch.owner.${launchId}`, 'w1');
    const limit = { detail: 'usage limit reached', resetAfterMs: 120_000 };
    const refused = await post(`/v1/launches/${launchId}/release`, { workerId: 'w1', reason: 'limit', limit });
    expect(refused.status).toBe(403);
    expect(h.orch.limitPools()).toEqual([]);
    const accepted = await post(`/v1/launches/${launchId}/release`, { workerId: 'w1', reason: 'limit', limit }, { 'x-orch-launch-token': String(claim.body['token']) });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ limit: { pool: 'claude-code' } });
    expect(h.orch.entry('T1')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    expect(h.orch.limitPools()).toMatchObject([{ name: 'claude-code', held: 1 }]);
  });
});

describe('a first start withheld by a held pool', () => {
  it('returns the context its claim consumed, so the next attempt still sees the prior failure', async () => {
    h = await makeSlice({ graph: `nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }\n`, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000 } } });
    h.store.setEntry('T1', { ...h.orch.entry('T1'), carry: { priorFailure: { kind: 'checkFailed' }, verifierOutput: 'FAIL test_x' } });
    await h.orch.tick();
    const claim = await post('/v1/claims', { workerId: 'w1', taskId: 'T1' });
    expect(claim.status).toBe(200);
    expect(h.orch.entry('T1').carry).toBeUndefined();
    markExhausted(h.store, { name: 'claude-code', resetAt: h.orch.now() + 600_000, reason: 'usage limit reached' }, h.orch.now());
    const begin = await post(`/v1/launches/${claim.body['launchId']}/dispatch-receipt`, { operation: 'begin' }, { authorization: `Bearer ${claim.body['token']}` });
    expect(begin.body).toMatchObject({ action: 'hold' });
    expect(h.orch.entry('T1')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' }, carry: { priorFailure: { kind: 'checkFailed' }, verifierOutput: 'FAIL test_x' } });
  });

  it('an unconfirmed start handed back before any agent ran returns the same context', async () => {
    h = await makeSlice({ graph: `nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }\n`, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000 } } });
    h.store.setEntry('T1', { ...h.orch.entry('T1'), carry: { priorFailure: { kind: 'checkFailed' }, verifierOutput: 'FAIL test_x' } });
    await h.orch.tick();
    const claim = await post('/v1/claims', { workerId: 'w1', taskId: 'T1' });
    const released = await post(`/v1/launches/${claim.body['launchId']}/release`, { workerId: 'w1', reason: 'the daemon did not confirm that the launch may start' });
    expect(released.status).toBe(200);
    expect(h.orch.entry('T1')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' }, carry: { priorFailure: { kind: 'checkFailed' }, verifierOutput: 'FAIL test_x' } });
  });
  it('keeps an already-authorized first start alive when a repeat consumer hands back before starting', async () => {
    h = await makeSlice({ graph: `nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }\n`, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000 } } });
    await h.orch.tick();
    const claim = await post('/v1/claims', { workerId: 'w1', taskId: 'T1' });
    const launchId = String(claim.body['launchId']);
    h.store.setKv(`dispatch.owner.${launchId}`, 'w1');
    const proof = { 'x-orch-launch-token': String(claim.body['token']) };
    const begin = await post(`/v1/launches/${launchId}/dispatch-receipt`, { operation: 'begin' }, { authorization: `Bearer ${claim.body['token']}` });
    expect(begin.body['action']).toBe('spawn');
    const repeat = await post(`/v1/launches/${launchId}/dispatch-receipt`, { operation: 'begin' }, { authorization: `Bearer ${claim.body['token']}` });
    expect(repeat.body['action']).toBe('reconcile');
    const refused = await post(`/v1/launches/${launchId}/release`, { workerId: 'w1', reason: 'unconfirmed', unstarted: true }, proof);
    expect(refused.status).toBe(409);
    expect(refused.body['code']).toBe('startAuthorized');
    expect(h.store.getLaunch(launchId)).toMatchObject({ status: 'live' });
    expect(h.orch.entry('T1').status.kind).toBe('running');
  });

  it('hands back a never-started launch uncharged when no start was authorized', async () => {
    h = await makeSlice({ graph: `nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }\n`, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000 } } });
    await h.orch.tick();
    const claim = await post('/v1/claims', { workerId: 'w1', taskId: 'T1' });
    const launchId = String(claim.body['launchId']);
    h.store.setKv(`dispatch.owner.${launchId}`, 'w1');
    const done = await post(`/v1/launches/${launchId}/release`, { workerId: 'w1', reason: 'unconfirmed', unstarted: true }, { 'x-orch-launch-token': String(claim.body['token']) });
    expect(done.status).toBe(200);
    expect(h.orch.entry('T1')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
  });

  it('lets only the consumer that was granted the start repeat or return it, after its reply was lost', async () => {
    h = await makeSlice({ graph: `nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }\n`, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000 } } });
    await h.orch.tick();
    const claim = await post('/v1/claims', { workerId: 'w1', taskId: 'T1' });
    const launchId = String(claim.body['launchId']);
    h.store.setKv(`dispatch.owner.${launchId}`, 'w1');
    const proof = { 'x-orch-launch-token': String(claim.body['token']) };
    const auth = { authorization: `Bearer ${claim.body['token']}` };
    const first = await post(`/v1/launches/${launchId}/dispatch-receipt`, { operation: 'begin', attempt: 'attempt-one-0001' }, auth);
    expect(first.body['action']).toBe('spawn');
    const again = await post(`/v1/launches/${launchId}/dispatch-receipt`, { operation: 'begin', attempt: 'attempt-one-0001' }, auth);
    expect(again.body['action']).toBe('spawn');
    const other = await post(`/v1/launches/${launchId}/dispatch-receipt`, { operation: 'begin', attempt: 'attempt-two-0002' }, auth);
    expect(other.body['action']).toBe('reconcile');
    const stranger = await post(`/v1/launches/${launchId}/release`, { workerId: 'w1', reason: 'unconfirmed', unstarted: true, attempt: 'attempt-two-0002' }, proof);
    expect(stranger.status).toBe(409);
    expect(h.orch.entry('T1').status.kind).toBe('running');
    const returned = await post(`/v1/launches/${launchId}/release`, { workerId: 'w1', reason: 'unconfirmed', unstarted: true, attempt: 'attempt-one-0001' }, proof);
    expect(returned.status).toBe(200);
    expect(h.orch.entry('T1')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
  });

  it('refuses a handback in the middle of the settlement when a first start is granted meanwhile', async () => {
    h = await makeSlice({ graph: `nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }\n`, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000 } } });
    await h.orch.tick();
    const claim = await post('/v1/claims', { workerId: 'w1', taskId: 'T1' });
    const launchId = String(claim.body['launchId']);
    h.store.setKv(`dispatch.owner.${launchId}`, 'w1');
    const real = h.workspace.fingerprint.bind(h.workspace);
    vi.spyOn(h.workspace, 'fingerprint').mockImplementation(async (l) => {
      const reading = await real(l);
      h!.orch.dispatchReceipt(launchId, String(claim.body['token']), 'begin', undefined);
      return reading;
    });
    const released = await post(`/v1/launches/${launchId}/release`, { workerId: 'w1', reason: 'unconfirmed', unstarted: true }, { 'x-orch-launch-token': String(claim.body['token']) });
    expect(released.status).toBe(409);
    expect(released.body['code']).toBe('startAuthorized');
    expect(h.orch.entry('T1').status.kind).toBe('running');
    vi.restoreAllMocks();
  });

  it('returns an unused grant uncharged even after a heartbeat during the worker\'s setup', async () => {
    h = await makeSlice({ graph: `nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }\n`, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000 } } });
    await h.orch.tick();
    const claim = await post('/v1/claims', { workerId: 'w1', taskId: 'T1' });
    const launchId = String(claim.body['launchId']);
    h.store.setKv(`dispatch.owner.${launchId}`, 'w1');
    h.store.updateLaunch(launchId, { lastSignal: 'heartbeat' } as never);
    await post(`/v1/launches/${launchId}/dispatch-receipt`, { operation: 'begin', attempt: 'attempt-one-0001' }, { authorization: `Bearer ${claim.body['token']}` });
    const returned = await post(`/v1/launches/${launchId}/release`, { workerId: 'w1', reason: 'unconfirmed', unstarted: true, attempt: 'attempt-one-0001' }, { 'x-orch-launch-token': String(claim.body['token']) });
    expect(returned.status).toBe(200);
    expect(h.orch.entry('T1')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
  });
});

describe('a remote-pool claim that fails on a provider limit', () => {
  it('is granted over HTTP, started on its receipt, and released uncharged only with its launch proof, holding the pool', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-limit-remote-')));
    const repo = makeRepo(dir);
    const bare = path.join(dir, 'origin.git');
    gitIn(dir, 'clone', '-q', '--bare', repo, bare);
    h = await makeSlice({
      graph: `nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }\n`,
      dir,
      repo,
      config: {
        leaseTtlMs: 60_000,
        apiBaseUrl: 'http://orchestrator.example:8080',
        runner: { mode: 'pull', access: 'remote', claimWindowMs: 60_000 },
        git: { pushIntegration: true, originUrl: bare, fetchIntervalMs: 0 },
        health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 },
      } as never,
    });
    h.store.setKv('run.destination', JSON.stringify({ value: 'remote-pool', source: 'file' }));
    await h.orch.tick();
    const claim = await post('/v1/claims', { workerId: 'w-remote', access: 'remote', runner: 'claude-code', receiptKey: 'remote-receipt-key-0123456789' });
    expect(claim.status).toBe(200);
    const launchId = String(claim.body['launchId']);
    const proof = { 'x-orch-launch-token': String(claim.body['token']) };
    const begin = await post(`/v1/launches/${launchId}/dispatch-receipt`, { operation: 'begin', attempt: 'attempt-remote-0001' }, { authorization: `Bearer ${claim.body['token']}` });
    expect(begin.body['action']).toBe('spawn');
    expect(claim.body['access']).toBe('remote');
    const limit = { detail: 'usage limit reached', resetAfterMs: 120_000 };
    expect((await post(`/v1/launches/${launchId}/release`, { workerId: 'w-remote', reason: 'limit', limit })).status).toBe(403);
    expect(h.orch.limitPools()).toEqual([]);
    const accepted = await post(`/v1/launches/${launchId}/release`, { workerId: 'w-remote', reason: 'limit', limit }, proof);
    expect(accepted.status).toBe(200);
    expect(h.orch.entry('T1')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    expect(h.orch.limitPools()).toMatchObject([{ name: 'claude-code', held: 1 }]);
  });
});

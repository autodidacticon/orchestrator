import { afterEach, describe, expect, it } from 'vitest';
import type { ConfigInput } from '../../src/config.js';
import type { RunnerFailure } from '../../src/runner/runner.js';
import path from 'node:path';
import { defaultConfig } from '../../src/config.js';
import { markExhausted } from '../../src/limits/index.js';
import { Orchestrator } from '../../src/loop/orchestrator.js';
import { digestOf } from '../../src/operator/routes.js';
import { MultiRunner } from '../../src/runner/multi.js';
import { harnessStore } from '../slice/harness.js';
import { makeHarness, type Harness } from '../loop/harness.js';

// See specs/task-lifecycle "Uncharged providerLimit deaths", specs/scheduling-policy "Provider limit pools",
// specs/operator-control "Status report: limit pools" and specs/operator-mcp "Wait digest: limitPools".

const open: Harness[] = [];
afterEach(() => {
  for (const h of open.splice(0)) h.cleanup();
});

const task = (id: string, extra = '') => `  - { id: ${id}, deps: [], description: d, acceptanceCriteria: [a]${extra ? `, ${extra}` : ''} }`;
const graphOf = (...lines: string[]) => `nodes:\n${lines.join('\n')}`;

function harness(graph: string, config: ConfigInput = {}): Harness {
  const h = makeHarness({ graph, config: { tickIntervalMs: 100, capacity: 1, health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0, baseMovedNotice: true }, budgets: { maxLaunchMs: 0, maxRunCostUsd: 0 }, ...config } });
  open.push(h);
  return h;
}

const limit = (resetAfterMs?: number): RunnerFailure => ({ reason: 'providerLimit', detail: 'Rate limit reached', ...(resetAfterMs !== undefined ? { resetAfterMs } : {}) });

async function dieOnLimit(h: Harness, taskId: string, failure: RunnerFailure = limit(60_000)): Promise<string> {
  const l = h.launchOf(taskId);
  h.runner.failureScript.set(l.launchId, failure);
  h.runner.die(l.launchId);
  await h.orch.tick();
  return l.launchId;
}

describe('a launch that dies on a provider limit', () => {
  it('spends no attempt, however often it happens, and returns the task to unstarted', async () => {
    const h = harness(graphOf(task('A')));
    await h.orch.tick();
    for (let i = 0; i < 5; i++) {
      await dieOnLimit(h, 'A');
      expect(h.orch.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
      h.advance(61_000);
      await h.orch.tick();
    }
    const failed = h.store.listEvents({ kind: 'launch.failed', taskId: 'A' });
    expect(failed).toHaveLength(5);
    expect(failed.every((e) => e.payload?.['charged'] === false && e.payload['reason'] === 'providerLimit' && e.payload['pool'] === 'claude-code')).toBe(true);
    expect(h.orch.entry('A')).toMatchObject({ attempts: 0, launches: 6, status: { kind: 'running' } });
  });

  it('holds the pool until the reset time the log named and then launches again', async () => {
    const h = harness(graphOf(task('A'), task('B')));
    await h.orch.tick();
    const resetAt = h.now.value + 90_000;
    await dieOnLimit(h, 'A', { reason: 'providerLimit', detail: 'usage limit reached', resetAt });
    expect(h.store.listLaunches({ status: 'live' })).toEqual([]);
    h.advance(89_000);
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'live' })).toEqual([]);
    expect(h.orch.entry('B').launches).toBe(0);
    h.advance(2000);
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'live' })).toHaveLength(1);
    expect(h.orch.entry('A').attempts).toBe(0);
  });

  it('holds for limits.defaultResetMs when the log named no reset', async () => {
    const h = harness(graphOf(task('A')), { limits: { defaultResetMs: 5 * 60_000 } });
    await h.orch.tick();
    const at = h.now.value;
    await dieOnLimit(h, 'A', limit());
    expect(h.orch.limitPools()).toMatchObject([{ name: 'claude-code', resetAt: at + 5 * 60_000, held: 1 }]);
  });

  it('holds only the pool that hit the limit: a task of another pool launches during the hold', async () => {
    const h = harness(graphOf(task('A', 'runner: claude-code, model: claude-opus-5-5, effort: high'), task('B', 'runner: codex, model: gpt-6.2-sol, effort: medium')), { capacity: 1, runner: { mode: 'spawn' } });
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'live' }).map((l) => l.taskId)).toEqual(['A']);
    await dieOnLimit(h, 'A');
    expect(h.statusOf('A')).toBe('unstarted');
    expect(h.launchOf('B')).toMatchObject({ model: 'gpt-6.2-sol' });
    expect(h.orch.entry('A').launches).toBe(1);
  });

  it('draws launches from a configured pool that spans runner kinds', async () => {
    const pools = [{ name: 'shared-account', runners: ['claude-code' as const, 'codex' as const] }];
    const h = harness(graphOf(task('A', 'runner: claude-code, model: claude-opus-5-5, effort: high'), task('B', 'runner: codex, model: gpt-6.2-sol, effort: medium')), { capacity: 1, limits: { pools }, runner: { mode: 'spawn' } });
    await h.orch.tick();
    const first = h.store.listLaunches({ status: 'live' })[0]!.taskId;
    await dieOnLimit(h, first);
    expect(h.store.listLaunches({ status: 'live' })).toEqual([]);
    expect(h.orch.limitPools()).toMatchObject([{ name: 'shared-account', held: 2 }]);
  });

  it('is still held after a daemon restart that reopens the store from its file', async () => {
    const h = harness(graphOf(task('A')));
    await h.orch.tick();
    await dieOnLimit(h, 'A', limit(600_000));
    const store = harnessStore(path.join(h.dir, 'store.sqlite'));
    const o2 = new Orchestrator({ store, config: h.orch.config, graphSource: h.source, runner: new MultiRunner(h.runners), workspace: h.workspace, verifier: h.verifier, clock: () => h.now.value });
    await o2.loadGraph();
    await o2.tick();
    expect(o2.entry('A')).toMatchObject({ status: { kind: 'unstarted' }, launches: 1 });
    expect(o2.limitPools()).toMatchObject([{ name: 'claude-code', held: 1 }]);
    expect(o2.quiescent()).toBe(false);
  });

  it('rejects a configured pool named like a runner kind', () => {
    expect(() => defaultConfig({ limits: { pools: [{ name: 'codex', runners: ['claude-code'] }] } })).toThrow(/must not be a runner kind/);
  });
});

describe('a pull worker that releases on a provider limit', () => {
  const pull = { leaseTtlMs: 60_000, runner: { mode: 'pull' as const, claimWindowMs: 60_000 } };
  it('spends no attempt, holds the pool, and the held pool refuses the next claim', async () => {
    const h = harness(graphOf(task('A'), task('B', 'runner: codex, model: gpt-6.2-sol, effort: medium')), { capacity: 2, ...pull });
    await h.orch.tick();
    const c = await h.orch.claim({ workerId: 'w1', taskId: 'A' });
    expect(c.status).toBe(200);
    const at = h.now.value;
    const r = await h.orch.release(String(c.body['launchId']), 'rate limited', { limit: { detail: 'usage limit reached', resetAfterMs: 120_000 } });
    expect(r.status).toBe(200);
    expect(h.orch.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    expect(h.orch.limitPools()).toMatchObject([{ name: 'claude-code', resetAt: at + 120_000 }]);
    expect(h.store.listEvents({ kind: 'launch.failed', taskId: 'A' }).map((e) => e.payload)).toMatchObject([{ reason: 'providerLimit', pool: 'claude-code', charged: false }]);
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId)).not.toContain('A');
    expect((await h.orch.claim({ workerId: 'w2', taskId: 'A' })).status).not.toBe(200);
  });

  it('refuses an exact claim of a parked launch whose pool is exhausted, and serves another pool', async () => {
    const h = harness(graphOf(task('A'), task('B'), task('C', 'runner: codex, model: gpt-6.2-sol, effort: medium')), { capacity: 3, ...pull });
    await h.orch.tick();
    const c = await h.orch.claim({ workerId: 'w1', taskId: 'A' });
    await h.orch.release(String(c.body['launchId']), 'limit', { limit: { resetAfterMs: 600_000 } });
    const held = await h.orch.claim({ workerId: 'w2', taskId: 'B' });
    expect(held.status).toBe(409);
    expect(held.body).toMatchObject({ error: expect.stringContaining('held until pool claude-code resets') });
    expect((await h.orch.claim({ workerId: 'w2' })).body).toMatchObject({ taskId: 'C' });
  });

  it('ignores a release limit that is not an object with a detail or reset', async () => {
    const h = harness(graphOf(task('A')), pull);
    await h.orch.tick();
    const c = await h.orch.claim({ workerId: 'w1', taskId: 'A' });
    await h.orch.release(String(c.body['launchId']), 'busy', { limit: 'oops' });
    expect(h.orch.limitPools()).toEqual([]);
  });

  it('a parked launch of a held pool returns to unstarted and takes no capacity: another pool starts beside it', async () => {
    const h = harness(graphOf(task('A'), task('B', 'runner: codex, model: gpt-6.2-sol, effort: medium')), { capacity: 1, ...pull });
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId)).toEqual(['A']);
    markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 600_000, reason: 'usage limit reached' }, h.now.value);
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId)).toEqual(['B']);
    expect(h.orch.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    expect((await h.orch.claim({ workerId: 'w1' })).body).toMatchObject({ taskId: 'B' });
  });

  it('a held task reenters normal admission at the reset: it waits for the only slot while another pool holds it, and is served once it frees', async () => {
    const h = harness(graphOf(task('A'), task('B', 'runner: codex, model: gpt-6.2-sol, effort: medium')), { capacity: 1, ...pull });
    await h.orch.tick();
    markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 30_000, reason: 'usage limit reached' }, h.now.value);
    await h.orch.tick();
    const b = await h.orch.claim({ workerId: 'w1', taskId: 'B' });
    expect(b.status).toBe(200);
    h.advance(31_000);
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId)).not.toContain('A');
    expect((await h.orch.claim({ workerId: 'w2' })).status).not.toBe(200);
    await h.orch.release(String(b.body['launchId']), 'gave up');
    await h.orch.tick();
    expect((await h.orch.claim({ workerId: 'w2', taskId: 'A' })).status).toBe(200);
  });

  it('a row claimed after the hold sweep took its snapshot is not ended or withheld', async () => {
    const h = harness(graphOf(task('A')), { capacity: 1, ...pull });
    await h.orch.tick();
    const snapshot = h.store.listLaunches({ status: 'claimable' })[0]!;
    const c = await h.orch.claim({ workerId: 'w1', taskId: 'A' });
    markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 600_000, reason: 'usage limit reached' }, h.now.value);
    expect(h.orch.releaseHeldLaunch(snapshot)).toBe(false);
    expect(h.store.getLaunch(String(c.body['launchId']))).toMatchObject({ status: 'live' });
    expect(h.orch.entry('A').status.kind).toBe('running');
  });

  it('a release that records a limit says so in its answer, and one that does not says nothing', async () => {
    const h = harness(graphOf(task('A'), task('B')), { capacity: 2, ...pull });
    await h.orch.tick();
    const a = await h.orch.claim({ workerId: 'w1', taskId: 'A' });
    const plain = await h.orch.release(String(a.body['launchId']), 'busy');
    expect(plain.body).not.toHaveProperty('limit');
    const b = await h.orch.claim({ workerId: 'w1', taskId: 'B' });
    const limited = await h.orch.release(String(b.body['launchId']), 'limit', { limit: { detail: 'usage limit reached', resetAfterMs: 60_000 } });
    expect(limited.body).toMatchObject({ limit: { pool: 'claude-code', resetAt: h.now.value + 60_000 } });
  });

  it('a parked launch of a held pool is pending, not claimable, in the preview and status even before the sweep runs', async () => {
    const h = harness(graphOf(task('A')), { capacity: 1, ...pull });
    await h.orch.tick();
    markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 30_000, reason: 'usage limit reached' }, h.now.value);
    const preview = await h.orch.previewClaims({ workerId: 'w1' });
    expect(preview.body).toMatchObject({ verdict: 'standby', counts: { claimable: 0, preparing: 1 } });
    expect(h.orch.status().workByKind['claude-code']).toMatchObject({ verdict: 'standby' });
  });

  it('a pull worker that asks to begin after its claim is told to hold when the pool ran out meanwhile, and to spawn otherwise', async () => {
    const h = harness(graphOf(task('A'), task('B', 'runner: codex, model: gpt-6.2-sol, effort: medium')), { capacity: 2, ...pull });
    await h.orch.tick();
    const a = await h.orch.claim({ workerId: 'w1', taskId: 'A' });
    const b = await h.orch.claim({ workerId: 'w2', taskId: 'B' });
    markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 600_000, reason: 'usage limit reached' }, h.now.value);
    expect(h.orch.dispatchReceipt(String(b.body['launchId']), String(b.body['token']), 'begin', undefined).body).toMatchObject({ action: 'spawn' });
    const launchId = String(a.body['launchId']);
    expect(h.orch.dispatchReceipt(launchId, String(a.body['token']), 'begin', undefined).body).toMatchObject({ action: 'hold' });
    expect(h.store.getLaunch(launchId)).toMatchObject({ status: 'ended', endReason: 'poolExhausted' });
    expect(h.orch.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    expect(h.orch.dispatchReceipt(launchId, String(a.body['token']), 'begin', undefined).body).toMatchObject({ action: 'hold' });
  });

  it('overlapping-scope tasks admitted before the hold return to admission together and the second is served only once the first is done', async () => {
    const scoped = (id: string) => `  - { id: ${id}, deps: [], description: d, acceptanceCriteria: [a], scope: ['src/shared/**'] }`;
    const h = harness(graphOf(scoped('A'), scoped('B')), { capacity: 2, ...pull });
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId)).toEqual(['A']);
    markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 30_000, reason: 'usage limit reached' }, h.now.value);
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'claimable' })).toEqual([]);
    expect(h.orch.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    h.advance(31_000);
    await h.orch.tick();
    const parked = h.store.listLaunches({ status: 'claimable' });
    expect(parked).toHaveLength(1);
    const first = parked[0]!.taskId;
    const second = first === 'A' ? 'B' : 'A';
    const c = await h.orch.claim({ workerId: 'w1', taskId: first });
    expect(c.status).toBe(200);
    await h.orch.tick();
    expect(h.orch.entry(second)).toMatchObject({ launches: 0, status: { kind: 'unstarted' } });
    await h.orch.release(String(c.body['launchId']), 'done for now');
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'claimable' })).toHaveLength(1);
  });

  it('keeps a held task pending in the claims preview and status, not idle', async () => {
    const h = harness(graphOf(task('A')), { capacity: 1, ...pull });
    await h.orch.tick();
    markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 30_000, reason: 'usage limit reached' }, h.now.value);
    await h.orch.tick();
    const preview = await h.orch.previewClaims({ workerId: 'w1' });
    expect(preview.body['verdict']).toBe('standby');
    expect(h.orch.status().workByKind['claude-code']?.verdict).toBe('standby');
  });
});

describe('status and wait digest', () => {
  it('name the pool, its reset time and the tasks it holds, and drop it after the reset', async () => {
    const h = harness(graphOf(task('A'), task('B')));
    await h.orch.tick();
    const at = h.now.value;
    await dieOnLimit(h, 'A', limit(60_000));
    expect(h.orch.status().limitPools).toEqual([{ name: 'claude-code', resetAt: at + 60_000, reason: 'Rate limit reached', launchId: expect.any(String), held: 2 }]);
    expect(digestOf(h.orch)['limitPools']).toEqual([{ name: 'claude-code', resetAt: at + 60_000, held: 2 }]);
    h.advance(61_000);
    expect(h.orch.status().limitPools).toEqual([]);
    expect(digestOf(h.orch)['limitPools']).toEqual([]);
  });
});

describe('any other death', () => {
  it('stays charged and holds no pool', async () => {
    const h = harness(graphOf(task('A')));
    await h.orch.tick();
    const l = h.launchOf('A');
    h.runner.failureScript.set(l.launchId, { reason: 'exitBeforeTurn' });
    h.runner.die(l.launchId);
    await h.orch.tick();
    expect(h.orch.entry('A').attempts).toBe(1);
    expect(h.orch.limitPools()).toEqual([]);
  });
});

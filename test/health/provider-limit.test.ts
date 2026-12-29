import { afterEach, describe, expect, it } from 'vitest';
import type { ConfigInput } from '../../src/config.js';
import type { RunnerFailure } from '../../src/runner/runner.js';
import { digestOf } from '../../src/operator/routes.js';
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

  it('holds only the pool that hit the limit', async () => {
    const h = harness(graphOf(task('A', 'runner: claude-code, model: claude-opus-5-5, effort: high'), task('B', 'runner: codex, model: gpt-6.2-sol, effort: medium')), { capacity: 2, runner: { mode: 'spawn' } });
    await h.orch.tick();
    await dieOnLimit(h, 'A');
    expect(h.statusOf('A')).toBe('unstarted');
    expect(h.launchOf('B')).toMatchObject({ model: 'gpt-6.2-sol' });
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

  it('is still held after a daemon restart over the same store', async () => {
    const h = harness(graphOf(task('A')));
    await h.orch.tick();
    await dieOnLimit(h, 'A', limit(600_000));
    const { Orchestrator } = await import('../../src/loop/orchestrator.js');
    const o2 = new Orchestrator({ store: h.store, config: h.orch.config, graphSource: h.source, runner: h.orch.runner, workspace: h.workspace, verifier: h.verifier, clock: () => h.now.value });
    await o2.loadGraph();
    await o2.tick();
    expect(o2.entry('A')).toMatchObject({ status: { kind: 'unstarted' }, launches: 1 });
    expect(o2.quiescent()).toBe(false);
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

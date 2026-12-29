import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConfigInput } from '../../src/config.js';
import { prepareLaunch, spawnLaunch } from '../../src/launch/launch.js';
import { digestOf } from '../../src/operator/routes.js';
import { recover } from '../../src/launch/recovery.js';
import { markExhausted } from '../../src/limits/index.js';
import { Orchestrator } from '../../src/loop/orchestrator.js';
import { StartRefused } from '../../src/runner/runner.js';
import { MultiRunner } from '../../src/runner/multi.js';
import { harnessStore } from '../slice/harness.js';
import { makeHarness, type Harness } from '../loop/harness.js';

// See specs/scheduling-policy "Exhausted pool holds new launches" and specs/crash-recovery "Recovery relaunch waits for a held pool".

const open: Harness[] = [];
afterEach(() => {
  for (const h of open.splice(0)) h.cleanup();
});

const task = (id: string) => `  - { id: ${id}, deps: [], description: d, acceptanceCriteria: [a] }`;
const graphOf = (...lines: string[]) => `nodes:\n${lines.join('\n')}`;

function harness(graph: string, config: ConfigInput = {}): Harness {
  const h = makeHarness({ graph, config: { tickIntervalMs: 100, capacity: 1, health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0, baseMovedNotice: true }, budgets: { maxLaunchMs: 0, maxRunCostUsd: 0 }, ...config } });
  open.push(h);
  return h;
}

describe('the final start boundary', () => {
  it('a launch prepared before the pool ran out is ended at spawn and its task returns to unstarted, then readmitted after the reset', async () => {
    const h = harness(graphOf(task('A')));
    await h.orch.loadGraph();
    const launch = await prepareLaunch(h.orch, 'A');
    const resetAt = h.now.value + 120_000;
    markExhausted(h.store, { name: 'claude-code', resetAt, reason: 'usage limit reached' }, h.now.value);
    const after = await spawnLaunch(h.orch, launch);
    expect(after).toMatchObject({ status: 'ended', endReason: 'poolExhausted' });
    expect(h.orch.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    expect(h.store.listLaunches({ status: 'live' })).toEqual([]);
    h.advance(121_000);
    await h.orch.tick();
    expect(h.orch.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'running' } });
    expect(h.store.listLaunches({ status: 'live' })).toHaveLength(1);
  });

  it('a refusal at the process boundary stays uncharged even when the hold expired while the runner was refusing', async () => {
    const h = harness(graphOf(task('A')));
    await h.orch.loadGraph();
    const launch = await prepareLaunch(h.orch, 'A');
    h.runner.spawn = async () => {
      markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 1000, reason: 'usage limit reached' }, h.now.value);
      h.advance(2000);
      throw new StartRefused('held');
    };
    const after = await spawnLaunch(h.orch, launch);
    expect(after).toMatchObject({ status: 'ended', endReason: 'poolExhausted' });
    expect(h.orch.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
  });

  it('a refused start whose worktree cannot be removed leaves the removal queued for the daemon to retry', async () => {
    const h = harness(graphOf(task('A')));
    await h.orch.loadGraph();
    const launch = await prepareLaunch(h.orch, 'A');
    markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 120_000, reason: 'usage limit reached' }, h.now.value);
    h.workspace.remove = async () => false;
    const after = await spawnLaunch(h.orch, launch);
    expect(after).toMatchObject({ status: 'ended', endReason: 'poolExhausted' });
    expect([...h.orch.pendingRemovals]).toEqual([launch.launchId]);
  });

  it('a pool that runs out while the launch row is being made durable still ends the launch before any process starts', async () => {
    const h = harness(graphOf(task('A')));
    await h.orch.loadGraph();
    const launch = await prepareLaunch(h.orch, 'A');
    const durable = h.store.durable.bind(h.store);
    h.store.durable = async () => {
      markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 120_000, reason: 'usage limit reached' }, h.now.value);
      await durable();
    };
    const after = await spawnLaunch(h.orch, launch);
    expect(after).toMatchObject({ status: 'ended', endReason: 'poolExhausted' });
    expect(h.orch.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    expect(h.store.listLaunches({ status: 'live' })).toEqual([]);
  });
});

describe('recovery with an exhausted pool', () => {
  async function crashedMidSpawn(): Promise<{ h: Harness; launchId: string; reopen: () => Promise<Orchestrator> }> {
    const h = harness(graphOf(task('A')));
    await h.orch.tick();
    const l = h.launchOf('A');
    h.store.updateLaunch(l.launchId, { status: 'launching', pid: undefined });
    markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 300_000, reason: 'usage limit reached' }, h.now.value);
    const reopen = async (): Promise<Orchestrator> => {
      const o = new Orchestrator({ store: harnessStore(path.join(h.dir, 'store.sqlite')), config: h.orch.config, graphSource: h.source, runner: new MultiRunner(h.runners), workspace: h.workspace, verifier: h.verifier, clock: () => h.now.value });
      await o.loadGraph();
      await recover(o);
      return o;
    };
    return { h, launchId: l.launchId, reopen };
  }

  it('does not relaunch a same-attempt launch interrupted mid-spawn while its pool is held, and recovering twice changes nothing more', async () => {
    const { h, launchId, reopen } = await crashedMidSpawn();
    const o = await reopen();
    expect(h.store.getLaunch(launchId)).toMatchObject({ status: 'revoked' });
    expect(o.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    expect(o.store.listLaunches({ status: ['preparing', 'launching', 'live'] })).toEqual([]);
    expect(o.store.listLaunches({ taskId: 'A' })).toHaveLength(1);
    const events = o.store.latestEventSeq();
    const again = await reopen();
    expect(again.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    expect(again.store.latestEventSeq()).toBe(events);
    h.advance(301_000);
    await again.tick();
    expect(again.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'running' } });
  });

  it('relaunches the same attempt when its pool is not held', async () => {
    const { h, launchId, reopen } = await crashedMidSpawn();
    h.advance(301_000);
    const o = await reopen();
    expect(h.store.getLaunch(launchId)).toMatchObject({ status: 'revoked' });
    expect(o.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'running' } });
    expect(o.store.listLaunches({ status: ['preparing', 'launching', 'live'] })).toHaveLength(1);
  });
});

describe('recovery of a parked launch on an exhausted pool', () => {
  it('settles it uncharged without preparing a lost worktree again, and admission serves it after the reset', async () => {
    const h = harness(graphOf(task('A')), { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000 } });
    await h.orch.tick();
    const parked = h.store.listLaunches({ status: 'claimable' })[0]!;
    markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 300_000, reason: 'usage limit reached' }, h.now.value);
    const prepared: string[] = [];
    h.workspace.exists = async () => false;
    const prepare = h.workspace.prepare.bind(h.workspace);
    h.workspace.prepare = async (...a: Parameters<typeof prepare>) => (prepared.push(a[0].launchId), prepare(...a));
    const o = new Orchestrator({ store: harnessStore(path.join(h.dir, 'store.sqlite')), config: h.orch.config, graphSource: h.source, runner: new MultiRunner(h.runners), workspace: h.workspace, verifier: h.verifier, clock: () => h.now.value });
    await o.loadGraph();
    await recover(o);
    expect(prepared).toEqual([]);
    expect(h.store.getLaunch(parked.launchId)).toMatchObject({ status: 'ended', endReason: 'poolExhausted' });
    expect(o.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    h.advance(301_000);
    await o.tick();
    expect(o.store.listLaunches({ status: 'claimable' })).toHaveLength(1);
  });
});

describe('recovery that crashes after the relaunch decision', () => {
  it('leaves the interrupted row recoverable, and the next recovery releases it uncharged', async () => {
    const h = harness(graphOf(task('A')));
    await h.orch.tick();
    const l = h.launchOf('A');
    h.store.updateLaunch(l.launchId, { status: 'launching', pid: undefined });
    markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 300_000, reason: 'usage limit reached' }, h.now.value);
    const reopen = async (): Promise<Orchestrator> => {
      const o = new Orchestrator({ store: harnessStore(path.join(h.dir, 'store.sqlite')), config: h.orch.config, graphSource: h.source, runner: new MultiRunner(h.runners), workspace: h.workspace, verifier: h.verifier, clock: () => h.now.value });
      await o.loadGraph();
      return o;
    };
    const first = await reopen();
    const remove = h.workspace.remove.bind(h.workspace);
    h.workspace.remove = async () => {
      h.workspace.remove = remove;
      throw new Error('crash while removing the worktree');
    };
    await expect(recover(first)).rejects.toThrow('crash');
    expect(h.store.getLaunch(l.launchId)).toMatchObject({ status: 'launching' });
    const second = await reopen();
    await recover(second);
    expect(h.store.getLaunch(l.launchId)).toMatchObject({ status: 'revoked' });
    expect(second.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
  });
});

describe('recovery relaunch of an unheld pool that is interrupted before its replacement exists', () => {
  it('keeps the interrupted row for the next recovery, which replaces it in one step', async () => {
    const h = harness(graphOf(task('A')));
    await h.orch.tick();
    const l = h.launchOf('A');
    h.store.updateLaunch(l.launchId, { status: 'launching', pid: undefined });
    const reopen = async (): Promise<Orchestrator> => {
      const o = new Orchestrator({ store: harnessStore(path.join(h.dir, 'store.sqlite')), config: h.orch.config, graphSource: h.source, runner: new MultiRunner(h.runners), workspace: h.workspace, verifier: h.verifier, clock: () => h.now.value });
      await o.loadGraph();
      return o;
    };
    const head = h.workspace.integrationHead.bind(h.workspace);
    h.workspace.integrationHead = async () => {
      throw new Error('crash while reading the integration head');
    };
    await expect(recover(await reopen())).rejects.toThrow('crash');
    h.workspace.integrationHead = head;
    expect(h.store.getLaunch(l.launchId)).toMatchObject({ status: 'launching' });
    const second = await reopen();
    await recover(second);
    expect(h.store.getLaunch(l.launchId)).toMatchObject({ status: 'revoked' });
    expect(second.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'running' } });
    expect(second.store.listLaunches({ status: ['preparing', 'launching', 'live'] })).toHaveLength(1);
  });
});

describe('recovery that finds the limit on a live death', () => {
  it('records the hold before a parked row on the same pool is rebuilt, so it is settled uncharged instead of prepared', async () => {
    const h = harness(graphOf(task('A'), task('B')), { capacity: 2 });
    await h.orch.tick();
    const a = h.launchOf('A');
    const b = h.launchOf('B');
    h.store.updateLaunch(b.launchId, { status: 'claimable', claimableAt: h.now.value });
    h.runner.failureScript.set(a.launchId, { reason: 'providerLimit', detail: 'Rate limit reached', resetAfterMs: 120_000 });
    h.runner.die(a.launchId);
    const prepared: string[] = [];
    h.workspace.exists = async () => false;
    const prepare = h.workspace.prepare.bind(h.workspace);
    h.workspace.prepare = async (...x: Parameters<typeof prepare>) => (prepared.push(x[0].launchId), prepare(...x));
    const o = new Orchestrator({ store: harnessStore(path.join(h.dir, 'store.sqlite')), config: h.orch.config, graphSource: h.source, runner: new MultiRunner(h.runners), workspace: h.workspace, verifier: h.verifier, clock: () => h.now.value });
    await o.loadGraph();
    await recover(o);
    expect(prepared).toEqual([]);
    expect(o.store.getLaunch(b.launchId)).toMatchObject({ status: 'ended', endReason: 'poolExhausted' });
    expect(o.entry('B')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
  });
});

describe('the wait digest before a graph loads', () => {
  it('lists a persisted hold as name, reset time and count only', () => {
    const h = harness(graphOf(task('A')));
    markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 60_000, reason: 'usage limit reached', launchId: 'L1' }, h.now.value);
    expect(h.orch.hasGraph()).toBe(false);
    expect(digestOf(h.orch)['limitPools']).toEqual([{ name: 'claude-code', resetAt: h.now.value + 60_000, held: 0 }]);
  });
});

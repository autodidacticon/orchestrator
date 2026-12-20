/** See specs/issue-ownership. */
import { afterEach, describe, expect, it } from 'vitest';
import { setTracker, type OutboxEffect } from '../../src/state/store.js';
import { makeHarness, type Harness } from './harness.js';

const open: Harness[] = [];
afterEach(() => { for (const h of open.splice(0)) h.cleanup(); });
const graph = 'nodes:\n  - { id: A, deps: [], title: task, trackerState: open, assignees: [] }\n  - { id: E, kind: milestone, gated: true, deps: [A], trackerState: open }';
function setup(mode: 'spawn' | 'pull' | 'mixed' = 'spawn', enabled: 'auto' | 'never' = 'auto'): Harness {
  const h = makeHarness({ graph, config: { runner: { mode }, tracker: { enabled }, health: { stuckAfterMs: 0 } } });
  setTracker(h.store, { kind: 'linear', assignee: 'bot', recordedAt: 1 });
  open.push(h);
  return h;
}
const assignments = (h: Harness) => h.store.listOutbox().filter(e => e.kind === 'assign');
function accept(h: Harness, effect: OutboxEffect = assignments(h).at(-1)!) {
  h.store.ackOutbox(effect.id, { assigned: true, assignees: ['bot'] }, h.now.value);
}

describe('ownership admission', () => {
  it.each(['spawn', 'pull', 'mixed'] as const)('holds %s launches until assignment is confirmed', async (mode) => {
    const h = setup(mode);
    await h.orch.tick();
    await h.orch.tick();
    const [effect] = assignments(h);
    expect(assignments(h)).toHaveLength(1);
    expect(effect).toMatchObject({ taskId: 'A', status: 'pending', payload: { issue: 'A', assignee: 'bot' } });
    expect(h.store.listEvents({ kind: 'tracker.assignmentRequested' })[0]?.seq).toBe(effect!.sourceSeq);
    expect(h.store.listLaunches()).toHaveLength(0);
    expect(h.store.listOutbox().filter(e => e.kind === 'setState')).toHaveLength(0);
    expect(h.orch.status()).toMatchObject({ ownershipPending: ['A'], workByKind: { 'claude-code': { verdict: 'standby', preparing: 1 } } });
    expect(h.orch.quiescent()).toBe(false);
    accept(h);
    await h.orch.tick();
    expect(h.statusOf('A')).toBe('running');
    expect(h.store.listLaunches()).toHaveLength(1);
    expect(h.orch.status().ownershipPending).toEqual([]);
    expect(h.store.listOutbox().filter(e => e.kind === 'setState').map(e => e.taskId)).toEqual(['A', 'E']);
    expect(assignments(h).map(e => e.taskId)).toEqual(['A']);
  });

  it('blocks conflicts and requests a fresh check after unblock', async () => {
    const h = setup();
    await h.orch.tick();
    const first = assignments(h)[0]!;
    h.store.ackOutbox(first.id, { assigned: false, assignees: ['alice'], reason: 'owned by alice' }, h.now.value);
    await h.orch.tick();
    expect(h.statusOf('A')).toBe('blocked');
    expect(h.orch.entry('A').status).toMatchObject({ reason: { message: expect.stringContaining('alice') } });
    expect(h.store.listLaunches()).toHaveLength(0);
    expect(h.orch.unblock('A')).toEqual({ ok: true });
    await h.orch.tick();
    expect(assignments(h)).toHaveLength(2);
    expect(h.statusOf('A')).toBe('unstarted');
    accept(h);
    await h.orch.tick();
    expect(h.statusOf('A')).toBe('running');
  });

  it('blocks at the failure cap and refuses disabled sync with configured ownership', async () => {
    const h = setup();
    await h.orch.tick();
    for (let i = 0; i < 3; i++) h.store.nackOutbox(assignments(h)[0]!.id, 'not assignable', 3);
    await h.orch.tick();
    expect(h.statusOf('A')).toBe('blocked');
    expect(h.orch.status().trackerErrors).toHaveLength(1);
    const disabled = setup('spawn', 'never');
    await disabled.orch.tick();
    expect(disabled.statusOf('A')).toBe('blocked');
    expect(disabled.store.listLaunches()).toEqual([]);
  });

  it('requires a fresh check after a failed launch; legacy trackers keep their old behavior', async () => {
    const h = setup();
    await h.orch.tick(); accept(h); await h.orch.tick();
    await h.failTask('A');
    await h.orch.settle();
    expect(assignments(h)).toHaveLength(2);
    expect(h.statusOf('A')).toBe('unstarted');
    expect(h.store.listLaunches()).toHaveLength(1);
    accept(h); await h.orch.tick();
    expect(h.store.listLaunches()).toHaveLength(2);
    const legacy = setup();
    setTracker(legacy.store, { kind: 'linear', recordedAt: 1 });
    await legacy.orch.tick();
    expect(legacy.statusOf('A')).toBe('running');
    expect(assignments(legacy)).toEqual([]);
  });

  it('requires a new request when cancelled before launch and reopened without an intervening tick', async () => {
    const h = setup();
    await h.orch.tick(); accept(h);
    h.orch.cancel('A', 'before launch');
    expect(h.orch.reopen('A').ok).toBe(true);
    await h.orch.tick();
    expect(assignments(h)).toHaveLength(2);
    expect(h.store.listLaunches()).toEqual([]);
    expect(h.statusOf('A')).toBe('unstarted');
  });

  it('persists the request across closing and reopening the store', async () => {
    const h = setup();
    await h.orch.tick();
    const first = assignments(h)[0]!;
    await h.orch.waitDurable();
    h.store.close();
    open.splice(open.indexOf(h), 1);
    const restarted = makeHarness({ dir: h.dir, graph });
    open.push(restarted);
    await restarted.orch.tick();
    expect(assignments(restarted).map(e => e.id)).toEqual([first.id]);
    expect(restarted.store.listLaunches()).toEqual([]);
    accept(restarted);
    await restarted.orch.tick();
    expect(restarted.statusOf('A')).toBe('running');
  });

  it('does not resurrect an acknowledged request after a graph revision is reverted', async () => {
    const h = setup();
    await h.orch.tick(); accept(h);
    h.source.set(graph.replace('title: task', 'title: changed'));
    await h.orch.loadGraph();
    h.source.set(graph);
    await h.orch.loadGraph();
    await h.orch.tick();
    expect(assignments(h)).toHaveLength(2);
    expect(h.store.listLaunches()).toEqual([]);
  });

  it('invalidates requests after cancellation and graph revisions', async () => {
    const h = setup();
    await h.orch.tick();
    const first = assignments(h)[0]!;
    h.source.set(graph.replace('title: task', 'title: changed'));
    await h.orch.tick();
    expect(h.store.getOutbox(first.id)).toMatchObject({ status: 'applied', result: { assigned: false, reason: 'obsolete ownership request' } });
    expect(assignments(h)).toHaveLength(2);
    h.orch.cancel('A', 'cancel test');
    await h.orch.tick();
    expect(assignments(h).every(e => e.status === 'applied')).toBe(true);
    expect(h.store.listLaunches()).toEqual([]);
  });
});

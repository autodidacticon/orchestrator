import { afterEach, describe, expect, it } from 'vitest';
import { setTracker } from '../../src/state/store.js';
import { makeSlice, single, type SliceHarness } from './harness.js';

let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const MINUTE = 60_000;
const tracker = { kind: 'linear', workspace: 'acme' } as const;

async function api(method: 'GET' | 'POST' | 'PUT', route: string, body?: Record<string, unknown>) {
  const res = await fetch(`${h!.orch.apiBaseUrl}${route}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const digest = async () => (await api('GET', '/v1/events?wait=0')).body['digest'] as Record<string, unknown>;
const blocked = (done: boolean) => ({ nodes: [{ id: 'X', kind: 'external', done }, { id: 'T2', deps: ['X'], behavior: 'commitAndSubmit' }] });

// Source: GitHub issue #289 acceptance criteria.
describe('tracker refresh', () => {
  it('never reports a refresh as due while tracker.refreshMs is 0, however long ago the tracker was read', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', clock: () => now });
    setTracker(h.store, { ...tracker, recordedAt: now });
    now += 1000 * MINUTE;
    expect(await digest()).not.toHaveProperty('trackerRefreshDue');
  });

  it('reports a refresh as due once refreshMs has passed since the last read, not before, and never with no tracker recorded', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    expect(await digest()).not.toHaveProperty('trackerRefreshDue');
    setTracker(h.store, { ...tracker, recordedAt: now });
    now += MINUTE - 1;
    expect(await digest()).not.toHaveProperty('trackerRefreshDue');
    now += 1;
    expect(await digest()).toMatchObject({ trackerRefreshDue: true, trackerReadAt: 1_000_000 });
  });

  it('wakes an actionable wait when the refresh becomes due', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    setTracker(h.store, { ...tracker, recordedAt: now });
    const started = Date.now();
    const pending = api('GET', '/v1/events?wait=5000&wakeOnOutbox=true');
    now += MINUTE;
    const woke = await pending;
    expect(Date.now() - started).toBeLessThan(3000);
    expect(woke.body['digest']).toMatchObject({ trackerRefreshDue: true });
  });

  it('stops reporting the refresh when a session says nothing changed, and reports it again one interval later', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    expect((await api('POST', '/v1/tracker/refreshed')).status).toBe(409);
    setTracker(h.store, { ...tracker, recordedAt: now });
    now += MINUTE;
    expect(await digest()).toMatchObject({ trackerRefreshDue: true });
    expect((await api('POST', '/v1/tracker/refreshed')).status).toBe(200);
    expect(await digest()).not.toHaveProperty('trackerRefreshDue');
    expect(h.store.listEvents({ kind: 'graph.imported' })).toEqual([]);
    now += MINUTE;
    expect(await digest()).toMatchObject({ trackerRefreshDue: true, trackerReadAt: 1_000_000 + MINUTE });
  });

  it('releases the dependents of a closed external blocker through an import, with no other action, and restarts the interval', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    setTracker(h.store, { ...tracker, recordedAt: now });
    const first = await api('PUT', '/v1/graph', { ...blocked(false), tracker });
    expect(first.body).toMatchObject({ accepted: true });
    await h.orch.tick();
    expect(await digest()).toMatchObject({ stalled: true, stallRoots: ['T2'] });
    now += MINUTE;
    expect(await digest()).toMatchObject({ trackerRefreshDue: true });
    const second = await api('PUT', '/v1/graph', { ...blocked(true), tracker });
    expect(second.body).toMatchObject({ accepted: true });
    expect(await digest()).not.toHaveProperty('trackerRefreshDue');
    await h.orch.tick();
    const run = h;
    await run.waitFor(() => run.orch.entry('T2').status.kind !== 'unstarted', 30_000);
    expect(await digest()).toMatchObject({ stalled: false });
  }, 60_000);

  it('refuses a new blocker on a started task whole, names depsChangedStarted, and still restarts the interval', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { leaseTtlMs: 60_000, tracker: { refreshMs: MINUTE } } as never });
    setTracker(h.store, { ...tracker, recordedAt: now });
    await api('PUT', '/v1/graph', { content: single('hang'), tracker });
    await h.orch.tick();
    expect(h.orch.status().byStatus.running).toEqual(['T1']);
    const rev = h.orch.graph().rev;
    now += MINUTE;
    const refused = await api('PUT', '/v1/graph', { nodes: [{ id: 'T1', deps: ['X'], behavior: 'hang' }, { id: 'X', kind: 'external' }], tracker });
    expect(refused.body).toMatchObject({ accepted: false });
    expect(refused.body['reasonCodes']).toEqual(['depsChangedStarted']);
    expect(h.orch.graph().rev).toBe(rev);
    expect(await digest()).not.toHaveProperty('trackerRefreshDue');
  }, 60_000);
});

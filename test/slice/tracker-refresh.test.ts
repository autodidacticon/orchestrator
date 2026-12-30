import { afterEach, describe, expect, it } from 'vitest';
import { setTracker } from '../../src/state/store.js';
import { makeSlice, single, type SliceHarness } from './harness.js';

let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const MINUTE = 60_000;
const tracker = { kind: 'linear', workspace: 'acme', importRoot: 'ENG-1' } as const;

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

  it('holds an actionable wait with no new event, then wakes it with no event when the refresh becomes due', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    setTracker(h.store, { ...tracker, recordedAt: now });
    const pending = api('GET', `/v1/events?after=${h.store.latestEventSeq()}&wait=8000&wakeOnOutbox=true`).then((r) => ({ at: Date.now(), r }));
    const held = await Promise.race([pending.then(() => false), new Promise((resolve) => setTimeout(() => resolve(true), 600))]);
    expect(held, 'the wait is still open before the interval has passed').toBe(true);
    const advanced = Date.now();
    now += MINUTE;
    const { at, r } = await pending;
    expect(at - advanced).toBeLessThan(3000);
    expect(r.body['events']).toEqual([]);
    expect(r.body['digest']).toMatchObject({ trackerRefreshDue: true });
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

  it('reports trackerRefreshMs while the interval is on, and the recorded tracker with its import root and options once a refresh is due', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    const recipe = { ...tracker, importOptions: { scopeHeading: 'Files' } };
    expect((await api('PUT', '/v1/graph', { ...blocked(false), tracker: recipe })).body).toMatchObject({ accepted: true });
    expect(await digest()).toMatchObject({ trackerRefreshMs: MINUTE });
    expect(await digest()).not.toHaveProperty('trackerImport');
    now += MINUTE;
    expect(await digest()).toMatchObject({ trackerRefreshDue: true, trackerImport: { kind: 'linear', workspace: 'acme', importRoot: 'ENG-1', importOptions: { scopeHeading: 'Files' } } });
  });

  it('restarts the interval after a failed read without moving the read time', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    setTracker(h.store, { ...tracker, recordedAt: now });
    now += MINUTE;
    expect(await digest()).toMatchObject({ trackerRefreshDue: true });
    expect((await api('POST', '/v1/tracker/refreshed', { failed: true })).status).toBe(200);
    expect(await digest()).not.toHaveProperty('trackerRefreshDue');
    now += MINUTE;
    expect(await digest()).toMatchObject({ trackerRefreshDue: true, trackerReadAt: 1_000_000 });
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

  it('compares a session read with the recorded observations: equal fields confirm the read, any edited field or set member names itself and leaves the refresh due', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    const read = { updated: '2026-01-01T00:00:00Z', state: 'open', title: 'Ship', description: 'a\nb', labels: ['x', 'y'], assignees: ['ann'], blockers: ['acme#2', 'acme#3'] };
    await api('PUT', '/v1/graph', { nodes: [{ id: 'T1', behavior: 'commitAndSubmit' }], tracker: { ...tracker, observed: { 'acme#1': read } } });
    now += MINUTE;
    expect(await digest()).toMatchObject({ trackerRefreshDue: true });
    const reordered = { ...read, labels: ['y', 'x'], blockers: ['acme#3', 'acme#2'] };
    expect((await api('POST', '/v1/tracker/refreshed', { observed: { 'acme#1': reordered } })).body).toMatchObject({ ok: true, unchanged: true });
    expect(await digest()).not.toHaveProperty('trackerRefreshDue');
    now += MINUTE;
    const edits: Array<[string, Record<string, unknown>]> = [
      ['description', { ...read, description: 'a b' }],
      ['title', { ...read, title: 'Ship it' }],
      ['label joined into a neighbour', { ...read, labels: ['x,y'] }],
      ['assignee', { ...read, assignees: [] }],
      ['revision', { ...read, revision: '2' }],
      ['gone', { absent: true }],
      ['reparented', { ...read, parent: 'acme#7' }],
      ['priority', { ...read, priority: 1 }],
    ];
    for (const [name, edited] of edits) {
      const answer = await api('POST', '/v1/tracker/refreshed', { observed: { 'acme#1': edited } });
      expect(answer.body, name).toMatchObject({ unchanged: false, changed: ['acme#1'] });
    }
    expect((await api('POST', '/v1/tracker/refreshed', { observed: { 'acme#1': read, 'acme#9': read } })).body).toMatchObject({ unchanged: false, changed: ['acme#9'] });
    expect(await digest()).toMatchObject({ trackerRefreshDue: true });
    expect(JSON.stringify((await api('GET', '/v1/outbox')).body)).not.toContain('observed');
  });

  it('accepts the numeric priority the import skills send, in an import and in a refresh, and names a changed one', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    const issue = (priority: number) => ({ updated: '2026-01-01T00:00:00Z', state: 'open', priority });
    expect((await api('PUT', '/v1/graph', { nodes: [{ id: 'T1', behavior: 'commitAndSubmit', priority: 2 }], tracker: { ...tracker, observed: { 'acme#1': issue(2) } } })).body).toMatchObject({ accepted: true });
    now += MINUTE;
    expect((await api('POST', '/v1/tracker/refreshed', { observed: { 'acme#1': issue(3) } })).body).toMatchObject({ unchanged: false, changed: ['acme#1'] });
    expect((await api('POST', '/v1/tracker/refreshed', { observed: { 'acme#1': issue(2) } })).body).toMatchObject({ unchanged: true });
  });

  it('refuses a malformed observation map and leaves the refresh due, and an unknown field', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    await api('PUT', '/v1/graph', { nodes: [{ id: 'T1', behavior: 'commitAndSubmit' }], tracker: { ...tracker, observed: { 'acme#1': { title: 'a' } } } });
    now += MINUTE;
    for (const bad of ['text', ['acme#1'], { 'acme#1': { title: 5 } }, { 'acme#1': { colour: 'red' } }, { 'acme#1': null }]) {
      expect((await api('POST', '/v1/tracker/refreshed', { observed: bad as never })).status, JSON.stringify(bad)).toBe(400);
    }
    expect(await digest()).toMatchObject({ trackerRefreshDue: true });
  });

  it('reports as changed, at the next interval, an edit that lands in the source after a read but before the read is acknowledged or imported', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    const source = { updated: '2026-01-01T00:00:00Z', state: 'open', title: 'a' };
    const read = () => ({ 'acme#1': { ...source } });
    const node = (title: string) => ({ nodes: [{ id: 'T1', behavior: 'commitAndSubmit', title }] });
    await api('PUT', '/v1/graph', { ...node('a'), tracker: { ...tracker, observed: read() } });

    now += MINUTE;
    const snapshot = read();
    source.title = 'b';
    expect((await api('POST', '/v1/tracker/refreshed', { observed: snapshot })).body, 'the earlier snapshot still equals the record').toMatchObject({ unchanged: true });
    now += MINUTE;
    const next = await api('POST', '/v1/tracker/refreshed', { observed: read() });
    expect(next.body, 'the edit made after the earlier read shows at the next interval').toMatchObject({ unchanged: false, changed: ['acme#1'] });

    const importSnapshot = read();
    source.title = 'c';
    expect((await api('PUT', '/v1/graph', { ...node('b'), tracker: { ...tracker, observed: importSnapshot } })).body).toMatchObject({ accepted: true });
    now += MINUTE;
    expect((await api('POST', '/v1/tracker/refreshed', { observed: read() })).body, 'the edit made after the import read shows at the next interval').toMatchObject({ unchanged: false, changed: ['acme#1'] });
  });

  it('keeps the previous observations when a session reports a failed read', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    await api('PUT', '/v1/graph', { nodes: [{ id: 'T1', behavior: 'commitAndSubmit' }], tracker: { ...tracker, observed: { 'acme#1': 'sig' } } });
    now += MINUTE;
    await api('POST', '/v1/tracker/refreshed', { failed: true, observed: { 'acme#1': 'other' } });
    now += MINUTE;
    expect(await digest()).toMatchObject({ trackerImport: { observed: { 'acme#1': 'sig' } } });
  });

  it('reports no interval and never a due refresh for a tracker recorded without the root to import again', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    setTracker(h.store, { kind: 'linear', workspace: 'acme', recordedAt: now });
    now += 10 * MINUTE;
    const d = await digest();
    expect(d).not.toHaveProperty('trackerRefreshDue');
    expect(d).not.toHaveProperty('trackerRefreshMs');
  });

  it('keeps the previous observed values when the graph write fails, and takes the new ones when it completes', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    const put = (observed: Record<string, string>) => api('PUT', '/v1/graph', { nodes: [{ id: 'T1', behavior: 'commitAndSubmit' }], tracker: { ...tracker, observed } });
    expect((await put({ T1: 'a' })).body).toMatchObject({ accepted: true });
    const good = h.orch.config.graphPath;
    h.orch.config.graphPath = '/dev/null/graph.yaml';
    expect((await put({ T1: 'b' })).status).toBeGreaterThanOrEqual(500);
    now += MINUTE;
    expect(await digest()).toMatchObject({ trackerRefreshDue: true, trackerImport: { observed: { T1: 'a' } } });
    h.orch.config.graphPath = good;
    expect((await put({ T1: 'c' })).body).toMatchObject({ accepted: true });
    now += MINUTE;
    expect(await digest()).toMatchObject({ trackerImport: { observed: { T1: 'c' } } });
  });

  it('keeps the previous observed values and read time when the written graph cannot be read, and takes the new ones once it can', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    const put = (observed: Record<string, string>) => api('PUT', '/v1/graph', { nodes: [{ id: 'T1', behavior: 'commitAndSubmit', title: observed['T1'] }], tracker: { ...tracker, observed } });
    expect((await put({ T1: 'a' })).body).toMatchObject({ accepted: true });
    const source = (h.orch as unknown as { graphSource: { poll: (rev?: string) => Promise<unknown> } }).graphSource;
    const poll = source.poll.bind(source);
    source.poll = async () => {
      throw new Error('EIO: graph unreadable');
    };
    now += MINUTE / 2;
    const failed = await put({ T1: 'b' });
    expect(failed.body).toMatchObject({ accepted: false, reasonCodes: ['graphReadFailed'] });
    expect(await digest()).not.toHaveProperty('trackerRefreshDue');
    now += MINUTE;
    expect(await digest()).toMatchObject({ trackerRefreshDue: true, trackerReadAt: 1_000_000, trackerImport: { observed: { T1: 'a' } } });
    source.poll = poll;
    expect((await put({ T1: 'c' })).body).toMatchObject({ accepted: true });
    now += MINUTE;
    expect(await digest()).toMatchObject({ trackerImport: { observed: { T1: 'c' } } });
  });

  it('puts the whole previous tracker record back when an import fails, and leaves none after a failed first import', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    const good = h.orch.config.graphPath;
    const put = (workspace: string, title: string) => api('PUT', '/v1/graph', { nodes: [{ id: 'T1', behavior: 'commitAndSubmit', title }], tracker: { ...tracker, workspace, importRoot: `${workspace}-1`, observed: { [workspace]: title } } });
    h.orch.config.graphPath = '/dev/null/graph.yaml';
    expect((await put('first', 'a')).status).toBeGreaterThanOrEqual(500);
    expect(h.store.getKv('tracker') || undefined).toBeUndefined();
    h.orch.config.graphPath = good;
    expect((await put('acme', 'a')).body).toMatchObject({ accepted: true });
    h.orch.config.graphPath = '/dev/null/graph.yaml';
    now += 10;
    expect((await put('other', 'b')).status).toBeGreaterThanOrEqual(500);
    now += MINUTE;
    expect(await digest()).toMatchObject({ trackerImport: { workspace: 'acme', importRoot: 'acme-1', observed: { acme: 'a' } } });
  });
});

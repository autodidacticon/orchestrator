import { afterEach, describe, expect, it } from 'vitest';
import { defaultEntry } from '../../src/state/status.js';
import { makeSlice, type SliceHarness } from './harness.js';

const nodes = [
  { id: 'A', kind: 'external', done: true, title: 'External prerequisite' },
  { id: 'B', deps: ['A'], title: '<design & build>', description: 'private brief' },
  { id: 'C', deps: ['A'] },
  { id: 'M', kind: 'milestone', gated: true, deps: ['B', 'C'] },
  { id: 'X', kind: 'external' },
];
const graph = JSON.stringify({ nodes });
let h: SliceHarness;
afterEach(async () => { await h?.cleanup(); });

function get(path: string, headers?: Record<string, string>) {
  return fetch(h.orch.apiBaseUrl + path, { headers });
}

async function readGraph() {
  return await (await get('/v1/graph')).json() as { rev: string | null; nodes: Record<string, unknown>[] };
}

describe('read-only task graph', () => {
  it('projects all nodes, deps and current state without exposing the underlying task or launch records', async () => {
    let now = Date.now();
    h = await makeSlice({ graph, clock: () => now });
    for (const id of ['B', 'C']) h.store.setEntry(id, { ...defaultEntry(), status: { kind: 'done' } });
    h.store.setEntry('M', { ...defaultEntry(), status: { kind: 'submitted' }, integrationSha: 'private-sha' });
    const rev = h.orch.graphRev();
    const entries = h.store.allEntries();
    const seq = h.store.latestEventSeq();
    now += 1000;
    const idle = h.orch.idleMs();
    expect(idle).toBeGreaterThan(0);
    for (const path of ['/graph', '/graph/', '/graph/viewer.css', '/graph/tree-layout.js', '/graph/live-graph.js', '/graph/viewer.js']) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain('private brief');
    }
    const response = await get('/v1/graph');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ rev, nodes: [
      { id: 'A', kind: 'external', title: 'External prerequisite', state: 'satisfied', satisfied: true, deps: [] },
      { id: 'B', kind: 'task', title: '<design & build>', state: 'done', satisfied: true, deps: ['A'] },
      { id: 'C', kind: 'task', state: 'done', satisfied: true, deps: ['A'] },
      { id: 'M', kind: 'milestone', gated: true, state: 'submitted', satisfied: false, deps: ['B', 'C'] },
      { id: 'X', kind: 'external', state: 'open', satisfied: false, deps: [] },
    ] });
    expect(h.orch.idleMs()).toBe(idle);
    expect(h.store.latestEventSeq()).toBe(seq);
    expect(h.store.allEntries()).toEqual(entries);
    expect(h.store.listLaunches()).toEqual([]);
    expect(h.store.listAttachments()).toEqual([]);
  });

  it('only transfers a new snapshot when the displayed data changes, even at the same revision', async () => {
    let now = Date.now();
    h = await makeSlice({ graph, clock: () => now });
    const first = await get('/v1/graph');
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    const before = h.orch.graphRev();
    expect(await first.json()).toMatchObject({ rev: before });
    const check = () => get('/v1/graph', { 'if-none-match': String(etag) });
    h.store.setEntry('B', { ...defaultEntry(), integrationSha: 'private-sha' });
    now += 1000;
    const idle = h.orch.idleMs();
    const unchanged = await check();
    expect(unchanged.status).toBe(304);
    expect(await unchanged.text()).toBe('');
    expect(unchanged.headers.get('etag')).toBe(etag);
    expect(h.orch.idleMs()).toBe(idle);
    h.store.setEntry('B', { ...defaultEntry(), status: { kind: 'done' } });
    const changed = await check();
    expect(changed.status).toBe(200);
    expect(changed.headers.get('etag')).not.toBe(etag);
    expect(await changed.json()).toMatchObject({
      rev: before, nodes: expect.arrayContaining([expect.objectContaining({ id: 'B', state: 'done', satisfied: true })]),
    });
    h.source.set(JSON.stringify({ nodes: [...nodes, { id: 'new' }] }));
    await h.orch.loadGraph();
    const next = await get('/v1/graph', { 'if-none-match': String(changed.headers.get('etag')) });
    expect(next.status).toBe(200);
    expect(h.orch.graphRev()).not.toBe(before);
    expect(await next.json()).toMatchObject({ rev: h.orch.graphRev() });
  });

  it('refreshes from the accepted revision and latest overlay even while another revision is rejected', async () => {
    h = await makeSlice({ graph });
    const first = await readGraph();
    h.store.setEntry('C', { ...defaultEntry(), status: { kind: 'cancelled', reason: 'private reason', releasesDependents: true } });
    const updated = await readGraph();
    expect(updated.rev).toBe(first.rev);
    expect(updated.nodes[2]).toEqual({ ...first.nodes[2], state: 'cancelled', satisfied: true });
    h.source.set(JSON.stringify({ nodes: [...nodes, { id: 'new', deps: ['M'] }] }));
    await h.orch.loadGraph();
    const accepted = await readGraph();
    expect(accepted.rev).not.toBe(first.rev);
    expect(accepted.nodes.at(-1)).toMatchObject({ id: 'new', deps: ['M'] });
    h.source.set('nodes: [{ id: bad, deps: [missing] }]');
    await h.orch.loadGraph();
    expect(await readGraph()).toEqual(accepted);
  });

  it('distinguishes an unloaded graph from an accepted empty graph', async () => {
    h = await makeSlice({ graph: '' });
    expect(await readGraph()).toEqual({ rev: null, nodes: [] });
    h.source.set('nodes: []');
    await h.orch.loadGraph();
    expect(await readGraph()).toEqual({ rev: h.orch.graphRev(), nodes: [] });
  });

  it('serves a data-free shell and enforces the existing operator and origin checks on graph reads', async () => {
    h = await makeSlice({ graph, tokens: { operator: 'operator', worker: 'worker', metrics: 'metrics' } });
    const page = await get('/graph');
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const html = await page.text();
    expect(html).not.toContain('External prerequisite');
    // EXTERNAL: Module scripts can send Origin even on a same-origin GET, which the daemon refuses.
    const scripts = html.match(/<script\b[^>]*>/gi) ?? [];
    for (const asset of ['/graph/tree-layout.js', '/graph/live-graph.js', '/graph/viewer.js']) {
      const script = scripts.find(tag => tag.includes(`src="${asset}"`));
      expect(script).toBeDefined();
      expect(script).not.toMatch(/type=["']module["']/i);
    }
    for (const token of ['', 'worker', 'metrics']) {
      expect((await get('/v1/graph', token ? { authorization: 'Bearer ' + token } : {})).status).toBe(401);
    }
    const operator = { authorization: 'Bearer operator' };
    const allowed = await get('/v1/graph', operator);
    expect(allowed.status).toBe(200);
    expect((await get('/v1/graph', { 'if-none-match': String(allowed.headers.get('etag')) })).status).toBe(401);
    expect((await get('/v1/graph', { ...operator, origin: 'https://example.com' })).status).toBe(403);
    expect((await get('/graph/store.sqlite')).status).toBe(404);
  });
});

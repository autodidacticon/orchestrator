import { afterEach, describe, expect, it } from 'vitest';
import { makeSlice, type SliceHarness } from './harness.js';

let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const MINUTE = 60_000;
const recipe = { kind: 'linear', workspace: 'acme', importRoot: 'ENG-1', importOptions: { scopeHeading: 'Files' } } as const;

interface Issue {
  updated: string;
  done?: boolean;
  title?: string;
  deps?: string[];
  behavior?: string;
  external?: boolean;
}

type Observation = Record<string, unknown>;

/** A tracker held in memory that counts the calls a session makes to it. */
class FakeTracker {
  listCalls = 0;
  rootReads = 0;
  failing = false;
  failingRoot = false;
  constructor(readonly issues: Record<string, Issue>) {}
  edit(id: string, patch: Partial<Issue>, updated: string): void {
    Object.assign(this.issues[id]!, patch, { updated });
  }
  remove(id: string): void {
    delete this.issues[id];
  }
  /** One compact list call for the given identities plus the root's children, never an outside blocker nobody named; a removed issue reads as `absent`. */
  list(ids: string[]): Record<string, Observation> {
    this.listCalls++;
    if (this.failing) throw new Error('tracker unavailable');
    const out: Record<string, Observation> = {};
    for (const id of new Set([...ids, ...Object.keys(this.issues).filter((k) => !this.issues[k]!.external)])) out[id] = this.signature(id);
    return out;
  }
  signature(id: string): Observation {
    const i = this.issues[id];
    return i ? { updated: i.updated, state: i.done ? 'done' : 'open', title: i.title ?? '', blockers: i.deps ?? [] } : { absent: true };
  }
  readRoot(): Record<string, unknown>[] {
    this.rootReads++;
    if (this.failingRoot) throw new Error('tracker unavailable');
    return Object.entries(this.issues).map(([id, i]) =>
      i.external ? { id, kind: 'external', done: i.done === true } : { id, deps: i.deps ?? [], behavior: i.behavior ?? 'commitAndSubmit', ...(i.title ? { title: i.title } : {}) },
    );
  }
}

async function api(method: 'GET' | 'POST' | 'PUT', route: string, body?: Record<string, unknown>) {
  const res = await fetch(`${h!.orch.apiBaseUrl}${route}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const digest = async () => (await api('GET', '/v1/events?wait=0')).body['digest'] as Record<string, unknown>;

/** The run skill's section 2d, applied one refresh at a time; `told` is what it tells the user. */
class ReferenceHost {
  imports = 0;
  confirmations = 0;
  told: string[] = [];
  private reported = new Set<string>();
  constructor(private readonly tracker: FakeTracker) {}

  async importRoot(): Promise<void> {
    const observed = this.tracker.list(Object.keys(this.tracker.issues));
    this.tracker.listCalls = 0;
    const first = await api('PUT', '/v1/graph', { nodes: this.tracker.readRoot(), tracker: { ...recipe, observed } });
    expect(first.body).toMatchObject({ accepted: true });
  }

  async refresh(): Promise<void> {
    const d = await digest();
    if (d['trackerRefreshDue'] !== true) return;
    const recorded = d['trackerImport'] as Record<string, unknown> & { observed?: Record<string, unknown> };
    let signatures: Record<string, Observation>;
    try {
      signatures = this.tracker.list(Object.keys(recorded.observed ?? {}));
    } catch {
      await api('POST', '/v1/tracker/refreshed', { failed: true });
      this.told.push('tracker read failed');
      return;
    }
    const verdict = await api('POST', '/v1/tracker/refreshed', { observed: signatures });
    if (verdict.body['unchanged'] === true) {
      this.confirmations++;
      return;
    }
    this.imports++;
    const { recordedAt: _recordedAt, ...base } = recorded;
    let nodes: Record<string, unknown>[];
    try {
      nodes = this.tracker.readRoot();
    } catch {
      await api('POST', '/v1/tracker/refreshed', { failed: true });
      this.told.push('tracker read failed');
      return;
    }
    const answer = await api('PUT', '/v1/graph', { nodes, tracker: { ...base, observed: { ...this.tracker.list(Object.keys(this.tracker.issues)), ...signatures } } });
    if (answer.body['accepted'] === false) {
      const key = JSON.stringify([...(answer.body['reasons'] as string[])].sort());
      if (!this.reported.has(key)) {
        this.reported.add(key);
        this.told.push(`refused ${(answer.body['reasonCodes'] as string[]).join(',')}`);
      }
    }
  }
}

// Source: GitHub issue #289 acceptance criteria, applied through a scripted reference host.
describe('tracker refresh, end to end through a reference host', () => {
  it('with refreshMs 0 makes no lookup and no import however long the run lasts', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now });
    const tracker = new FakeTracker({ 'T1': { updated: 'a' } });
    const host = new ReferenceHost(tracker);
    await host.importRoot();
    now += 1000 * MINUTE;
    await host.refresh();
    expect({ listCalls: tracker.listCalls, imports: host.imports, confirmations: host.confirmations }).toEqual({ listCalls: 0, imports: 0, confirmations: 0 });
  });

  it('makes one list call per refresh, imports nothing while the tracker is unchanged from the import, then imports once for an edit that keeps its timestamp', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    const tracker = new FakeTracker({ T1: { updated: 'a' }, T2: { updated: 'b' } });
    const host = new ReferenceHost(tracker);
    await host.importRoot();
    for (let i = 0; i < 3; i++) {
      now += MINUTE;
      await host.refresh();
      expect(await digest()).not.toHaveProperty('trackerRefreshDue');
    }
    expect({ imports: host.imports, confirmations: host.confirmations, listCalls: tracker.listCalls, rootReads: tracker.rootReads }).toEqual({ imports: 0, confirmations: 3, listCalls: 3, rootReads: 1 });
    expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(1);
    tracker.edit('T2', { done: true }, 'b');
    now += MINUTE;
    await host.refresh();
    now += MINUTE;
    await host.refresh();
    expect({ imports: host.imports, confirmations: host.confirmations }).toEqual({ imports: 1, confirmations: 4 });
  });

  it('treats a removed issue as a change and a failed list or root read as no answer, then recovers', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    const tracker = new FakeTracker({ T1: { updated: 'a' }, T2: { updated: 'b' } });
    const host = new ReferenceHost(tracker);
    await host.importRoot();
    tracker.remove('T2');
    tracker.failingRoot = true;
    now += MINUTE;
    await host.refresh();
    expect({ told: host.told, imports: host.imports }).toEqual({ told: ['tracker read failed'], imports: 1 });
    expect(await digest()).not.toHaveProperty('trackerRefreshDue');
    tracker.failingRoot = false;
    now += MINUTE;
    await host.refresh();
    expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(2);
  });

  it('releases a stalled run when its external blocker closes, with no user action', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    const tracker = new FakeTracker({ X: { updated: 'a', external: true }, T2: { updated: 'a', deps: ['X'] } });
    const host = new ReferenceHost(tracker);
    await host.importRoot();
    await h.orch.tick();
    expect(await digest()).toMatchObject({ stalled: true, stallRoots: ['T2'] });
    tracker.edit('X', { done: true }, 'b');
    now += MINUTE;
    await host.refresh();
    expect(host.told).toEqual([]);
    await h.orch.tick();
    const run = h;
    await run.waitFor(() => run.orch.entry('T2').status.kind !== 'unstarted', 30_000);
    expect(await digest()).toMatchObject({ stalled: false });
  }, 60_000);

  it('checks an outside blocker added to an unstarted task by a refresh import, and releases the task when it closes', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    const tracker = new FakeTracker({ T2: { updated: 'a' } });
    const host = new ReferenceHost(tracker);
    await host.importRoot();
    tracker.issues['X'] = { updated: 'a', external: true };
    tracker.edit('T2', { deps: ['X'] }, 'b');
    now += MINUTE;
    await host.refresh();
    expect(h.orch.entry('T2').status.kind).toBe('unstarted');
    tracker.edit('X', { done: true }, 'b');
    now += MINUTE;
    await host.refresh();
    expect({ imports: host.imports, confirmations: host.confirmations }).toEqual({ imports: 2, confirmations: 0 });
    await h.orch.tick();
    const run = h;
    await run.waitFor(() => run.orch.entry('T2').status.kind !== 'unstarted', 30_000);
  }, 60_000);

  it('gives a started task one payloadChanged notice when its issue is edited, and none for an unchanged refresh', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { leaseTtlMs: 60_000, tracker: { refreshMs: MINUTE } } as never });
    const tracker = new FakeTracker({ T1: { updated: 'a', behavior: 'hang' } });
    const host = new ReferenceHost(tracker);
    await host.importRoot();
    await h.orch.tick();
    expect(h.orch.status().byStatus.running).toEqual(['T1']);
    tracker.edit('T1', { title: 'renamed' }, 'b');
    now += MINUTE;
    await host.refresh();
    now += MINUTE;
    await host.refresh();
    const launchId = h.orch.entry('T1').lease!.launchId;
    expect(h.store.getLaunch(launchId)?.notices?.filter((n) => n.kind === 'payloadChanged')).toHaveLength(1);
    expect({ imports: host.imports, confirmations: host.confirmations }).toEqual({ imports: 1, confirmations: 1 });
  }, 60_000);

  it('tells the user once per distinct set of reasons however the sets alternate, and leaves the graph unchanged', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { leaseTtlMs: 60_000, tracker: { refreshMs: MINUTE } } as never });
    const tracker = new FakeTracker({ T1: { updated: 'a', behavior: 'hang' }, T3: { updated: 'a', behavior: 'hang' }, X: { updated: 'a', external: true } });
    const host = new ReferenceHost(tracker);
    await host.importRoot();
    await h.orch.tick();
    const rev = h.orch.graph().rev;
    const edits: [string, string[]][] = [['T1', ['X']], ['T3', ['X']], ['T1', ['X']]];
    for (const [i, [id, deps]] of edits.entries()) {
      tracker.edit('T1', { deps: id === 'T1' ? deps : [] }, `c${i}`);
      tracker.edit('T3', { deps: id === 'T3' ? deps : [] }, `c${i}`);
      now += MINUTE;
      await host.refresh();
    }
    expect(host.told).toEqual(['refused depsChangedStarted', 'refused depsChangedStarted']);
    expect(h.orch.graph().rev).toBe(rev);
  }, 60_000);

  it('restarts the interval after a failed read, tells the user once, and imports on the next success', async () => {
    let now = 1_000_000;
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, clock: () => now, config: { tracker: { refreshMs: MINUTE } } as never });
    const tracker = new FakeTracker({ T1: { updated: 'a' } });
    const host = new ReferenceHost(tracker);
    await host.importRoot();
    tracker.edit('T1', {}, 'b');
    tracker.failing = true;
    now += MINUTE;
    await host.refresh();
    expect(await digest()).not.toHaveProperty('trackerRefreshDue');
    tracker.failing = false;
    now += MINUTE;
    await host.refresh();
    expect({ told: host.told, imports: host.imports }).toEqual({ told: ['tracker read failed'], imports: 1 });
  });
});

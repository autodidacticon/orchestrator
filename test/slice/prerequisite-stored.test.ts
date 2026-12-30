import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiServer } from '../../src/agent/server.js';
import { defaultConfig } from '../../src/config.js';
import { StoreGraphSource } from '../../src/graph/source.js';
import { Orchestrator } from '../../src/loop/orchestrator.js';
import { acceptProposal, registerOperatorRoutes } from '../../src/operator/routes.js';
import { InprocRunner } from '../../src/runner/inproc.js';
import { SqliteStore } from '../../src/state/sqlite.js';
import { defaultEntry } from '../../src/state/status.js';
import { readProposedGraph, type Store } from '../../src/state/store.js';
import { FakeVerifierBackend } from '../../src/verify/fake.js';
import { FakeWorkspace } from '../../src/workspace/fake.js';

const G = 'nodes:\n  - { id: A, deps: [], description: d, acceptanceCriteria: [a] }\n  - { id: B, deps: [], description: d, acceptanceCriteria: [a] }\n';

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'orch-prereq-stored-'));
  store = new SqliteStore(path.join(dir, 'store.sqlite'));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A daemon whose graph lives in the store's proposed slot, as under a Postgres store; a new call is a restart. */
function daemon(): Orchestrator {
  const orch = new Orchestrator({
    store,
    config: defaultConfig({ dataDir: dir, checkCommand: 'true', store: { kind: 'postgres', urlFile: '/unused', flushDeadlineMs: 1000 } }),
    graphSource: new StoreGraphSource(store),
    runner: new InprocRunner(),
    workspace: new FakeWorkspace(),
    verifier: new FakeVerifierBackend(),
  });
  registerOperatorRoutes(new ApiServer(orch, { tokens: {} }), orch);
  return orch;
}

async function blockedOnB(): Promise<Orchestrator> {
  store.setProposedGraph('g1', G);
  const orch = daemon();
  await orch.loadGraph();
  store.setEntry('A', {
    ...defaultEntry(1),
    status: { kind: 'blocked', reason: { kind: 'needsPrerequisite', message: 'needs B', prerequisite: { kind: 'task', id: 'B' }, proposal: 'A-p1' } },
  });
  store.createProposal({ id: 'A-p1', kind: 'dependency', edge: { task: 'A', prerequisite: { kind: 'task', id: 'B' }, reason: 'needs B' }, taskId: 'A', launchId: 'L1', status: 'pending', payload: { title: 'A needs B', description: 'needs B', acceptanceCriteria: [] }, createdAt: 1 });
  return orch;
}

const depsOfA = (o: Orchestrator) => [...o.graph().nodes.get('A')!.deps];

describe('a dependency approval over a stored graph', () => {
  it('adopts the snapshot, the approval and the release together and leaves the proposed slot as it was', async () => {
    const o = await blockedOnB();
    const slot = readProposedGraph(store)!;
    expect(await acceptProposal(o, 'A-p1', {})).toMatchObject({ status: 200, body: { ok: true, unblocked: true } });
    expect(depsOfA(o)).toEqual(['B']);
    expect(store.getProposal('A-p1')?.status).toBe('accepted');
    expect(o.entry('A').status.kind).toBe('unstarted');
    expect(store.getSnapshot()?.content).toMatch(/deps:\n\s+- B/);
    expect(readProposedGraph(store)).toEqual(slot);
    expect(store.listEvents({ kind: 'graph.imported' })).toHaveLength(1);
  });

  it('commits nothing when the decision fails, and a new daemon over the same store shows no dependency', async () => {
    const o = await blockedOnB();
    const snapshot = store.getSnapshot()!.content;
    const spy = vi.spyOn(store, 'updateProposal').mockImplementation(() => {
      throw new Error('daemon stopped');
    });
    await expect(acceptProposal(o, 'A-p1', {})).rejects.toThrow('daemon stopped');
    spy.mockRestore();
    expect(depsOfA(o)).toEqual([]);
    expect(store.getSnapshot()?.content).toBe(snapshot);
    expect(store.getProposal('A-p1')?.status).toBe('pending');
    expect(o.entry('A').status.kind).toBe('blocked');
    const next = daemon();
    await next.loadGraph();
    expect(depsOfA(next)).toEqual([]);
    expect(store.listEvents({ kind: 'graph.imported' })).toHaveLength(0);
    expect(await acceptProposal(next, 'A-p1', {})).toMatchObject({ status: 200, body: { ok: true } });
    expect(depsOfA(next)).toEqual(['B']);
  });

  it('keeps the approved edge when a newer graph is written to the slot, and a restart derives it again', async () => {
    const o = await blockedOnB();
    await acceptProposal(o, 'A-p1', {});
    const newer = `${G}  - { id: C, deps: [], description: d, acceptanceCriteria: [a] }\n`;
    store.setProposedGraph('g2', newer);
    await o.loadGraph();
    expect(o.graph().nodes.has('C')).toBe(true);
    expect(depsOfA(o)).toEqual(['B']);
    expect(readProposedGraph(store)?.content).toBe(newer);
    const next = daemon();
    await next.loadGraph();
    expect(next.graph().nodes.has('C')).toBe(true);
    expect(depsOfA(next)).toEqual(['B']);
  });

  it('does not activate a stored write the reload already rejected when the approval is built on the active graph', async () => {
    const o = await blockedOnB();
    const cyclic = G.replace('id: B, deps: []', 'id: B, deps: [Z]');
    store.setProposedGraph('g-cyclic', cyclic);
    await o.loadGraph();
    expect(o.graphRejected()).toBeDefined();
    expect(await acceptProposal(o, 'A-p1', {})).toMatchObject({ status: 200, body: { ok: true, unblocked: true } });
    expect(depsOfA(o)).toEqual(['B']);
    expect([...o.graph().nodes.get('B')!.deps]).toEqual([]);
    expect(store.getSnapshot()?.content).not.toContain('Z');
    expect(readProposedGraph(store)?.content).toBe(cyclic);
  });

  it('keeps a rejected stored draft when an ordinary follow-up is accepted on top of it', async () => {
    const o = await blockedOnB();
    const draft = G.replace('id: B, deps: []', 'id: B, deps: [Z]');
    store.setProposedGraph('g-bad', draft);
    await o.loadGraph();
    store.createProposal({ id: 'A-p2', taskId: 'A', launchId: 'L1', status: 'pending', payload: { title: 'more', description: 'more', acceptanceCriteria: ['a'] }, createdAt: 2 });
    expect((await acceptProposal(o, 'A-p2', {})).status).toBe(400);
    expect(readProposedGraph(store)?.content).toBe(draft);
    expect(store.getProposal('A-p2')?.status).toBe('pending');
  });

  it('refuses an edge whose graph would be refused, leaving the proposal pending, the slot untouched and nothing recorded', async () => {
    const o = await blockedOnB();
    const cyclic = G.replace('id: B, deps: []', 'id: B, deps: [A]');
    store.setProposedGraph('g-cyclic', cyclic);
    const slot = readProposedGraph(store)!;
    const snapshot = store.getSnapshot()!.content;
    expect(await acceptProposal(o, 'A-p1', {})).toMatchObject({ status: 409, body: { ok: false, reasons: [expect.stringContaining('cycle')] } });
    expect(readProposedGraph(store)).toEqual(slot);
    expect(store.getSnapshot()?.content).toBe(snapshot);
    expect(store.getProposal('A-p1')?.status).toBe('pending');
    expect(o.entry('A').status.kind).toBe('blocked');
    expect(store.listEvents({ kind: 'graph.imported' })).toHaveLength(0);
  });
});

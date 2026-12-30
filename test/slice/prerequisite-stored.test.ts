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
  it('adopts the snapshot, the approval and the release together', async () => {
    const o = await blockedOnB();
    expect(await acceptProposal(o, 'A-p1', {})).toMatchObject({ status: 200, body: { ok: true, unblocked: true } });
    expect(depsOfA(o)).toEqual(['B']);
    expect(store.getProposal('A-p1')?.status).toBe('accepted');
    expect(o.entry('A').status.kind).toBe('unstarted');
    expect(store.getSnapshot()?.content).toMatch(/deps:\n\s+- B/);
    expect(store.listEvents({ kind: 'graph.imported' })).toHaveLength(1);
  });

  it('shows no dependency when the decision fails, and the next daemon adopts the candidate with its approval', async () => {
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
    expect(readProposedGraph(store)?.content).toMatch(/deps:\n\s+- B/);

    const next = daemon();
    await next.loadGraph();
    expect(depsOfA(next)).toEqual(['B']);
    expect(store.getProposal('A-p1')).toMatchObject({ status: 'accepted', nodeId: 'B' });
    expect(next.entry('A').status.kind).toBe('unstarted');
    expect(store.listEvents({ kind: 'graph.imported' })).toHaveLength(1);
  });

  it('puts the previous slot back when the reload is refused, with the proposal pending and no import event', async () => {
    const o = await blockedOnB();
    const before = readProposedGraph(store)!.content;
    vi.spyOn(o, 'loadGraph').mockImplementation(async () => {
      o.restoreGraphRejection({ reasons: ['the candidate was refused'] });
    });
    expect(await acceptProposal(o, 'A-p1', {})).toMatchObject({ status: 409 });
    expect(readProposedGraph(store)?.content).toBe(before);
    expect(store.getProposal('A-p1')?.status).toBe('pending');
    expect(o.entry('A').status.kind).toBe('blocked');
    expect(store.getKv('dependency.approving.A-p1')).toBeFalsy();
    expect(store.listEvents({ kind: 'graph.imported' })).toHaveLength(0);
  });
});

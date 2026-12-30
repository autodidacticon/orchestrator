import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiServer } from '../../src/agent/server.js';
import { defaultConfig } from '../../src/config.js';
import { StoreGraphSource } from '../../src/graph/source.js';
import { parseGraph } from '../../src/graph/load.js';
import { Orchestrator } from '../../src/loop/orchestrator.js';
import { acceptProposal, registerOperatorRoutes } from '../../src/operator/routes.js';
import { InprocRunner } from '../../src/runner/inproc.js';
import { SqliteStore } from '../../src/state/sqlite.js';
import { defaultEntry } from '../../src/state/status.js';
import { PROPOSED_GRAPH_KEY, readProposedGraph, type Store } from '../../src/state/store.js';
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

  it('retries the pending candidate on the next load of the same daemon after the adoption failed', async () => {
    const o = await blockedOnB();
    const spy = vi.spyOn(store, 'updateProposal').mockImplementation(() => {
      throw new Error('daemon stopped');
    });
    await expect(acceptProposal(o, 'A-p1', {})).rejects.toThrow('daemon stopped');
    spy.mockRestore();
    expect(depsOfA(o)).toEqual([]);
    await o.loadGraph();
    expect(depsOfA(o)).toEqual(['B']);
    expect(store.getSnapshot()?.content).toMatch(/deps:\n\s+- B/);
    expect(store.getProposal('A-p1')).toMatchObject({ status: 'accepted', nodeId: 'B' });
    expect(o.entry('A').status.kind).toBe('unstarted');
    expect(store.listEvents({ kind: 'graph.imported' })).toHaveLength(1);
    expect(store.listEvents({ kind: 'graph.rejected' })).toHaveLength(0);
  });

  it('takes the candidate back out of the slot once the task moved on, so neither a tick nor a second accept installs it', async () => {
    const o = await blockedOnB();
    const before = readProposedGraph(store)!.content;
    const spy = vi.spyOn(store, 'updateProposal').mockImplementation(() => {
      throw new Error('daemon stopped');
    });
    await expect(acceptProposal(o, 'A-p1', {})).rejects.toThrow('daemon stopped');
    spy.mockRestore();
    expect(o.unblock('A')).toMatchObject({ ok: true });
    await o.loadGraph();
    expect(depsOfA(o)).toEqual([]);
    expect(o.graphRejected()?.reasons.join(' ')).toContain('abandoned');
    expect(await acceptProposal(o, 'A-p1', {})).toMatchObject({ status: 409 });
    expect(readProposedGraph(store)?.content).toBe(before);
    expect(store.getKv('dependency.approving.A-p1')).toBeFalsy();
    await o.loadGraph();
    expect(depsOfA(o)).toEqual([]);
    expect(o.graphRejected()).toBeUndefined();
    expect(store.listEvents({ kind: 'graph.imported' })).toHaveLength(0);
  });

  it('finishes an interrupted accept before a second dependency accept writes the slot', async () => {
    const o = await blockedOnB();
    store.setEntry('B', {
      ...defaultEntry(1),
      status: { kind: 'blocked', reason: { kind: 'needsPrerequisite', message: 'needs A', prerequisite: { kind: 'task', id: 'A' }, proposal: 'B-p1' } },
    });
    store.createProposal({ id: 'B-p1', kind: 'dependency', edge: { task: 'B', prerequisite: { kind: 'issue', ref: 'GH-1' }, reason: 'vendor' }, taskId: 'B', launchId: 'L2', status: 'pending', payload: { title: 'B', description: 'vendor', acceptanceCriteria: [] }, createdAt: 2 });
    const spy = vi.spyOn(store, 'updateProposal').mockImplementation(() => {
      throw new Error('daemon stopped');
    });
    await expect(acceptProposal(o, 'A-p1', {})).rejects.toThrow('daemon stopped');
    spy.mockRestore();
    expect(await acceptProposal(o, 'B-p1', {})).toMatchObject({ status: 200, body: { ok: true, nodeId: 'GH-1' } });
    expect(store.getProposal('A-p1')?.status).toBe('accepted');
    expect(depsOfA(o)).toEqual(['B']);
    expect([...o.graph().nodes.get('B')!.deps]).toEqual(['GH-1']);
    expect(store.listEvents({ kind: 'graph.imported' }).map((e) => e.payload?.['proposal'])).toEqual(['A-p1', 'B-p1']);
  });

  describe('when another reader overlaps the settling of an interrupted accept', () => {
    interface Io {
      inputRev(o: Orchestrator): Promise<string | undefined>;
      restore(o: Orchestrator, text: string | undefined): Promise<void>;
    }
    const resolveApprovals = async (o: Orchestrator, io: Io): Promise<void> => {
      const mod = (await import(pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/operator/dependency-edges.ts')).href)) as { resolveApprovals(o: Orchestrator, io: Io): Promise<void> };
      return mod.resolveApprovals(o, io);
    };
    const slotRev = async () => readProposedGraph(store)?.rev;

    async function interrupted(): Promise<Orchestrator> {
      const o = await blockedOnB();
      const spy = vi.spyOn(store, 'updateProposal').mockImplementation(() => {
        throw new Error('daemon stopped');
      });
      await expect(acceptProposal(o, 'A-p1', {})).rejects.toThrow('daemon stopped');
      spy.mockRestore();
      return o;
    }

    it('keeps the approved edge when the scheduler adopts the candidate while the input is being read', async () => {
      const o = await interrupted();
      const restore = vi.fn(async () => undefined);
      await resolveApprovals(o, {
        inputRev: async () => {
          const rev = await slotRev();
          await o.loadGraph();
          return rev;
        },
        restore,
      });
      expect(restore).not.toHaveBeenCalled();
      expect(store.getProposal('A-p1')?.status).toBe('accepted');
      expect(depsOfA(o)).toEqual(['B']);
      expect(o.entry('A').status.kind).toBe('unstarted');
      expect(store.getSnapshot()?.content).toMatch(/deps:\n\s+- B/);
    });

    it('leaves a replacement written during the settling in place', async () => {
      const o = await interrupted();
      const replacement = G.replace('id: B, deps: []', 'id: B, deps: [], title: replaced');
      const real = o.loadGraph.bind(o);
      vi.spyOn(o, 'loadGraph').mockImplementation(async () => {
        store.setProposedGraph(parseGraph(replacement).rev, replacement);
        await real();
      });
      const restore = vi.fn(async () => undefined);
      await resolveApprovals(o, { inputRev: slotRev, restore });
      expect(restore).not.toHaveBeenCalled();
      expect(readProposedGraph(store)?.content).toBe(replacement);
      expect(store.getKv('dependency.approving.A-p1')).toBeFalsy();
      expect(store.getProposal('A-p1')?.status).toBe('pending');
      expect(depsOfA(o)).toEqual([]);
    });

    it('refuses a read of the candidate that was in flight when the accept was retired and the proposal rejected', async () => {
      const o = await interrupted();
      const stale = readProposedGraph(store)!;
      expect(o.unblock('A')).toMatchObject({ ok: true });
      await resolveApprovals(o, {
        inputRev: slotRev,
        restore: async (orch, text) => {
          const kept = JSON.parse(text!) as { proposed: string; rejected: string };
          store.setKv(PROPOSED_GRAPH_KEY, kept.proposed);
          store.setKv('graph.rejectedStamp', kept.rejected);
          await orch.loadGraph();
        },
      });
      const source = o.graphSource;
      vi.spyOn(source, 'poll').mockResolvedValueOnce({ content: stale.content, graph: parseGraph(stale.content), stamp: stale.stamp });
      await o.loadGraph();
      expect(depsOfA(o)).toEqual([]);
      expect(store.getSnapshot()?.content).not.toMatch(/deps:\n\s+- B/);
      expect(o.graphRejected()?.reasons.join(' ')).toContain('retired');
    });

    it('keeps the record of the retirement until the candidate is out of the input, so a restart cannot adopt it', async () => {
      const o = await interrupted();
      expect(o.unblock('A')).toMatchObject({ ok: true });
      await expect(
        resolveApprovals(o, {
          inputRev: slotRev,
          restore: async () => {
            throw new Error('daemon stopped');
          },
        }),
      ).rejects.toThrow('daemon stopped');
      expect(store.getKv('dependency.approving.A-p1')).toBeTruthy();
      const next = daemon();
      await next.loadGraph();
      expect(depsOfA(next)).toEqual([]);
      expect(store.getSnapshot()?.content).not.toMatch(/deps:\n\s+- B/);
      expect(store.listEvents({ kind: 'graph.imported' })).toHaveLength(0);
    });
  });
});

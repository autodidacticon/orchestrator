import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { bootstrapCodex, codexBatch, superviseCodex } from '../../src/launch/codex-batch.js';
import { selectDestination } from '../../src/runs/destination.js';
import { setRunId } from '../../src/state/store.js';
import { makeSlice } from '../slice/harness.js';
import { makeHarness, type Harness } from './harness.js';

const graph = 'nodes:\n  - { id: A, deps: [], acceptanceCriteria: [a] }\n  - { id: B, deps: [], acceptanceCriteria: [b] }\n  - { id: C, deps: [A, B], acceptanceCriteria: [c] }';
const owner = { id: 'original', pids: [process.pid], since: 1, session: { host: 'codex' as const, id: randomUUID() } };
type Entry = { launchId: string; name: string; bootstrap: string; model: string; effort: string };
let h: Harness;
let cleanup: (() => void) | undefined;
afterEach(() => { cleanup?.(); cleanup = undefined; });
async function setup() {
  h = makeHarness({ graph, config: { capacity: 2, leaseTtlMs: 300_000, runner: { kind: 'codex', mode: 'pull' } } });
  cleanup = h.cleanup;
  await h.orch.loadGraph();
  setRunId(h.store, 'test');
  h.store.putAttachment(owner);
  selectDestination(h.store, h.orch.config, { destination: 'this-session', repo: h.orch.config.repoPath, runId: 'test' }, owner);
  await h.orch.tick();
}
async function receive(attachment = owner.id) {
  const r = await codexBatch(h.orch, attachment, 2);
  expect(r.status).toBe(200);
  return r.body.batch as Entry[];
}
async function history(entry: Entry, child: string, name = entry.name, parent = owner.session.id) {
  const dir = path.join(h.dir, 'sessions');
  await mkdir(dir, { recursive: true });
  const records = [
    { type: 'session_meta', payload: { id: child, source: { subagent: { thread_spawn: { parent_thread_id: parent, agent_path: '/root/' + name } } } } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'first' } },
    { type: 'turn_context', payload: { model: entry.model, effort: entry.effort } },
  ];
  await writeFile(path.join(dir, 'rollout-fixture-' + child + '.jsonl'), records.map(row => JSON.stringify(row)).join('\n') + '\n');
}
describe('Codex selected-session batch', () => {
  it('issues each launch at most once and releases its brief only to the verified fresh child', async () => {
    await setup();
    const entries = (await Promise.all([receive(), receive()])).flat();
    expect(entries).toHaveLength(2);
    const a = entries.find(e => e.name.startsWith('a_'))!;
    const b = entries.find(e => e.name.startsWith('b_'))!;
    const row = h.store.getLaunch(a.launchId)!;
    expect(Object.keys(a).sort()).toEqual(['bootstrap', 'effort', 'launchId', 'model', 'name']);
    expect(await receive()).toEqual([]);
    expect(await h.orch.agentCall(row.launchId, row.token, 'report', {})).toMatchObject({ status: 403 });
    const child = randomUUID();
    expect(h.orch.bindNativeChild(row.launchId, owner.id, row.worker!.id, child).status).toBe(403);
    expect(h.orch.dispatchReceipt(row.launchId, row.token, 'confirm', child).status).toBe(403);
    const bind = (e: Entry, id: string, reference = e.bootstrap) => bootstrapCodex(h.orch, e.launchId, reference, id, { CODEX_HOME: h.dir });
    expect((await bind(a, child)).status).toBe(202);
    await history(a, child, b.name);
    expect((await bind(a, child)).status).toBe(403);
    await history(a, child);
    expect((await bind(a, child, b.bootstrap)).status).toBe(403);
    expect((await bind(a, child)).body.worktree).toBe(row.worktree);
    expect((await bind(a, child)).body.worktree).toBe(row.worktree);
    expect((await bind(a, randomUUID())).status).toBe(403);
    expect(h.store.listEvents({ kind: 'launch.childBound' })).toHaveLength(1);
    expect(h.orch.recordWorkerUsage(row.launchId, { workerId: row.worker!.id, usage: { costUsd: 0 } }).status).toBe(403);
    const facts = JSON.stringify([h.orch.status(), h.store.listEvents()]);
    for (const secret of [a.bootstrap, b.bootstrap, row.token]) expect(facts).not.toContain(secret);
    // B's spawn receipt was lost. The supervisor fences its old bootstrap before releasing,
    // and replacement preparation allocates an isolated worktree. A continues independently.
    const before = h.launchOf('B');
    h.advance(91_000);
    await superviseCodex(h.orch, { CODEX_HOME: h.dir });
    expect(h.store.getLaunch(before.launchId)?.endReason).toBe('released');
    expect((await bind(b, randomUUID())).status).toBe(403);
    await h.orch.tick();
    const replacement = (await receive())[0]!;
    expect(replacement.name).toMatch(/^b_/);
    expect(h.launchOf('B').worktree).not.toBe(before.worktree);
    expect(replacement.launchId).not.toBe(b.launchId);
    expect(h.launchOf('A').worker?.native?.child).toBe(child);
  });
  it('recovers a pending negotiated receipt at full capacity with the effective profile', async () => {
    const slice = await makeSlice({ listen: false, graph: 'nodes:\n  - { id: T, deps: [], acceptanceCriteria: [t] }',
      config: { capacity: 1, runner: { profileEquivalence: { mode: 'pull-equivalent', allowedTargets: [{ runner: 'codex', provider: 'openai' }] } } } });
    try {
      setRunId(slice.store, 'test');
      slice.store.putAttachment(owner);
      selectDestination(slice.store, slice.config, { destination: 'this-session', runId: 'test', repo: slice.repo }, owner);
      const profile = { protocol: 1, runner: 'codex', inventory: [{ runner: 'codex', author: 'openai', model: 'gpt-6.2-astra',
        effortControl: { kind: 'levels', levels: ['medium'] } }] };
      const receive = () => codexBatch(slice.orch, owner.id, 1, profile);
      expect((await receive()).body.batch).toEqual([]);
      await slice.orch.tick();
      expect((await receive()).body).toMatchObject({ batch: [], preparing: 1 });
      await slice.orch.tick();
      await slice.restart();
      expect((await receive()).body).toMatchObject({ batch: [{ model: 'gpt-6.2-astra', effort: 'medium' }], preparing: 0 });
      expect((await receive()).body.batch).toEqual([]);
      expect(slice.store.listEvents({ kind: 'dispatch.spawning' })).toHaveLength(1);
    } finally { await slice.cleanup(); }
  });
  it('queues work through disconnection and rejects foreign chats and stale bootstrap after stop', async () => {
    await setup();
    h.store.putAttachment({ ...owner, ended: { at: 2, reason: 'disconnected' } });
    h.store.putAttachment({ ...owner, id: 'foreign', session: { host: 'codex', id: randomUUID() } });
    expect((await codexBatch(h.orch, 'foreign', 2)).status).toBe(409);
    expect(h.store.listEvents({ kind: 'launch.claimed' })).toHaveLength(0);
    h.store.putAttachment({ ...owner, id: 'reconnected' });
    const entries = await receive('reconnected');
    expect(entries).toHaveLength(2);
    expect(await receive('reconnected')).toEqual([]);
    await h.orch.cancel('A', 'stop fixture');
    const a = entries.find(e => e.name.startsWith('a_'))!;
    expect((await bootstrapCodex(h.orch, a.launchId, a.bootstrap, randomUUID())).status).toBeGreaterThanOrEqual(400);
  });
});

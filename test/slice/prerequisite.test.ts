import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { gitIn, makeSlice, type SliceHarness } from './harness.js';

let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

async function http(h: SliceHarness, method: 'GET' | 'POST', route: string, body?: Record<string, unknown>) {
  const res = await fetch(`${h.orch.apiBaseUrl}${route}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function commitIn(h: SliceHarness, taskId: string, file: string): string {
  const l = h.launchOf(taskId);
  gitIn(l.worktree, 'commit', '-q', '--allow-empty', '-m', `${taskId}: ${file}`);
  return gitIn(l.worktree, 'rev-parse', 'HEAD').trim();
}

const prerequisite = (h: SliceHarness, taskId: string, body: Record<string, unknown>) => {
  const l = h.launchOf(taskId);
  return h.orch.agentCall(l.launchId, l.token, 'prerequisite', body);
};

const G = `nodes:
  - { id: A, deps: [], behavior: hang, scope: ["src/**"], description: d, acceptanceCriteria: [a] }
  - { id: B, deps: [], behavior: hang, scope: ["src/**"], description: d, acceptanceCriteria: [a] }
  - { id: D, deps: [A], behavior: hang, description: d, acceptanceCriteria: [a] }
`;

describe('a worker reports a found prerequisite', () => {
  it('blocks the task with its work kept, frees capacity and scope, proposes the edge, and resumes from the branch once the accepted prerequisite is done', async () => {
    h = await makeSlice({ graph: G, config: { capacity: 1, leaseTtlMs: 60_000 }, fileGraph: true });
    await h.orch.tick();
    expect(h.orch.entry('A').status.kind).toBe('running');
    expect(h.orch.entry('B').status.kind).toBe('unstarted');

    expect((await prerequisite(h, 'A', { seq: 1, prerequisite: { kind: 'task', id: 'NOPE' }, message: 'm' })).status).toBe(400);
    expect((await prerequisite(h, 'A', { seq: 1, prerequisite: { kind: 'task', id: 'A' }, message: 'm' })).status).toBe(400);
    expect((await prerequisite(h, 'A', { seq: 1, prerequisite: { kind: 'task', id: 'D' }, message: 'm' })).status).toBe(400);
    expect((await prerequisite(h, 'A', { seq: 1, prerequisite: { kind: 'task', id: 'B' }, message: '' })).status).toBe(400);
    expect(h.orch.entry('A').status.kind).toBe('running');
    expect(h.store.listProposals()).toEqual([]);

    const sha = commitIn(h, 'A', 'half-done');
    const first = await prerequisite(h, 'A', { seq: 1, prerequisite: { kind: 'task', id: 'B' }, message: 'needs the schema B adds' });
    expect(first).toMatchObject({ status: 200, body: { accepted: true, outcome: 'blocked', kind: 'needsPrerequisite', proposal: 'A-p1', sealedSha: sha, kept: true } });
    const replay = await prerequisite(h, 'A', { seq: 1, prerequisite: { kind: 'task', id: 'B' }, message: 'needs the schema B adds' });
    expect(replay).toEqual(first);

    const entry = h.orch.entry('A');
    expect(entry.status).toMatchObject({ kind: 'blocked', reason: { kind: 'needsPrerequisite', prerequisite: { kind: 'task', id: 'B' }, message: 'needs the schema B adds' } });
    expect(entry.attempts).toBe(0);
    expect(entry.lease).toBeUndefined();
    expect(entry.carry?.interrupted).toMatchObject({ priorBranch: h.launchOf('A').branch, headSha: sha });
    expect(h.store.getProposal('A-p1')).toMatchObject({ kind: 'dependency', status: 'pending', taskId: 'A', launchId: h.launchOf('A').launchId, edge: { task: 'A', prerequisite: { kind: 'task', id: 'B' }, reason: 'needs the schema B adds' } });
    expect(h.orch.status().proposals).toEqual([{ id: 'A-p1', taskId: 'A', title: 'A waits on B' }]);

    await h.waitFor(() => h!.orch.entry('B').status.kind === 'running', 20_000);
    expect(h.orch.entry('A').status.kind).toBe('blocked');

    const accepted = await http(h, 'POST', '/v1/proposals/A-p1/accept', {});
    expect(accepted.body).toMatchObject({ ok: true, nodeId: 'B', dependency: { task: 'A', dependsOn: 'B' }, unblocked: true, accepted: true });
    expect([...h.orch.graph().nodes.get('A')!.deps]).toEqual(['B']);
    expect(h.orch.entry('A').status.kind).toBe('unstarted');
    expect(h.orch.entry('A').carry?.interrupted?.headSha).toBe(sha);
    expect(h.store.getProposal('A-p1')).toMatchObject({ status: 'accepted', nodeId: 'B' });
    expect(await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).toMatchObject({ body: { ok: true, duplicate: true, written: false } });

    await h.orch.tick();
    expect(h.orch.entry('A').status.kind).toBe('unstarted');
    const b = h.launchOf('B');
    gitIn(b.worktree, 'commit', '-q', '--allow-empty', '-m', 'B work');
    await h.orch.agentCall(b.launchId, b.token, 'report', { seq: 1, kind: 'submit', summary: 'B', acceptance: [{ criterion: 'a', evidence: 'checked' }] });
    await h.waitFor(() => h!.orch.entry('A').status.kind === 'running', 20_000);
    expect(h.orch.entry('A').attempts).toBe(0);
    const brief = readFileSync(path.join(h.launchOf('A').worktree, '.orchestrator', 'brief.md'), 'utf8');
    expect(brief).toContain(sha);
    expect(brief).toContain('waiting on prerequisite B');
  }, 90_000);

  it('keeps nothing when the launch added no commits, and an outside issue becomes an open external node that holds the task until it is marked done', async () => {
    h = await makeSlice({ graph: 'nodes:\n  - { id: C, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }\n', config: { leaseTtlMs: 60_000 }, fileGraph: true });
    await h.orch.tick();
    expect((await prerequisite(h, 'C', { seq: 1, prerequisite: { kind: 'issue', ref: '  ' }, message: 'm' })).status).toBe(400);
    const res = await prerequisite(h, 'C', { seq: 1, prerequisite: { kind: 'issue', ref: 'GH-9' }, message: 'waits on the vendor fix' });
    expect(res.body).toMatchObject({ outcome: 'blocked', kept: false });
    expect(h.orch.entry('C').carry?.interrupted).toBeUndefined();

    const accepted = await http(h, 'POST', '/v1/proposals/C-p1/accept', {});
    expect(accepted.body).toMatchObject({ ok: true, nodeId: 'GH-9', accepted: true });
    expect(h.orch.graph().nodes.get('GH-9')).toMatchObject({ kind: 'external', done: false });
    expect([...h.orch.graph().nodes.get('C')!.deps]).toEqual(['GH-9']);
    await h.orch.tick();
    expect(h.orch.entry('C').status.kind).toBe('unstarted');
    expect(h.orch.status().byStatus.running ?? []).toEqual([]);
  }, 60_000);

  it('leaves the task blocked when the operator rejects the edge, and refuses to accept it once the task moved on', async () => {
    h = await makeSlice({ graph: G, config: { capacity: 2, leaseTtlMs: 60_000 }, fileGraph: true });
    await h.orch.tick();
    expect(h.orch.entry('B').status.kind).toBe('unstarted');
    await prerequisite(h, 'A', { seq: 1, prerequisite: { kind: 'task', id: 'B' }, message: 'needs B' });
    await h.waitFor(() => h!.orch.entry('B').status.kind === 'running', 20_000);
    expect((await http(h, 'POST', '/v1/proposals/A-p1/reject', { note: 'not needed' })).body).toMatchObject({ ok: true, rejected: true });
    expect(h.orch.entry('A').status.kind).toBe('blocked');
    expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).status).toBe(409);
    expect([...h.orch.graph().nodes.get('A')!.deps]).toEqual([]);
  }, 60_000);
});

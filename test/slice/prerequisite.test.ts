import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prerequisiteBodySchema } from '../../src/agent/contract.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Launch } from '../../src/state/store.js';
import { gitIn, makeSlice, type SliceHarness, tsxLoader } from './harness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

async function http(h: SliceHarness, method: 'GET' | 'POST' | 'PUT', route: string, body?: Record<string, unknown>, token?: string) {
  const res = await fetch(`${h.orch.apiBaseUrl}${route}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function commitFile(h: SliceHarness, taskId: string, file: string, content: string): string {
  const l = h.launchOf(taskId);
  writeFileSync(path.join(l.worktree, file), content);
  gitIn(l.worktree, 'add', file);
  gitIn(l.worktree, 'commit', '-q', '-m', `${taskId}: ${file}`);
  return gitIn(l.worktree, 'rev-parse', 'HEAD').trim();
}

const prerequisite = (h: SliceHarness, launch: Launch, body: Record<string, unknown>, token = launch.token) =>
  http(h, 'POST', `/v1/launches/${launch.launchId}/prerequisite`, body, token);
const need = (id: string) => ({ kind: 'task', id });
const proposals = async (h: SliceHarness, status = 'pending') => ((await http(h, 'GET', `/v1/proposals?status=${status}`)).body['proposals'] as Array<Record<string, unknown>>);

async function submit(h: SliceHarness, taskId: string): Promise<void> {
  const l = h.launchOf(taskId);
  gitIn(l.worktree, 'commit', '-q', '--allow-empty', '-m', `${taskId} work`);
  await h.orch.agentCall(l.launchId, l.token, 'report', { seq: 1, kind: 'submit', summary: taskId, acceptance: [{ criterion: 'a', evidence: 'checked' }] });
}

const node = (id: string, extra = '') => `  - { id: ${id}, deps: [], behavior: hang, description: d, acceptanceCriteria: [a]${extra} }\n`;
const G1 = `nodes:\n${node('A', ', scope: ["src/**"]')}${node('B', ', scope: ["src/**"]')}  - { id: D, deps: [A], behavior: hang, description: d, acceptanceCriteria: [a] }\n`;
const G = `nodes:\n${node('A', ', scope: ["src/**"]')}${node('B', ', scope: ["src/**"]')}  - { id: D, deps: [A], behavior: hang, description: d, acceptanceCriteria: [a] }\n${node('E')}`;

describe('a worker reports a found prerequisite', () => {
  it('seals real work over the worker route, blocks the task, frees capacity and scope, answers a replay after the launch ended, and resumes from the kept branch once the accepted prerequisite is done', async () => {
    h = await makeSlice({ graph: G1, config: { capacity: 1, leaseTtlMs: 60_000 }, fileGraph: true });
    await h.orch.tick();
    const launch = h.launchOf('A');
    expect(h.orch.entry('B').status.kind).toBe('unstarted');

    for (const bad of [
      { prerequisite: need('NOPE'), message: 'm' },
      { prerequisite: need('A'), message: 'm' },
      { prerequisite: need('D'), message: 'm' },
      { prerequisite: need('B'), message: '  ' },
      { prerequisite: { kind: 'issue', ref: ' ' }, message: 'm' },
    ]) expect((await prerequisite(h, launch, { seq: 1, ...bad })).status).toBe(400);
    expect((await prerequisite(h, launch, { seq: 1, prerequisite: need('B'), message: 'm' }, 'wrong')).status).toBe(401);
    expect(h.orch.entry('A').status.kind).toBe('running');

    writeFileSync(path.join(launch.worktree, 'work.txt'), 'half done\n');
    const dirty = await prerequisite(h, launch, { seq: 1, prerequisite: need('B'), message: 'needs the schema B adds' });
    expect(dirty).toMatchObject({ status: 409, body: { error: 'dirtyWorktree' } });
    expect(h.orch.entry('A').status.kind).toBe('running');

    const sha = commitFile(h, 'A', 'work.txt', 'half done\n');
    const first = await prerequisite(h, launch, { seq: 1, prerequisite: need('B'), message: 'needs the schema B adds' });
    expect(first).toMatchObject({ status: 200, body: { accepted: true, outcome: 'blocked', kind: 'needsPrerequisite', proposal: 'A-p1', sealedSha: sha, kept: true } });
    const entry = h.orch.entry('A');
    expect(entry.status).toMatchObject({ kind: 'blocked', reason: { kind: 'needsPrerequisite', prerequisite: need('B'), proposal: 'A-p1' } });
    expect(entry.attempts).toBe(0);
    expect(entry.lease).toBeUndefined();
    expect(entry.carry?.interrupted).toMatchObject({ priorBranch: launch.branch, headSha: sha });
    expect(await proposals(h)).toMatchObject([{ id: 'A-p1', kind: 'dependency', taskId: 'A', launchId: launch.launchId, edge: { task: 'A', prerequisite: need('B'), reason: 'needs the schema B adds' } }]);

    await h.waitFor(() => h!.orch.entry('B').status.kind === 'running', 20_000);
    await h.waitFor(() => h!.store.getLaunch(launch.launchId)?.status === 'ended', 20_000);
    expect(existsSync(launch.worktree)).toBe(false);
    expect(gitIn(h.repo, 'show', `${launch.branch}:work.txt`).trim()).toBe('half done');
    expect(await prerequisite(h, launch, { seq: 1, prerequisite: need('B'), message: 'needs the schema B adds' })).toEqual(first);
    expect((await prerequisite(h, launch, { seq: 2, prerequisite: need('B'), message: 'again' })).status).toBe(401);
    expect((await prerequisite(h, launch, { seq: 1, prerequisite: need('B'), message: 'm' }, 'wrong')).status).toBe(401);

    const accepted = await http(h, 'POST', '/v1/proposals/A-p1/accept', {});
    expect(accepted.body).toMatchObject({ ok: true, nodeId: 'B', dependency: { task: 'A', dependsOn: 'B' }, unblocked: true, accepted: true });
    expect([...h.orch.graph().nodes.get('A')!.deps]).toEqual(['B']);
    expect(h.orch.entry('A').status.kind).toBe('unstarted');
    expect(h.orch.entry('A').carry?.interrupted?.headSha).toBe(sha);
    expect(await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).toMatchObject({ body: { ok: true, duplicate: true, written: false } });

    await h.orch.tick();
    expect(h.orch.entry('A').status.kind).toBe('unstarted');
    await submit(h, 'B');
    await h.waitFor(() => h!.orch.entry('A').status.kind === 'running', 20_000);
    expect(h.orch.entry('A').attempts).toBe(0);
    const brief = readFileSync(path.join(h.launchOf('A').worktree, '.orchestrator', 'brief.md'), 'utf8');
    expect(brief).toContain(sha);
    expect(brief).toContain('waiting on prerequisite B');
  }, 90_000);

  it('hands the blocked task\'s scope to an overlapping task even when capacity is spare', async () => {
    h = await makeSlice({ graph: G1, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
    await h.orch.tick();
    expect(h.orch.entry('A').status.kind).toBe('running');
    await h.orch.tick();
    expect(h.orch.entry('B').status.kind).toBe('unstarted');
    await prerequisite(h, h.launchOf('A'), { seq: 1, prerequisite: { kind: 'issue', ref: 'GH-1' }, message: 'needs GH-1' });
    await h.waitFor(() => h!.orch.entry('B').status.kind === 'running', 20_000);
  }, 60_000);

  it('keeps the first diff through a second block that adds no commits', async () => {
    h = await makeSlice({ graph: G, config: { capacity: 2, leaseTtlMs: 60_000 }, fileGraph: true });
    await h.orch.tick();
    const first = h.launchOf('A');
    const sha = commitFile(h, 'A', 'work.txt', 'first diff\n');
    await prerequisite(h, first, { seq: 1, prerequisite: need('B'), message: 'needs B' });
    await http(h, 'POST', '/v1/proposals/A-p1/accept', {});
    await h.waitFor(() => h!.orch.entry('B').status.kind === 'running', 20_000);
    await submit(h, 'B');
    await h.waitFor(() => h!.orch.entry('A').status.kind === 'running' && h!.launchOf('A').launchId !== first.launchId, 20_000);

    const second = h.launchOf('A');
    expect((await prerequisite(h, second, { seq: 1, prerequisite: need('E'), message: 'needs E too' })).body).toMatchObject({ outcome: 'blocked', kept: false });
    expect(h.orch.entry('A').carry?.interrupted).toMatchObject({ priorBranch: first.branch, headSha: sha });
  }, 90_000);

  it('turns an outside issue into an open external node that a tracker import keeps and that holds the task until it is marked done', async () => {
    h = await makeSlice({ graph: `nodes:\n${node('C')}`, config: { leaseTtlMs: 60_000 }, fileGraph: true });
    await h.orch.tick();
    const launch = h.launchOf('C');
    const res = await prerequisite(h, launch, { seq: 1, prerequisite: { kind: 'issue', ref: 'GH-9' }, message: 'waits on the vendor fix' });
    expect(res.body).toMatchObject({ outcome: 'blocked', kept: false });
    expect(h.orch.entry('C').carry?.interrupted).toBeUndefined();

    expect((await http(h, 'POST', '/v1/proposals/C-p1/accept', {})).body).toMatchObject({ ok: true, nodeId: 'GH-9', accepted: true });
    expect(h.orch.graph().nodes.get('GH-9')).toMatchObject({ kind: 'external', done: false });

    const trackerView = `nodes:\n${node('C')}`;
    expect((await http(h, 'PUT', '/v1/graph', { content: trackerView })).body).toMatchObject({ accepted: true });
    expect([...h.orch.graph().nodes.get('C')!.deps]).toEqual(['GH-9']);
    expect(h.orch.graph().nodes.get('GH-9')).toMatchObject({ kind: 'external', done: false });
    await h.orch.tick();
    expect(h.orch.entry('C').status.kind).toBe('unstarted');

    const closed = readFileSync(h.graphPath, 'utf8').replace('done: false', 'done: true');
    expect((await http(h, 'PUT', '/v1/graph', { content: closed })).body).toMatchObject({ accepted: true });
    await h.waitFor(() => h!.orch.entry('C').status.kind === 'running', 20_000);
  }, 60_000);

  it('refuses an issue that names another node, a stale proposal, and a reload that would be refused, leaving the graph file as it was', async () => {
    h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
    await h.orch.tick();
    const launch = h.launchOf('A');
    await prerequisite(h, launch, { seq: 1, prerequisite: { kind: 'issue', ref: 'B' }, message: 'is B the task or the issue?' });
    const fileBefore = readFileSync(h.graphPath, 'utf8');
    expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).status).toBe(409);
    expect(readFileSync(h.graphPath, 'utf8')).toBe(fileBefore);
    expect(h.orch.entry('A').status.kind).toBe('blocked');

    expect(h.orch.unblock('A')).toEqual({ ok: true });
    await h.waitFor(() => h!.orch.entry('A').status.kind === 'running', 20_000);
    await prerequisite(h, h.launchOf('A'), { seq: 1, prerequisite: need('B'), message: 'needs B after all' });
    expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).body).toMatchObject({ ok: false });
    expect(h.orch.entry('A').status).toMatchObject({ kind: 'blocked', reason: { proposal: 'A-p2' } });
    expect([...h.orch.graph().nodes.get('A')!.deps]).toEqual([]);

    await h.waitFor(() => h!.orch.entry('B').status.kind === 'running' && h!.orch.entry('E').status.kind === 'running', 20_000);
    const edited = readFileSync(h.graphPath, 'utf8').replace(/(id: B, deps: )\[\]/, '$1[E]');
    writeFileSync(h.graphPath, edited);
    expect((await http(h, 'POST', '/v1/proposals/A-p2/accept', {})).status).toBe(409);
    expect(readFileSync(h.graphPath, 'utf8')).toBe(edited);
    expect(h.store.getProposal('A-p2')?.status).toBe('pending');
    expect(h.orch.entry('A').status.kind).toBe('blocked');
  }, 90_000);

  it('refuses an outside issue whose id matches a node that names a different issue', async () => {
    h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
    await h.orch.tick();
    await prerequisite(h, h.launchOf('A'), { seq: 1, prerequisite: { kind: 'issue', ref: 'GH-9' }, message: 'needs GH-9' });
    expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', { nodeId: 'GH-8' })).body).toMatchObject({ ok: true, nodeId: 'GH-8' });
    expect(h.orch.graph().nodes.get('GH-8')).toMatchObject({ kind: 'external', done: false });

    await prerequisite(h, h.launchOf('E'), { seq: 1, prerequisite: { kind: 'issue', ref: 'GH-8' }, message: 'needs GH-8' });
    const before = readFileSync(h.graphPath, 'utf8');
    expect(await http(h, 'POST', '/v1/proposals/E-p1/accept', {})).toMatchObject({ status: 409 });
    expect(readFileSync(h.graphPath, 'utf8')).toBe(before);
    expect(h.store.getProposal('E-p1')?.status).toBe('pending');
  }, 60_000);

  it('keeps a closed outside issue closed through a tracker import, and refuses an import that gives its id to another node', async () => {
    h = await makeSlice({ graph: `nodes:\n${node('C')}`, config: { leaseTtlMs: 60_000 }, fileGraph: true });
    await h.orch.tick();
    await prerequisite(h, h.launchOf('C'), { seq: 1, prerequisite: { kind: 'issue', ref: 'GH-9' }, message: 'waits on GH-9' });
    await http(h, 'POST', '/v1/proposals/C-p1/accept', {});
    const closed = readFileSync(h.graphPath, 'utf8').replace('done: false', 'done: true');
    await http(h, 'PUT', '/v1/graph', { content: closed });
    expect(h.orch.graph().nodes.get('GH-9')).toMatchObject({ done: true });

    expect((await http(h, 'PUT', '/v1/graph', { content: `nodes:\n${node('C')}` })).body).toMatchObject({ accepted: true });
    expect(h.orch.graph().nodes.get('GH-9')).toMatchObject({ kind: 'external', done: true });
    expect([...h.orch.graph().nodes.get('C')!.deps]).toEqual(['GH-9']);

    const before = readFileSync(h.graphPath, 'utf8');
    expect((await http(h, 'PUT', '/v1/graph', { content: `nodes:\n${node('GH-9')}${node('C')}` })).status).toBe(409);
    expect(readFileSync(h.graphPath, 'utf8')).toBe(before);
  }, 60_000);

  describe('through the operator MCP server', () => {
    let client: Client | undefined;
    afterEach(async () => {
      await client?.close().catch(() => undefined);
      client = undefined;
    });
    async function operator(h: SliceHarness) {
      client = new Client({ name: 'operator-test', version: '0' });
      await client.connect(new StdioClientTransport({ command: 'node', args: ['--import', tsxLoader, path.resolve(here, '../../src/operator/mcp.ts')], env: { ...(process.env as Record<string, string>), ORCH_URL: h.orch.apiBaseUrl, ORCH_REMOTE: '1' }, stderr: 'pipe' }));
      return async (name: string, args: Record<string, unknown> = {}) => JSON.parse(((await client!.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;
    }
    const issues = (ids: { blocker: string }, state: string) => ({
      root: 'R',
      issues: [
        { id: 'R', title: 'Epic', state: 'open', blockedBy: [] },
        { id: 'C', title: 'C', parent: 'R', state: 'open', description: 'Do C.\n\n## Acceptance criteria\n- a', blockedBy: [] },
        { id: ids.blocker, title: 'Vendor fix', state, blockedBy: [] },
      ],
    });

    for (const [name, ref, nodeId] of [['the issue ref', 'GH-9', undefined], ['another node id', 'uuid-8', 'OPS-8']] as const) {
      it(`releases the task once the refresh closes an approved outside issue under ${name}, with a null import node still a 400`, async () => {
        let now = 1_000_000;
        h = await makeSlice({ graph: `nodes:\n${node('C')}`, config: { leaseTtlMs: 60_000, tracker: { refreshMs: 60_000 } } as never, fileGraph: true, clock: () => now });
        await h.orch.tick();
        await prerequisite(h, h.launchOf('C'), { seq: 1, prerequisite: { kind: 'issue', ref }, message: 'waits on the vendor fix' });
        expect((await http(h, 'POST', '/v1/proposals/C-p1/accept', nodeId ? { nodeId } : {})).body).toMatchObject({ ok: true, nodeId: nodeId ?? ref });
        expect((await http(h, 'PUT', '/v1/graph', { nodes: [null] })).status).toBe(400);
        const call = await operator(h);
        const seen = (state: string, updated: string) => ({ C: { updated: 'u1', state: 'open', title: 'C', blockers: [] }, [ref]: { updated, state, title: 'Vendor fix', blockers: [] } });
        const tracker = { kind: 'linear', workspace: 'acme' };

        expect(await call('import_issues', { ...issues({ blocker: ref }, 'open'), tracker: { ...tracker, observed: seen('open', 'u1') } })).toMatchObject({ accepted: true });
        expect(h.orch.graph().nodes.get(nodeId ?? ref)).toMatchObject({ kind: 'external', done: false });
        await h.orch.tick();
        expect(h.store.listLaunches({ taskId: 'C' })).toHaveLength(1);

        now += 60_000;
        const waited = await call('wait', { until: 'actionable', compact: true, afterSeq: 0, timeoutMs: 0 });
        expect(waited['digest']).toMatchObject({ trackerRefreshDue: true, trackerAcceptedBlockers: [{ task: 'C', ref, node: nodeId ?? ref }] });
        expect(await call('tracker_refreshed', { observed: seen('done', 'u2') })).toMatchObject({ unchanged: false, changed: [ref] });

        expect(await call('import_issues', { ...issues({ blocker: ref }, 'done'), tracker: { ...tracker, observed: seen('done', 'u2') } })).toMatchObject({ accepted: true });
        expect(h.orch.graph().nodes.get(nodeId ?? ref)).toMatchObject({ done: true });
        await h.waitFor(() => h!.store.listLaunches({ taskId: 'C' }).length === 2, 20_000);
      }, 60_000);
    }
  });

  it('admits the task at once when the accepted prerequisite is already done', async () => {
    h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
    await h.orch.tick();
    const first = h.launchOf('A');
    await prerequisite(h, first, { seq: 1, prerequisite: need('B'), message: 'needs B' });
    await h.orch.tick();
    await h.waitFor(() => h!.orch.entry('B').status.kind === 'running', 20_000);
    await submit(h, 'B');
    await h.waitFor(() => h!.orch.entry('B').status.kind === 'done', 20_000);
    expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).body).toMatchObject({ ok: true, unblocked: true });
    await h.waitFor(() => h!.store.listLaunches({ taskId: 'A' }).length === 2, 20_000);
    expect(h.orch.entry('A').attempts).toBe(0);
  }, 60_000);

  it('refuses an import that keeps the dependent but drops its accepted task prerequisite, or gives it a malformed dependency field', async () => {
    h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
    await h.orch.tick();
    await prerequisite(h, h.launchOf('A'), { seq: 1, prerequisite: need('E'), message: 'needs E' });
    await http(h, 'POST', '/v1/proposals/A-p1/accept', {});
    const before = readFileSync(h.graphPath, 'utf8');
    const withoutE = `nodes:\n${node('A', ', scope: ["src/**"]')}${node('B', ', scope: ["src/**"]')}`;
    expect((await http(h, 'PUT', '/v1/graph', { content: withoutE })).status).toBe(409);
    const malformed = `nodes:\n  - { id: A, deps: oops, behavior: hang, description: d, acceptanceCriteria: [a] }\n${node('E')}`;
    expect((await http(h, 'PUT', '/v1/graph', { content: malformed })).status).toBe(400);
    expect(readFileSync(h.graphPath, 'utf8')).toBe(before);
  }, 60_000);

  describe('graph writes in flight', () => {
    async function gatedAccept(h: SliceHarness) {
      await h.orch.tick();
      await prerequisite(h, h.launchOf('A'), { seq: 1, prerequisite: need('B'), message: 'needs B' });
      const real = h.orch.loadGraph.bind(h.orch);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let reached!: () => void;
      const inWrite = new Promise<void>((r) => (reached = r));
      vi.spyOn(h.orch, 'loadGraph').mockImplementation(async () => {
        reached();
        await gate;
        return real();
      });
      const accept = http(h, 'POST', '/v1/proposals/A-p1/accept', {});
      await inWrite;
      return { accept, release };
    }

    it('refuse a reject, a graph import, a manual unblock and a cancel while a dependency is being written, then apply the one decision', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      const before = readFileSync(h.graphPath, 'utf8');
      const { accept, release } = await gatedAccept(h);
      expect((await http(h, 'POST', '/v1/proposals/A-p1/reject', { note: 'no' })).status).toBe(409);
      expect((await http(h, 'PUT', '/v1/graph', { content: before })).status).toBe(409);
      expect(h.orch.unblock('A')).toMatchObject({ ok: false });
      expect(h.orch.cancel('A', 'meanwhile')).toMatchObject({ ok: false });
      expect(h.orch.answer('A', 'go on')).toMatchObject({ ok: false });
      release();
      expect((await accept).body).toMatchObject({ ok: true, unblocked: true });
      expect([...h.orch.graph().nodes.get('A')!.deps]).toEqual(['B']);
      expect(h.store.getProposal('A-p1')?.status).toBe('accepted');
      expect(h.orch.entry('A').status.kind).toBe('unstarted');
    }, 60_000);

    it('restore the exact file and leave the proposal pending when the reload is refused after the write', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await h.orch.tick();
      await prerequisite(h, h.launchOf('A'), { seq: 1, prerequisite: need('B'), message: 'needs B' });
      const before = readFileSync(h.graphPath, 'utf8');
      let calls = 0;
      vi.spyOn(h.orch, 'loadGraph').mockImplementation(async () => {
        if (calls++ === 0) h!.orch.restoreGraphRejection({ reasons: ['the candidate was refused'] });
      });
      const res = await http(h, 'POST', '/v1/proposals/A-p1/accept', {});
      expect(res.status).toBe(409);
      expect(h.orch.graphRejected()).toBeUndefined();
      expect(readFileSync(h.graphPath, 'utf8')).toBe(before);
      expect([...h.orch.graph().nodes.get('A')!.deps]).toEqual([]);
      expect(h.store.getProposal('A-p1')?.status).toBe('pending');
      expect(h.orch.entry('A').status.kind).toBe('blocked');
      expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(0);
    }, 60_000);

    describe('when the approval is interrupted after the graph was written', () => {
      const graphSeen = async (h: SliceHarness) => ((await http(h, 'GET', '/v1/graph')).body['nodes'] as Array<{ id: string; deps: string[] }>).find((n) => n.id === 'A')!.deps;

      /** The decision fails inside the transaction that adopts the candidate, as a stop in the middle of it would: the candidate input is in place and nothing else changed. */
      async function interrupted(h: SliceHarness, accept: Record<string, unknown> = {}, ref?: string) {
        await h.orch.tick();
        await prerequisite(h, h.launchOf('A'), { seq: 1, prerequisite: ref ? { kind: 'issue', ref } : need('B'), message: 'needs it' });
        const spy = vi.spyOn(h.store, 'updateProposal').mockImplementation(() => {
          throw new Error('daemon stopped');
        });
        const res = await http(h, 'POST', '/v1/proposals/A-p1/accept', accept).catch(() => ({ status: 500, body: {} }));
        spy.mockRestore();
        expect(res.status).toBe(500);
        expect(await graphSeen(h)).toEqual([]);
        expect([...h.orch.graph().nodes.get('A')!.deps]).toEqual([]);
        expect(h.store.getSnapshot()?.content).not.toContain(ref ?? 'deps: [B]');
        expect(h.store.getProposal('A-p1')?.status).toBe('pending');
        expect(h.orch.entry('A').status.kind).toBe('blocked');
        expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(0);
      }

      it('shows no dependency until the approval commits, and a reject then finds the proposal already approved', async () => {
        h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
        await interrupted(h);
        const res = await http(h, 'POST', '/v1/proposals/A-p1/reject', { note: 'no' });
        expect(res).toMatchObject({ status: 409, body: { reason: expect.stringContaining('accepted') } });
        expect(h.store.getProposal('A-p1')?.status).toBe('accepted');
        expect(await graphSeen(h)).toEqual(['B']);
        expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(1);
      }, 60_000);

      it('is finished before a second dependency accept writes, so the two never publish together', async () => {
        h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
        await interrupted(h);
        await prerequisite(h, h.launchOf('E'), { seq: 1, prerequisite: need('B'), message: 'E needs B too' });
        expect((await http(h, 'POST', '/v1/proposals/E-p1/accept', {})).body).toMatchObject({ ok: true, unblocked: true });
        expect(h.store.getProposal('A-p1')?.status).toBe('accepted');
        expect(h.store.getProposal('E-p1')?.status).toBe('accepted');
        const graph = (await http(h, 'GET', '/v1/graph')).body['nodes'] as Array<{ id: string; deps: string[] }>;
        expect(graph.find((n) => n.id === 'A')!.deps).toEqual(['B']);
        expect(graph.find((n) => n.id === 'E')!.deps).toEqual(['B']);
        const imports = h.store.listEvents({ kind: 'graph.imported' }).map((e) => e.payload?.['proposal']);
        expect(imports).toEqual(['A-p1', 'E-p1']);
      }, 60_000);

      it('is finished before a follow-up accept writes', async () => {
        h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
        await interrupted(h);
        h.store.createProposal({ id: 'E-p1', taskId: 'E', launchId: 'L-E', status: 'pending', payload: { title: 'more', description: 'more work', acceptanceCriteria: ['done'] }, createdAt: 1 });
        expect((await http(h, 'POST', '/v1/proposals/E-p1/accept', { nodeId: 'F' })).body).toMatchObject({ ok: true, nodeId: 'F' });
        expect(h.store.getProposal('A-p1')?.status).toBe('accepted');
        expect(await graphSeen(h)).toEqual(['B']);
        expect(h.orch.graph().nodes.has('F')).toBe(true);
      }, 60_000);

      it('is finished before a graph import writes, and the import carries the approved edge', async () => {
        h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
        await interrupted(h);
        expect((await http(h, 'PUT', '/v1/graph', { content: G })).status).toBe(200);
        expect(h.store.getProposal('A-p1')?.status).toBe('accepted');
        expect(await graphSeen(h)).toEqual(['B']);
      }, 60_000);

      it('is not installed by a tick or a restart once the task moved on, before any proposal call', async () => {
        h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
        await interrupted(h);
        expect(h.orch.unblock('A')).toMatchObject({ ok: true });
        await h.orch.tick();
        expect(await graphSeen(h)).toEqual([]);
        expect(h.orch.graphRejected()?.reasons.join(' ')).toContain('abandoned');
        await h.restart({ freshStore: true });
        expect(await graphSeen(h)).toEqual([]);
        expect(h.store.getProposal('A-p1')?.status).toBe('pending');
        expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(0);
      }, 60_000);

      it('keeps the restart guard when the graph file cannot be read during the cleanup', async () => {
        h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
        await interrupted(h);
        expect(h.orch.unblock('A')).toMatchObject({ ok: true });
        chmodSync(h.graphPath, 0o000);
        try {
          const res = await http(h, 'POST', '/v1/proposals/A-p1/reject', { note: 'moved on' }).catch(() => ({ status: 500, body: {} }));
          expect(res.status).toBe(500);
        } finally {
          chmodSync(h.graphPath, 0o644);
        }
        expect(h.store.getKv('dependency.approving.A-p1')).toBeTruthy();
        await h.restart({ freshStore: true });
        expect(await graphSeen(h)).toEqual([]);
        expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(0);
      }, 60_000);

      it('lets a reject through once a replacement graph took the candidate away while the task stayed blocked', async () => {
        h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
        await interrupted(h);
        const replacement = `nodes:\n${node('A', ', scope: ["src/**"]')}${node('E')}`;
        writeFileSync(h.graphPath, replacement);
        await h.orch.loadGraph();
        expect((await http(h, 'POST', '/v1/proposals/A-p1/reject', { note: 'target gone' })).body).toMatchObject({ ok: true, rejected: true });
      }, 60_000);

      it('is adopted with its approval by the next daemon, once, and a later accept answers as a duplicate', async () => {
        h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
        await interrupted(h);
        await h.restart({ freshStore: true });
        expect(h.store.getProposal('A-p1')).toMatchObject({ status: 'accepted', nodeId: 'B' });
        expect(await graphSeen(h)).toEqual(['B']);
        expect(h.orch.entry('A').status.kind).toBe('unstarted');
        expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).body).toMatchObject({ ok: true, duplicate: true });
        expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(1);
      }, 60_000);

      it('is finished by a repeated accept, which keeps the node the first one chose for an outside issue', async () => {
        h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
        await interrupted(h, { nodeId: 'OPS-9' }, 'GH-9');
        const again = await http(h, 'POST', '/v1/proposals/A-p1/accept', { nodeId: 'OTHER-9' });
        expect(again.body).toMatchObject({ ok: true, nodeId: 'OPS-9', unblocked: true });
        expect([...h.orch.graph().nodes.keys()]).not.toContain('OTHER-9');
        expect(await graphSeen(h)).toEqual(['OPS-9']);
        expect(h.store.getProposal('A-p1')?.status).toBe('accepted');
        expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(1);
      }, 60_000);

      it('is taken back out of the input, and the proposal can be rejected, once the task was unblocked before the candidate was adopted', async () => {
        h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
        const before = readFileSync(h.graphPath, 'utf8');
        await interrupted(h);
        expect(readFileSync(h.graphPath, 'utf8')).not.toBe(before);
        expect(h.orch.unblock('A')).toMatchObject({ ok: true });
        expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).status).toBe(409);
        expect(readFileSync(h.graphPath, 'utf8')).toBe(before);
        expect((await http(h, 'POST', '/v1/proposals/A-p1/reject', { note: 'moved on' })).body).toMatchObject({ ok: true, rejected: true });
        await h.orch.loadGraph();
        expect(await graphSeen(h)).toEqual([]);
        expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(0);
      }, 60_000);

      it('does not treat an edge that arrived by an ordinary import as the operator approving it', async () => {
        h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
        await h.orch.tick();
        await prerequisite(h, h.launchOf('A'), { seq: 1, prerequisite: need('B'), message: 'needs B' });
        const imported = readFileSync(h.graphPath, 'utf8').replace('{ id: A, deps: []', '{ id: A, deps: [B]');
        expect(imported).not.toBe(readFileSync(h.graphPath, 'utf8'));
        expect((await http(h, 'PUT', '/v1/graph', { content: imported })).status).toBe(200);
        expect(await graphSeen(h)).toEqual(['B']);
        await h.restart({ freshStore: true });
        expect(h.store.getProposal('A-p1')?.status).toBe('pending');
        expect(h.orch.entry('A').status.kind).toBe('blocked');
        expect((await http(h, 'POST', '/v1/proposals/A-p1/reject', { note: 'not wanted' })).body).toMatchObject({ ok: true, rejected: true });
        expect(h.orch.entry('A').status.kind).toBe('blocked');
      }, 60_000);

      it('commits the snapshot, the proposal and the release together: a release that fails refuses the adoption', async () => {
        h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
        await h.orch.tick();
        await prerequisite(h, h.launchOf('A'), { seq: 1, prerequisite: need('B'), message: 'needs B' });
        const spy = vi.spyOn(h.orch, 'unblock').mockImplementation(() => {
          throw new Error('release failed');
        });
        await http(h, 'POST', '/v1/proposals/A-p1/accept', {}).catch(() => undefined);
        spy.mockRestore();
        expect(await graphSeen(h)).toEqual([]);
        expect(h.store.getProposal('A-p1')?.status).toBe('pending');
        expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(0);
      }, 60_000);
    });
  });

  it('rejecting the edge leaves the task blocked and the graph unchanged', async () => {
    h = await makeSlice({ graph: G, config: { capacity: 2, leaseTtlMs: 60_000 }, fileGraph: true });
    await h.orch.tick();
    await prerequisite(h, h.launchOf('A'), { seq: 1, prerequisite: need('B'), message: 'needs B' });
    expect((await http(h, 'POST', '/v1/proposals/A-p1/reject', { note: 'not needed' })).body).toMatchObject({ ok: true, rejected: true });
    expect(h.orch.entry('A').status.kind).toBe('blocked');
    expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).status).toBe(409);
    expect([...h.orch.graph().nodes.get('A')!.deps]).toEqual([]);
  }, 60_000);
});

describe('the prerequisite request and tool lists', () => {
  it('refuses a blank message or reference in the one shared shape', () => {
    expect(prerequisiteBodySchema.safeParse({ seq: 1, prerequisite: need('B'), message: 'why' }).success).toBe(true);
    expect(prerequisiteBodySchema.safeParse({ seq: 1, prerequisite: need('B'), message: '  ' }).success).toBe(false);
    expect(prerequisiteBodySchema.safeParse({ seq: 1, prerequisite: { kind: 'issue', ref: ' ' }, message: 'why' }).success).toBe(false);
  });
});

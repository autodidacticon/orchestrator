import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prerequisiteBodySchema } from '../../src/agent/contract.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { trackerOf, type Launch } from '../../src/state/store.js';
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
    expect(h.orch.graph().nodes.get('GH-9')).toMatchObject({ kind: 'external', done: false });
    const closed = `nodes:\n${node('C')}  - { id: GH-9, kind: external, issue: GH-9, done: true, deps: [] }\n`;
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

  describe('the approval commits to the active graph and never rewrites the graph input', () => {
    const graphSeen = async (h: SliceHarness) => ((await http(h, 'GET', '/v1/graph')).body['nodes'] as Array<{ id: string; deps: string[] }>).find((n) => n.id === 'A')!.deps;

    async function blockedOnB(h: SliceHarness) {
      await h.orch.tick();
      await prerequisite(h, h.launchOf('A'), { seq: 1, prerequisite: need('B'), message: 'needs B' });
    }

    it('leaves the input file byte for byte as it was while the graph, the decision and the release land together', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      const before = readFileSync(h.graphPath, 'utf8');
      expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).body).toMatchObject({ ok: true, unblocked: true, written: false });
      expect(readFileSync(h.graphPath, 'utf8')).toBe(before);
      expect(await graphSeen(h)).toEqual(['B']);
      expect(h.store.getSnapshot()?.content).toMatch(/deps:\n\s+- B/);
      expect(h.store.getProposal('A-p1')).toMatchObject({ status: 'accepted', nodeId: 'B' });
      expect(h.orch.entry('A').status.kind).toBe('unstarted');
      expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(1);
    }, 60_000);

    it('keeps an edit made to the input after the approval, and the approved edge with it, across loads and a restart', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      await http(h, 'POST', '/v1/proposals/A-p1/accept', {});
      const edited = `${readFileSync(h.graphPath, 'utf8')}${node('F')}`;
      writeFileSync(h.graphPath, edited);
      await h.orch.loadGraph();
      expect(h.orch.graph().nodes.has('F')).toBe(true);
      expect(await graphSeen(h)).toEqual(['B']);
      expect(readFileSync(h.graphPath, 'utf8')).toBe(edited);
      await h.restart({ freshStore: true });
      expect(h.orch.graph().nodes.has('F')).toBe(true);
      expect(await graphSeen(h)).toEqual(['B']);
      expect(h.orch.entry('A').status.kind).toBe('unstarted');
      expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(1);
    }, 60_000);

    it('a file read that finished before the decision cannot undo an approval, while a fresh write read afterwards is adopted with the edge', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      const staleRead = await h.orch.graphSource.poll(undefined);
      expect(staleRead).toBeDefined();
      const poll = vi.spyOn(h.orch.graphSource, 'poll');
      await http(h, 'POST', '/v1/proposals/A-p1/accept', {});
      poll.mockResolvedValueOnce(staleRead);
      await h.orch.loadGraph();
      expect(await graphSeen(h)).toEqual(['B']);
      expect(h.orch.entry('A').status.kind).toBe('unstarted');
      poll.mockRestore();
      writeFileSync(h.graphPath, `${readFileSync(h.graphPath, 'utf8')}${node('F')}`);
      await h.orch.loadGraph();
      expect(h.orch.graph().nodes.has('F')).toBe(true);
      expect(await graphSeen(h)).toEqual(['B']);
    }, 60_000);

    it('refuses an approval whose task is no longer in the graph input, committing neither the decision nor an event', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      writeFileSync(h.graphPath, `nodes:\n${node('B', ', scope: ["src/**"]')}${node('E')}`);
      expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).status).toBe(409);
      expect(h.store.getProposal('A-p1')?.status).toBe('pending');
      expect(h.orch.entry('A').status.kind).toBe('blocked');
      expect(h.store.listEvents({ kind: 'operator.acceptProposal' })).toEqual([]);
    }, 60_000);

    it('fails an approval whose graph file cannot be read instead of building it on the active graph', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      rmSync(h.graphPath);
      mkdirSync(h.graphPath);
      expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {}).catch(() => ({ status: 500 }))).status).toBe(500);
      expect(h.store.getProposal('A-p1')?.status).toBe('pending');
      expect(h.orch.entry('A').status.kind).toBe('blocked');
    }, 60_000);

    it('records the operator acceptance with the approval, and a cycle an edit later closes through the edge is rejected without stopping the tick', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      await http(h, 'POST', '/v1/proposals/A-p1/accept', {});
      expect(h.store.listEvents({ kind: 'operator.acceptProposal' })).toMatchObject([{ taskId: 'A', payload: { id: 'A-p1', nodeId: 'B' } }]);
      const cyclic = G.replace('id: B, deps: []', 'id: B, deps: [A]');
      writeFileSync(h.graphPath, cyclic);
      await h.orch.loadGraph();
      await h.orch.tick();
      expect(h.orch.graphRejected()?.reasons.join(' ')).toMatch(/cycle/i);
      expect(await graphSeen(h)).toEqual(['B']);
    }, 60_000);

    it('a file read that finished before a rejection installs no edge', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      const staleRead = await h.orch.graphSource.poll(undefined);
      const poll = vi.spyOn(h.orch.graphSource, 'poll');
      expect((await http(h, 'POST', '/v1/proposals/A-p1/reject', { note: 'no' })).status).toBe(200);
      poll.mockResolvedValueOnce(staleRead);
      await h.orch.loadGraph();
      expect(await graphSeen(h)).toEqual([]);
      expect(h.store.getProposal('A-p1')?.status).toBe('rejected');
    }, 60_000);

    it('shows no dependency before the accept: a load, a tick and a restart see the input without it', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      await h.orch.loadGraph();
      await h.orch.tick();
      await h.restart({ freshStore: true });
      expect(await graphSeen(h)).toEqual([]);
      expect(h.orch.entry('A').status.kind).toBe('blocked');
    }, 60_000);

    it('commits nothing when the decision fails inside the transaction, and a retry then succeeds', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      const snapshot = h.store.getSnapshot()!.content;
      const spy = vi.spyOn(h.orch, 'unblock').mockImplementation(() => {
        throw new Error('release failed');
      });
      expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {}).catch(() => ({ status: 500 }))).status).toBe(500);
      spy.mockRestore();
      expect(h.store.getSnapshot()?.content).toBe(snapshot);
      expect(await graphSeen(h)).toEqual([]);
      expect(h.store.getProposal('A-p1')?.status).toBe('pending');
      expect(h.orch.entry('A').status.kind).toBe('blocked');
      expect(h.store.listEvents({ kind: 'graph.imported' })).toHaveLength(0);
      expect(h.store.listEvents({ kind: 'operator.acceptProposal' })).toEqual([]);
      expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).body).toMatchObject({ ok: true, unblocked: true });
      expect(await graphSeen(h)).toEqual(['B']);
    }, 60_000);

    it('refuses an approval prepared from bytes older than a graph the daemon adopted meanwhile, keeping that edit and the block', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      const stage = h.orch.stageDecision.bind(h.orch);
      vi.spyOn(h.orch, 'stageDecision').mockImplementationOnce(async (task, fn) => {
        writeFileSync(h!.graphPath, `${readFileSync(h!.graphPath, 'utf8')}${node('F')}`);
        await h!.orch.loadGraph();
        return stage(task, fn);
      });
      expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).status).toBe(409);
      expect(h.orch.graph().nodes.has('F')).toBe(true);
      expect(h.store.getProposal('A-p1')?.status).toBe('pending');
      expect(h.orch.entry('A').status.kind).toBe('blocked');
      expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).body).toMatchObject({ ok: true, unblocked: true });
      expect(h.orch.graph().nodes.has('F')).toBe(true);
    }, 60_000);

    it('discards a scheduler read that finished after an approval committed a newer graph, so no adopted edit or edge is lost', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      writeFileSync(h.graphPath, `${readFileSync(h.graphPath, 'utf8')}${node('F')}`);
      const real = h.orch.graphSource.poll.bind(h.orch.graphSource);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let read!: () => void;
      const readDone = new Promise<void>((r) => (read = r));
      vi.spyOn(h.orch.graphSource, 'poll').mockImplementationOnce(async (known) => {
        const old = await real(known);
        read();
        await gate;
        return old;
      });
      const late = h.orch.loadGraph();
      await readDone;
      writeFileSync(h.graphPath, `${readFileSync(h.graphPath, 'utf8')}${node('H')}`);
      expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).body).toMatchObject({ ok: true, unblocked: true });
      release();
      await late;
      expect(h.orch.graph().nodes.has('H')).toBe(true);
      expect(await graphSeen(h)).toEqual(['B']);
      await h.orch.loadGraph();
      expect(h.orch.graph().nodes.has('F')).toBe(true);
      expect(h.orch.graph().nodes.has('H')).toBe(true);
    }, 60_000);

    it('keeps the rejection a write\'s own reload raises even when the write matches the active graph', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      const active = readFileSync(h.graphPath, 'utf8');
      const tracker = { kind: 'linear', workspace: 'acme' };
      const sig = (updated: string) => ({ A: { updated, state: 'open', title: 'A', blockers: [] } });
      await http(h, 'PUT', '/v1/graph', { content: active, tracker: { ...tracker, observed: sig('u1') } });
      const kept = trackerOf(h.store)?.observed;
      expect(kept).toBeDefined();
      vi.spyOn(h.orch.graphSource, 'poll').mockRejectedValueOnce(new Error('graph file vanished'));
      const answer = await http(h, 'PUT', '/v1/graph', { content: active, tracker: { ...tracker, observed: sig('u2') } });
      expect(answer.body).toMatchObject({ accepted: false, reasonCodes: ['graphReadFailed'] });
      expect(h.orch.graphRejected()?.reasons.join(' ')).toContain('vanished');
      expect(trackerOf(h.store)?.observed).toEqual(kept);
    }, 60_000);

    it('answers a malformed graph input with the ordinary validation response and commits nothing', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      for (const bad of ['nodes: [null]\n', 'nodes: [\n']) {
        writeFileSync(h.graphPath, bad);
        expect((await http(h, 'POST', '/v1/proposals/A-p1/accept', {})).status).toBe(400);
        expect(h.store.getProposal('A-p1')?.status).toBe('pending');
      }
      expect(h.orch.entry('A').status.kind).toBe('blocked');
    }, 60_000);

    it('clears an earlier rejection when a valid write normalizes to the active graph', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      const active = readFileSync(h.graphPath, 'utf8');
      writeFileSync(h.graphPath, active.replace('deps: []', 'deps: [Z]'));
      await h.orch.loadGraph();
      expect(h.orch.graphRejected()).toBeDefined();
      expect((await http(h, 'PUT', '/v1/graph', { content: active })).body).toMatchObject({ accepted: true });
      expect(h.orch.graphRejected()).toBeUndefined();
    }, 60_000);

    it('refuses a reject, a graph import, a manual unblock and a cancel while the decision is being made, then applies the one decision', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
      const before = readFileSync(h.graphPath, 'utf8');
      const real = h.orch.stageDecision.bind(h.orch);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let reached!: () => void;
      const inDecision = new Promise<void>((r) => (reached = r));
      vi.spyOn(h.orch, 'stageDecision').mockImplementation((task, run) =>
        real(task, async () => {
          reached();
          await gate;
          return run();
        }),
      );
      const accept = http(h, 'POST', '/v1/proposals/A-p1/accept', {});
      await inDecision;
      expect((await http(h, 'POST', '/v1/proposals/A-p1/reject', { note: 'no' })).status).toBe(409);
      expect((await http(h, 'PUT', '/v1/graph', { content: before })).status).toBe(409);
      expect(h.orch.unblock('A')).toMatchObject({ ok: false });
      expect(h.orch.cancel('A', 'meanwhile')).toMatchObject({ ok: false });
      expect(h.orch.answer('A', 'go on')).toMatchObject({ ok: false });
      release();
      expect((await accept).body).toMatchObject({ ok: true, unblocked: true });
      expect(await graphSeen(h)).toEqual(['B']);
      expect(h.store.getProposal('A-p1')?.status).toBe('accepted');
      expect(h.orch.entry('A').status.kind).toBe('unstarted');
    }, 60_000);

    it('does not treat an edge that arrived by an ordinary import as the operator approving it', async () => {
      h = await makeSlice({ graph: G, config: { capacity: 3, leaseTtlMs: 60_000 }, fileGraph: true });
      await blockedOnB(h);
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

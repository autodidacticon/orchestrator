/**
 * #287: a published job records the files of its diff outside the task's declared scope and the status, the wait
 * digest and the review index name them; publication is never held. Real git and the real verifier.
 * See specs/integration-pipeline "Out-of-scope files".
 */
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { pathsBetween } from '../../src/workspace/git.js';
import { gitIn, makeRepo, makeSlice, tsxLoader, type SliceHarness } from './harness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
let h: SliceHarness | undefined;
const scratch: string[] = [];
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const get = async (h: SliceHarness, route: string) => {
  const res = await fetch(`${h.orch.apiBaseUrl}${route}`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

/** The MCP wait tool, run over stdio against the slice's daemon as a remote one, with the digest as a client reads it. */
async function waitDigest(h: SliceHarness): Promise<Record<string, unknown>> {
  const home = mkdtempSync(path.join(tmpdir(), 'orch-out-of-scope-mcp-'));
  scratch.push(home);
  const entry = path.resolve(here, '../../src/operator/mcp.ts');
  const env = { ...(process.env as Record<string, string>), ORCH_HOME: home, ORCH_URL: h.orch.apiBaseUrl!, ORCH_REMOTE: '1' };
  const client = new Client({ name: 'out-of-scope-test', version: '0' });
  try {
    await client.connect(new StdioClientTransport({ command: 'node', args: ['--import', tsxLoader, entry], env, stderr: 'pipe' }));
    const res = await client.callTool({ name: 'wait', arguments: { until: 'any', afterSeq: 0, timeoutMs: 0 } });
    const body = JSON.parse((res as { content: Array<{ text: string }> }).content[0]!.text) as { digest: Record<string, unknown> };
    return body.digest;
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** A slice directory that the slice's own cleanup removes, holding the work for launch 1 of T1. */
function sliceDirWithWork(files: Record<string, string>): { dir: string; work: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-out-of-scope-'));
  const work = path.join(dir, 'work');
  mkdirSync(work);
  writeFileSync(path.join(work, '1.json'), JSON.stringify({ files, summary: 'mixed', acceptance: [{ criterion: 'works', evidence: 'ran' }] }));
  return { dir, work };
}

describe('out-of-scope files at publication', () => {
  it('records them without holding, names them in status, the MCP wait digest and review, and lists nothing for in-scope or unscoped tasks', async () => {
    const { dir, work } = sliceDirWithWork({ 'src/api/a.ts': 'a\n', 'src/ui/b.ts': 'b\n' });
    h = await makeSlice({
      dir,
      graph: [
        'nodes:',
        `  - { id: T1, deps: [], behavior: "workFromDir:${work}", scope: ["src/api/**"], acceptanceCriteria: [works] }`,
        '  - { id: T2, deps: [], behavior: commitAndSubmit, scope: ["*.txt"], acceptanceCriteria: [works] }',
        '  - { id: T3, deps: [], behavior: commitAndSubmit, acceptanceCriteria: [works] }',
        '  - { id: MVP, kind: milestone, gated: true, deps: [T1, T2, T3], acceptanceCriteria: [demo runs] }',
      ].join('\n'),
      realVerifier: true,
      config: { leaseTtlMs: 60_000 },
    });
    await h.waitFor(() => h!.orch.entry('MVP').status.kind === 'submitted', 60_000, { abort: () => ['T1', 'T2', 'T3'].map((id) => h!.orch.entry(id).status).find((st) => st.kind === 'blocked')?.kind });

    for (const id of ['T1', 'T2', 'T3']) expect(h.orch.entry(id).status.kind).toBe('done');
    const jobs = h.store.listJobs({ status: 'published' });
    expect(jobs.find((j) => j.taskId === 'T1')).toMatchObject({ changedFiles: ['src/api/a.ts', 'src/ui/b.ts'], outOfScopeFiles: ['src/ui/b.ts'] });
    expect(jobs.find((j) => j.taskId === 'T2')?.outOfScopeFiles).toBeUndefined();
    expect(jobs.find((j) => j.taskId === 'T3')?.outOfScopeFiles).toBeUndefined();
    const t1 = jobs.find((j) => j.taskId === 'T1')!;
    expect(h.store.listEvents({ kind: 'verify.outOfScope' })).toMatchObject([{ taskId: 'T1', payload: { jobId: t1.jobId, files: ['src/ui/b.ts'] } }]);

    const expected = [{ taskId: 'T1', files: ['src/ui/b.ts'] }];
    expect((await get(h, '/v1/status')).body['outOfScope']).toEqual(expected);
    expect((await waitDigest(h))['outOfScope']).toEqual(expected);

    const index = (await get(h, '/v1/milestones/MVP/review')).body as { closure: Array<{ taskId: string; outOfScopeFiles?: string[] }> };
    expect(index.closure.find((c) => c.taskId === 'T1')?.outOfScopeFiles).toEqual(['src/ui/b.ts']);
    expect(index.closure.find((c) => c.taskId === 'T2')).not.toHaveProperty('outOfScopeFiles');
    expect(index.closure.find((c) => c.taskId === 'T3')).not.toHaveProperty('outOfScopeFiles');
    const task = (await get(h, '/v1/milestones/MVP/review?task=T1')).body;
    expect(JSON.stringify(task)).toContain('"outOfScopeFiles":["src/ui/b.ts"]');
  }, 90_000);

  it('reports the exact paths of files whose names Git would quote', async () => {
    const { dir, work } = sliceDirWithWork({ 'src/api/ok.ts': 'a\n', 'src/ui/sp ace "q".ts': 'b\n', 'src/ui/é.ts': 'c\n' });
    h = await makeSlice({ dir, graph: `nodes:\n  - { id: T1, deps: [], behavior: "workFromDir:${work}", scope: ["src/api/**"], acceptanceCriteria: [works] }`, realVerifier: true });
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000);
    expect(h.store.listJobs({ taskId: 'T1', status: 'published' })[0]?.outOfScopeFiles).toEqual(['src/ui/sp ace "q".ts', 'src/ui/é.ts']);
  }, 90_000);

  it('a graph with no out-of-scope task reports an empty list in status and the wait digest once its graph is loaded', async () => {
    h = await makeSlice({ graph: 'nodes:\n  - { id: T1, deps: [], behavior: commitAndSubmit }', realVerifier: true });
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 30_000);
    expect((await get(h, '/v1/status')).body['outOfScope']).toEqual([]);
    expect((await waitDigest(h))['outOfScope']).toEqual([]);
  }, 60_000);

  it('lists tasks in the order they were published', async () => {
    h = await makeSlice({ graph: 'nodes:\n  - { id: A, deps: [], behavior: commitAndSubmit, scope: ["x/**"] }\n  - { id: B, deps: [A], behavior: commitAndSubmit, scope: ["x/**"] }', realVerifier: true });
    await h.waitFor(() => h!.orch.entry('B').status.kind === 'done', 60_000);
    expect((await get(h, '/v1/status')).body['outOfScope']).toEqual([
      { taskId: 'A', files: ['A.txt'] },
      { taskId: 'B', files: ['B.txt'] },
    ]);
  }, 90_000);
});

describe('changed paths', () => {
  it('lists both the old and the new path of a rename', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-paths-'));
    scratch.push(dir);
    const repo = makeRepo(dir);
    const before = gitIn(repo, 'rev-parse', 'HEAD');
    renameSync(path.join(repo, 'shared.txt'), path.join(repo, 'moved "x".txt'));
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'rename');
    expect(await pathsBetween(repo, before, 'HEAD')).toEqual(['moved "x".txt', 'shared.txt']);
  });
});

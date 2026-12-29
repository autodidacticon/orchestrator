/**
 * #287: a published job records the files of its diff outside the task's declared scope and the status, the wait
 * digest and the review index name them; publication is never held. Real git and the real verifier.
 * See specs/integration-pipeline "Out-of-scope files".
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeSlice, type SliceHarness } from './harness.js';

let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const get = async (h: SliceHarness, route: string) => {
  const res = await fetch(`${h.orch.apiBaseUrl}${route}`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

/** The work for launch 1 of T1: one file inside `src/api` and one outside it. */
function mixedWork(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-out-of-scope-work-'));
  writeFileSync(
    path.join(dir, '1.json'),
    JSON.stringify({ files: { 'src/api/a.ts': 'a\n', 'src/ui/b.ts': 'b\n' }, summary: 'mixed', acceptance: [{ criterion: 'works', evidence: 'ran' }] }),
  );
  return dir;
}

describe('out-of-scope files at publication', () => {
  it('records them without holding, names them in status, digest and review, and lists nothing for in-scope or unscoped tasks', async () => {
    const work = mixedWork();
    h = await makeSlice({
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
    const digest = (await get(h, '/v1/events?after=0&wait=0')).body['digest'] as Record<string, unknown>;
    expect(digest['outOfScope']).toEqual(expected);

    const index = (await get(h, '/v1/milestones/MVP/review')).body as { closure: Array<{ taskId: string; outOfScopeFiles?: string[] }> };
    expect(index.closure.find((c) => c.taskId === 'T1')?.outOfScopeFiles).toEqual(['src/ui/b.ts']);
    expect(index.closure.find((c) => c.taskId === 'T2')).not.toHaveProperty('outOfScopeFiles');
    expect(index.closure.find((c) => c.taskId === 'T3')).not.toHaveProperty('outOfScopeFiles');
    const task = (await get(h, '/v1/milestones/MVP/review?task=T1')).body as { task?: Record<string, unknown> } & Record<string, unknown>;
    expect(JSON.stringify(task)).toContain('"outOfScopeFiles":["src/ui/b.ts"]');
  }, 90_000);

  it('a graph with no out-of-scope task reports an empty list', async () => {
    h = await makeSlice({ graph: 'nodes:\n  - { id: T1, deps: [], behavior: commitAndSubmit }', realVerifier: true });
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 30_000);
    expect((await get(h, '/v1/status')).body['outOfScope']).toEqual([]);
    expect(((await get(h, '/v1/events?after=0&wait=0')).body['digest'] as Record<string, unknown>)['outOfScope']).toEqual([]);
  }, 60_000);
});

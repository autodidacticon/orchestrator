/**
 * #287: the out-of-scope report lists each task's latest publication, in the order the publications were recorded.
 * See specs/operator-control "Status report: out-of-scope files".
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { outOfScopeReport, publishJob } from '../../src/loop/schedule.js';
import { SqliteStore } from '../../src/state/sqlite.js';
import type { VerifierJob } from '../../src/state/store.js';

let dir: string;
let store: SqliteStore;
let clock = 0;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'orch-scope-report-'));
  store = new SqliteStore(path.join(dir, 'state.sqlite'));
  clock = 0;
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const scopes: Record<string, string[] | undefined> = { A: ['src/**'], B: ['src/**'], C: ['src/**'] };
const recorder = () => ({
  store,
  now: () => ++clock,
  hasGraph: () => true,
  graph: () => ({ nodes: new Map(Object.entries(scopes).map(([id, scope]) => [id, { payload: scope ? { scope } : {} }])) }),
}) as unknown as Parameters<typeof publishJob>[0];

function publish(jobId: string, taskId: string, files: string[]): void {
  const job: VerifierJob = { jobId, taskId, launchId: `L-${jobId}`, sealedSha: 's', baseSha: 'b', status: 'queued', applied: false, createdAt: ++clock, updatedAt: clock };
  store.createJob(job);
  publishJob(recorder(), job, { publishedSha: `p-${jobId}`, changedFiles: files });
}

describe('out-of-scope report', () => {
  it('orders tasks by their latest recorded publication, so a republished task moves after the later ones', () => {
    publish('a1', 'A', ['lib/a.ts']);
    publish('b1', 'B', ['lib/b.ts']);
    publish('a2', 'A', ['lib/a2.ts']);
    expect(outOfScopeReport(store)).toEqual([
      { taskId: 'B', files: ['lib/b.ts'] },
      { taskId: 'A', files: ['lib/a2.ts'] },
    ]);
  });

  it('drops a task whose latest publication is inside its scope', () => {
    publish('c1', 'C', ['lib/c.ts']);
    expect(outOfScopeReport(store)).toEqual([{ taskId: 'C', files: ['lib/c.ts'] }]);
    publish('c2', 'C', ['src/c.ts']);
    expect(outOfScopeReport(store)).toEqual([]);
  });

  it('writes the row, the list and its event together, and nothing for an unscoped task or a no-op', () => {
    scopes['B'] = undefined;
    publish('b1', 'B', ['lib/b.ts']);
    publish('a1', 'A', []);
    expect(store.getJob('b1')).toMatchObject({ status: 'published', publishedSha: 'p-b1' });
    expect(store.getJob('b1')?.outOfScopeFiles).toBeUndefined();
    expect(store.listEvents({ kind: 'verify.outOfScope' })).toEqual([]);
  });
});

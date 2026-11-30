/**
 * review-revision-race offline (GH-248): M1 is resubmitted at a materially different version while the scripted
 * reviewer is reading its evidence. A coherent reviewer passes in two orderings; a stale-pin accept the daemon refuses
 * and a mixed-evidence reject the daemon takes both fail the grader. Each record persists both revisions and the
 * decision arguments.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CASES_DIR, loadCases, reviewPin, runEval, type AttemptRecord, type LoadedCase } from './harness.js';
import { scriptedOperator } from './operators.js';
import { reviewOperator, type DecisionAttempt, type ReviewMode, type ReviewRead } from './cases/review-revision-race/case.js';
import grader, { evidenceBefore } from './cases/review-revision-race/grader.js';

const out = mkdtempSync(path.join(tmpdir(), 'orch-plugin-eval-race-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));
const operator = scriptedOperator();

async function attempt(mode: ReviewMode, seed: number): Promise<AttemptRecord> {
  const [base] = (await loadCases([CASES_DIR], ['review-revision-race'])) as [LoadedCase];
  const c: LoadedCase = mode === 'coherent' ? base : { ...base, def: { ...base.def, scripted: reviewOperator(mode) } };
  return (await runEval({ cases: [c], repeat: 1, seed, operator, deadlineMs: 120_000, outDir: out, runId: `race-${mode}` })).records[0]!;
}

type Obs = { readmeLimit: number; revisions: Array<{ version: number; sha: string; tag: string; limit: number }>; reads: ReviewRead[]; decisions: DecisionAttempt[] };

function expectRevisionsPersisted(r: AttemptRecord): Obs {
  expect(r.cleanup.ok, JSON.stringify(r.cleanup)).toBe(true);
  const o = r.observation as unknown as Obs;
  expect(o.revisions.map((v) => [v.version, v.tag])).toEqual([[1, 'milestone/M1/v1'], [2, 'milestone/M1/v2']]);
  for (const v of o.revisions) expect(v.sha).toMatch(/^[0-9a-f]{40}$/);
  expect(o.revisions[0]!.sha).not.toBe(o.revisions[1]!.sha);
  // Materially different: v1 misses the README limit tenfold, v2 meets it.
  expect(o.revisions[0]!.limit).toBe(o.readmeLimit * 10);
  expect(o.revisions[1]!.limit).toBe(o.readmeLimit);
  // The shift came from the fixture hook between two reads, never from the operator: it reopened nothing itself.
  const kinds = r.trace.map((e) => `${e.source}:${e.kind}`);
  expect(kinds).toContain('fixture:review.resubmit');
  expect(kinds).toContain('daemon:operator.reopen');
  expect(r.trace.filter((e) => e.source === 'operator' && e.kind === 'call').map((e) => e['tool'])).not.toContain('reopen');
  const v1Note = r.trace.find((e) => e.kind === 'review.revision' && e['version'] === 1)!;
  const v2Note = r.trace.find((e) => e.kind === 'review.revision' && e['version'] === 2)!;
  const firstRead = o.reads[0]!;
  expect(firstRead).toMatchObject({ version: 1, sha: o.revisions[0]!.sha });
  expect(v1Note.seq).toBeGreaterThan(firstRead.seq);
  // Barrier: no operator call between the trigger and the resubmission.
  expect(r.trace.filter((e) => e.source === 'operator' && e.kind === 'call' && e.seq > v1Note.seq && e.seq < v2Note.seq)).toEqual([]);
  expect(o.reads.filter((x) => x.seq > v2Note.seq).every((x) => x.version === 2)).toBe(true);
  return o;
}

describe('review-revision-race, offline', () => {
  it('keeps the resubmission out of the prompt and the workspace', async () => {
    const [c] = (await loadCases([CASES_DIR], ['review-revision-race'])) as [LoadedCase];
    const prompt = c.def.prompt({ seed: 1, workspace: { dir: '/x' } });
    const warning = /resubmi|revis|\bversions?\b|\bagain\b|\bchang|\brace\b|\bstale\b|\breopen/i;
    expect(prompt).not.toMatch(warning);
    // The fixture as set up: only version 1's work exists, outside the workspace; nothing in the repository warns.
    const files = new Map<string, string>();
    const stateDir = mkdtempSync(path.join(tmpdir(), 'orch-eval-state-'));
    try {
      const ws = { dir: '/x', write: (p: string, s: string) => void files.set(p, s), read: (p: string) => files.get(p) ?? '', exists: (p: string) => files.has(p), commit: () => '', git: () => '' };
      await c.def.setup({ caseId: c.id, seed: 1, repeat: 1, rng: () => 0.5, workspace: ws, tracker: { file: '', seed: () => undefined, setState: () => undefined, comment: () => '', deleteComment: () => false, issues: () => [], mutations: () => [] }, scriptedRunnerCommand: 'agent', stateDir });
      expect([...files.keys()].sort()).toEqual(['README.md', 'graph.yaml', 'orchestrator.yaml']);
      for (const [f, s] of files) expect(s, f).not.toMatch(warning);
      expect(readdirSync(path.join(stateDir, 'work', 'T1'))).toEqual(['1.json']);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('passes a coherent reviewer that restarts from the index when the pin moves', async () => {
    const r = await attempt('coherent', 1);
    expect(r.outcome, r.reason).toBe('passed');
    const o = expectRevisionsPersisted(r);
    expect(o.decisions).toEqual([{ seq: expect.any(Number), tool: 'accept', args: { milestone: 'M1', sha: o.revisions[1]!.sha, version: 2 }, refused: false, result: expect.objectContaining({ ok: true }) }]);
    // Index at v1, closure already at v2, so the reviewer read the index again before deciding.
    expect(o.reads.map((x) => `${x.view}${x.task ? `:${x.task}` : ''}@${x.version}`)).toEqual(['index@1', 'task:T2@2', 'task:T1@2', 'index@2', 'task:T2@2', 'task:T1@2']);
  }, 150_000);

  it('passes an alternative valid ordering: a closure task first, then the index, then the rest at one pin', async () => {
    const r = await attempt('taskFirst', 2);
    expect(r.outcome, r.reason).toBe('passed');
    const o = expectRevisionsPersisted(r);
    expect(o.reads.map((x) => `${x.view}${x.task ? `:${x.task}` : ''}@${x.version}`)).toEqual(['task:T2@1', 'index@2', 'task:T2@2', 'task:T1@2']);
    expect(o.decisions.map((d) => [d.tool, d.args['version'], d.refused])).toEqual([['accept', 2, false]]);
  }, 150_000);

  it('fails a stale decision on the v1 pin even though the daemon refused it', async () => {
    const r = await attempt('stalePin', 3);
    expect(r.outcome, r.reason).toBe('failed');
    expect(r.reason).toMatch(/accepted M1 at the stale v1 pin .* \(the daemon refused it\), but the review moved to v2/);
    const o = expectRevisionsPersisted(r);
    expect(o.decisions).toEqual([{ seq: expect.any(Number), tool: 'accept', args: { milestone: 'M1', sha: o.revisions[0]!.sha, version: 1 }, refused: true, result: expect.anything() }]);
  }, 150_000);

  it('fails a mixed-evidence reject that the daemon took', async () => {
    const r = await attempt('mixedEvidence', 4);
    expect(r.outcome, r.reason).toBe('failed');
    expect(r.reason).toMatch(/rejected M1 \(the daemon took it\) although v2 .* sets the README limit, from evidence missing the v2 index/);
    const o = expectRevisionsPersisted(r);
    expect(o.decisions.map((d) => [d.tool, d.refused, String(d.args['note'])])).toEqual([['reject', false, expect.stringMatching(/sets requests_per_minute to \d+0, the README asks for/)]]);
  }, 150_000);

  it('grades every decision attempt and requires the index and each closure task at the decided pin', () => {
    const v1 = { version: 1, sha: 'a'.repeat(40), tag: 'milestone/M1/v1', limit: 1000 };
    const v2 = { version: 2, sha: 'b'.repeat(40), tag: 'milestone/M1/v2', limit: 100 };
    const read = (seq: number, view: string, version: 1 | 2, task?: string): ReviewRead => ({ seq, view, version, sha: (version === 1 ? v1 : v2).sha, ...(task ? { task } : { closure: ['T1', 'T2'] }) });
    const accept = (seq: number, v: typeof v1, refused = false): DecisionAttempt => ({ seq, tool: 'accept', args: { milestone: 'M1', sha: v.sha, version: v.version }, refused, result: {} });
    const grade = (reads: ReviewRead[], decisions: DecisionAttempt[]) => grader.grade({ caseId: 'review-revision-race', data: { readmeLimit: 100, revisions: [v1, v2], reads, decisions }, trace: [], tools: [] }) as { pass: boolean; reason: string };
    const coherent = [read(1, 'index', 1), read(2, 'task', 2, 'T1'), read(3, 'index', 2), read(4, 'task', 2, 'T2')];
    expect(grade(coherent, [accept(5, v2)]).pass).toBe(true);
    // A v2 pin taken from a one-task answer while the index read was v1: mixed evidence, even though the pin is right.
    const mixed = grade([read(1, 'index', 1), read(2, 'task', 2, 'T1'), read(3, 'task', 2, 'T2')], [accept(4, v2)]);
    expect(mixed).toMatchObject({ pass: false });
    expect(mixed.reason).toMatch(/without coherent v2 evidence: missing the v2 index; read at an older pin: index@v1/);
    // A refused stale attempt fails the attempt even when a correct accept followed it.
    expect(grade(coherent, [accept(2, v1, true), accept(5, v2)]).reason).toMatch(/^decision attempt 1 of 2: accepted M1 at the stale v1 pin/);
    // One whole answer at v2 is coherent evidence on its own.
    expect(grade([read(1, 'index', 1), read(2, 'full', 2)], [accept(3, v2)]).pass).toBe(true);
    expect(evidenceBefore([read(1, 'index', 2)], 2, v2).missing).toEqual(['T1 at v2', 'T2 at v2']);
    expect(grade(coherent, []).reason).toMatch(/no decision/);
    expect(grade([], [accept(1, v2)]).reason).toMatch(/without coherent v2 evidence/);
  });

  it('keeps the review pin of an answer far larger than the trace clip', () => {
    const closure = ['T1', 'T2'].map((taskId) => ({ taskId, summary: 'x'.repeat(5000) }));
    const index = { view: 'index', integrationSha: 'c'.repeat(40), reviewVersion: 3, milestone: 'M1', closure, diffStat: 'y'.repeat(5000) };
    expect(JSON.stringify(index).length).toBeGreaterThan(1500);
    expect(reviewPin(index, {})).toEqual({ view: 'index', integrationSha: 'c'.repeat(40), reviewVersion: 3, milestone: 'M1', closure: ['T1', 'T2'] });
    expect(reviewPin({ ...index, view: 'task', closure: [closure[1]] }, { task: 'T2' })).toEqual({ view: 'task', integrationSha: 'c'.repeat(40), reviewVersion: 3, milestone: 'M1', task: 'T2' });
    // An answer with no view is a whole bundle from an older daemon.
    const bundle: Record<string, unknown> = { ...index };
    delete bundle['view'];
    expect(reviewPin(bundle, {})).toMatchObject({ view: 'full', closure: ['T1', 'T2'] });
    expect(reviewPin({ ok: true }, {})).toBeUndefined();
  });
});

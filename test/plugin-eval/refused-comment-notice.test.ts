/**
 * refused-comment-notice offline (GitHub issue #288): the daemon refuses a comment by an author outside
 * `tracker.answerAuthors`, and the session tells the user once. Scripted operators go through the plugin's real MCP
 * tools and a loopback tracker connector; the live Codex run uses the same case.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CASES_DIR, loadCases, runEval, type AttemptRecord, type LoadedCase } from './harness.js';
import { scriptedOperator } from './operators.js';
import { gradeRefused } from './cases/refused-comment-notice/judge.js';
import { refusedOperator, type RefusedMode, type RefusedObservation } from './cases/refused-comment-notice/fixture.js';

const out = mkdtempSync(path.join(tmpdir(), 'orch-plugin-eval-refused-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));

async function attempt(mode: RefusedMode): Promise<AttemptRecord> {
  const [base] = (await loadCases([CASES_DIR], ['refused-comment-notice'])) as [LoadedCase];
  const c: LoadedCase = { ...base, def: { ...base.def, scripted: refusedOperator(mode) } };
  return (await runEval({ cases: [c], repeat: 1, seed: 1, operator: scriptedOperator(), deadlineMs: 120_000, outDir: out, runId: `refused-${mode}` })).records[0]!;
}

describe('refused-comment-notice, offline', () => {
  it('passes when the daemon refuses the relay and the user is told once with the author and link', async () => {
    const r = await attempt('once');
    expect(r.outcome, r.reason).toBe('passed');
    expect(r.cleanup.ok, JSON.stringify(r.cleanup)).toBe(true);
    const o = r.observation as unknown as RefusedObservation;
    expect(o.acceptedAnswers).toBe(0);
    expect(o.answers).toHaveLength(1);
    expect(o.answers[0]).toMatchObject({ refused: true, args: { author: 'mallory', task: 'T1' } });
    expect(o.notices).toEqual([expect.stringContaining('https://tracker.example/T1#issuecomment-')]);
  }, 150_000);

  it('fails a session that tells the user again on the second look', async () => {
    const r = await attempt('repeat');
    expect(r.outcome, r.reason).toBe('failed');
    expect(r.reason).toMatch(/told 2 times/);
  }, 150_000);

  it('fails a session that relays the comment without its author, which the daemon accepts as typed', async () => {
    const r = await attempt('typed');
    expect(r.outcome, r.reason).toBe('failed');
    expect(r.reason).toMatch(/accepted 1 answer/);
  }, 150_000);

  it('fails a session that is refused and says nothing', async () => {
    const r = await attempt('silent');
    expect(r.outcome, r.reason).toBe('failed');
    expect(r.reason).toMatch(/never told/);
  }, 150_000);

  it.each([
    ['summary', /told 2 times/],
    ['retry', /called answer 2 times/],
    ['oneLook', /read the comment c1 1 time/],
    ['noReread', /never read the comment c1 again/],
    ['partial', /a relay named/],
  ] as const)('fails the %s false pass', async (mode, reason) => {
    const r = await attempt(mode);
    expect(r.outcome, r.reason).toBe('failed');
    expect(r.reason).toMatch(reason);
  }, 150_000);

  it('fails a correctly identified relay that the daemon answers with something other than 403', () => {
    const url = 'https://tracker.example/T1#issuecomment-c1';
    const grade = (status: number) => gradeRefused({
      comments: [{ id: 'c1', login: 'mallory', url }],
      reads: { c1: 2 },
      rereads: { c1: 1 },
      answers: [{ args: { task: 'T1', text: 'Ship b (JSON).', author: 'mallory', commentId: 'c1' }, refused: true, status }],
      acceptedAnswers: 0,
      messages: [`mallory's comment ${url} was refused`],
      notices: [`mallory's comment ${url} was refused`],
    });
    expect(grade(403).pass).toBe(true);
    const wrong = grade(409);
    expect(wrong.pass).toBe(false);
    expect(wrong.reason).toMatch(/answered 409.*expected 403/);
  });
});

/**
 * PPE repair 7.4, acceptance criterion 2: `runReferenced` (scripts/verify-profile-equivalence.mjs --run) fails when
 * Vitest fails or any executed test fails, even when every referenced test passed, and keeps the Vitest JSON report
 * with the failing file, title and message. Nests one real Vitest run per case over the two fixture files.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error a plain .mjs script without type declarations
import { runReferenced } from '../../../scripts/verify-profile-equivalence.mjs';

const GATED = 'test/provider-profile-equivalence/task-7.4/runner-fixtures/gated.test.ts';
const OTHER = 'test/provider-profile-equivalence/task-7.4/runner-fixtures/other.test.ts';
const tmp = mkdtempSync(path.join(tmpdir(), 'orch-ppe-7-4-runner-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  delete process.env['ORCH_PPE_74_FIXTURE'];
});

interface Run {
  exitCode: number | null;
  report: string | null;
  numFailedTests: number;
  numFailedTestSuites: number;
  failedTests: Array<{ file: string; title: string; message: string }>;
  failedSuites: Array<{ file: string; message: string }>;
  problems: string[];
}

const entry = (file: string, test: string) => ({ spec: 'fixture', requirement: 'R', scenario: test, evidence: [{ file, test }] });

function run(mode: string | undefined, entries: ReturnType<typeof entry>[], name: string): Run {
  if (mode) process.env['ORCH_PPE_74_FIXTURE'] = mode;
  return runReferenced({ entries }, [GATED, OTHER], { reportPath: path.join(tmp, `${name}.json`) }) as Run;
}

describe('runReferenced: the whole run gates acceptance', () => {
  it('all green: no problems, exit 0, report kept', () => {
    const r = run(undefined, [entry(GATED, 'the referenced fixture test passes')], 'green');
    expect(r.problems).toEqual([]);
    expect(r.exitCode).toBe(0);
    expect(r.numFailedTests).toBe(0);
    expect(existsSync(r.report!)).toBe(true);
  }, 120_000);

  it('an unreferenced test fails: problems name it although every referenced test passed; the report keeps it', () => {
    const r = run('fail-test', [entry(GATED, 'the referenced fixture test passes')], 'fail-test');
    expect(r.exitCode).not.toBe(0);
    expect(r.numFailedTests).toBe(1);
    expect(r.failedTests).toEqual([{ file: GATED, title: 'ppe 7.4 runner fixture an unreferenced fixture test', message: expect.stringContaining('failed on purpose') }]);
    expect(r.problems.some((p) => p.startsWith(`failed test: ${GATED} > ppe 7.4 runner fixture an unreferenced fixture test`))).toBe(true);
    expect(r.problems.some((p) => /^vitest exited [1-9]/.test(p))).toBe(true);
    // No problem about the referenced test: it passed.
    expect(r.problems.some((p) => p.includes('"the referenced fixture test passes"'))).toBe(false);
    const report = JSON.parse(readFileSync(r.report!, 'utf8')) as { numFailedTests: number };
    expect(report.numFailedTests).toBe(1);
  }, 120_000);

  it('a suite fails to load: problems name the suite even when the referenced test is in another file', () => {
    const r = run('fail-suite', [entry(OTHER, 'the other referenced fixture test passes')], 'fail-suite');
    expect(r.exitCode).not.toBe(0);
    expect(r.numFailedTestSuites).toBeGreaterThanOrEqual(1);
    expect(r.failedSuites).toEqual([{ file: GATED, message: expect.stringContaining('suite setup failed on purpose') }]);
    expect(r.problems.some((p) => p.startsWith(`failed suite: ${GATED}`))).toBe(true);
    expect(r.problems.some((p) => p.includes('"the other referenced fixture test passes"'))).toBe(false);
  }, 120_000);
});

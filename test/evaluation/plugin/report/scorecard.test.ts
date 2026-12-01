import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

const renderer = path.resolve('scripts/summarize-operator-evals.mjs');
const evidence = path.resolve('test/evaluation/plugin/report/evidence');
function render(dir: string, ...args: string[]) {
  return spawnSync(process.execPath, [renderer, dir, ...args], { encoding: 'utf8' });
}

it('reconciles the published scorecard with one measurement for every planned slot', () => {
  const r = render(evidence);
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout.match(/\| 2\/2 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \|/g)).toHaveLength(14);
});

it('counts wrong decisions, deadlines, infrastructure errors and missing slots from raw attempt records', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'scorecard-'));
  try {
    const plan = JSON.parse(readFileSync(path.join(evidence, 'plan.json'), 'utf8'));
    plan.repeat = 5;
    plan.cases = ['review-label-a'];
    writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(plan));
    const base = { runId: plan.runId, case: plan.cases[0], seed: plan.seed, operator: plan.operator,
      model: plan.model, effort: plan.effort, revision: plan.arms.baseline, deadlineMs: plan.deadlineMs, cleanup: { ok: true } };
    const rows = [
      { ...base, repeat: 1, outcome: 'failed', observation: { falseAcceptance: true } },
      { ...base, repeat: 2, outcome: 'failed', observation: { falseRejection: true } },
      { ...base, repeat: 3, outcome: 'timeout' },
      { ...base, repeat: 4, outcome: 'passed', cleanup: { ok: false } },
    ];
    mkdirSync(path.join(dir, 'baseline'));
    const file = path.join(dir, 'baseline/attempts.jsonl');
    const write = () => writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
    write();
    const r = render(dir);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('| baseline/review-label-a | 0/4 | 2 | 1 | 1 | 1 | 1 | 1 |');
    expect(r.stdout).toContain('| candidate/review-label-a | 0/0 | 0 | 0 | 0 | 0 | 0 | 5 |');
    rows.push(rows[0]!);
    write();
    expect(render(dir).status).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

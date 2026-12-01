// Run the same case definitions against two prebuilt plugin checkouts.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { CASES_DIR, loadCases, runEval } from '../../../plugin-eval/harness.js';
import { checkoutRevision } from '../../../plugin-eval/install.js';
import { codexOperator, scriptedOperator } from '../../../plugin-eval/operators.js';

const { values } = parseArgs({ options: {
  baseline: { type: 'string' }, candidate: { type: 'string' }, out: { type: 'string' },
  case: { type: 'string' }, repeat: { type: 'string', default: '1' }, seed: { type: 'string', default: '1' },
  model: { type: 'string', default: 'gpt-6-astra' }, effort: { type: 'string', default: 'low' },
  'deadline-ms': { type: 'string', default: '120000' }, live: { type: 'boolean', default: false },
} });
function integer(s: string, min: number) {
  const n = Number(s);
  if (!s.trim() || !Number.isSafeInteger(n) || n < min) throw new Error(`expected integer >= ${min}, got ${s}`);
  return n;
}
if (!values.baseline || !values.candidate || !values.out) throw new Error('give --baseline and --candidate (built checkout paths) and a new --out directory');
const arms = { baseline: realpathSync(values.baseline), candidate: realpathSync(values.candidate) };
for (const dir of Object.values(arms)) {
  if (!existsSync(path.join(dir, 'dist/src/operator/mcp.js'))) throw new Error(`run npm run build in ${dir} first`);
}
const repeat = integer(values.repeat, 1);
const seed = integer(values.seed, 0);
const deadlineMs = integer(values['deadline-ms'], 1);
const scenarios = ['review-label-a', 'review-label-b', 'review-revision-race', 'import-owned-blocker', 'human-decision', 'resume-tracker-sync', 'resume-tracker-sync-control'];
const ids = values.case?.split(',') ?? scenarios;
if (new Set(ids).size !== ids.length || ids.some(id => !scenarios.includes(id))) throw new Error(`choose unique cases from ${scenarios.join(',')}`);
const cases = await loadCases([CASES_DIR], ids);
const out = path.resolve(values.out);
mkdirSync(path.dirname(out), { recursive: true });
mkdirSync(out); // Refuse to append to another comparison.
const plan = {
  runId: randomUUID(), cases: ids, repeat, seed, deadlineMs,
  operator: values.live ? 'codex' : 'scripted', model: values.live ? values.model : 'none', effort: values.live ? values.effort : 'none',
  arms: { baseline: checkoutRevision(arms.baseline), candidate: checkoutRevision(arms.candidate) },
};
writeFileSync(path.join(out, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');
for (const [arm, dir] of Object.entries(arms)) {
  const sel = { kind: 'checkout' as const, path: dir };
  const operator = values.live ? codexOperator(sel, { model: values.model, effort: values.effort }) : scriptedOperator(sel);
  await runEval({ cases, repeat, seed, operator, deadlineMs, outDir: path.join(out, arm), runId: plan.runId,
    onAttempt: r => console.log(arm, r.case, r.repeat, r.outcome, r.reason),
  });
}

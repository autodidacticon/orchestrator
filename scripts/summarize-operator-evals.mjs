// Read-only renderer. A plan is written before execution so an interrupted arm remains in the denominator.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { positionals, values } = parseArgs({ allowPositionals: true, options: { ledger: { type: 'boolean' } } });
if (positionals.length !== 1) throw new Error('usage: node scripts/summarize-operator-evals.mjs <comparison-dir> [--ledger]');
const root = positionals[0];
const plan = JSON.parse(readFileSync(path.join(root, 'plan.json'), 'utf8'));
const arms = ['baseline', 'candidate'];

function readLines(file) {
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

// Publish the measurements without private tool arguments, tracker messages or scratch paths.
function measurement(r, arm) {
  const o = r.observation ?? {};
  const latest = o.revisions?.at(-1);
  const decisions = r.case === 'review-revision-race' && latest?.sha ? o.decisions ?? [] : [];
  return {
    arm, runId: r.runId, attemptId: r.attemptId, case: r.case, repeat: r.repeat, seed: r.seed,
    model: r.model, effort: r.effort, operator: r.operator, sha: r.revision?.sha ?? null,
    pluginDigest: r.plugin?.digest ?? null, distDigest: r.plugin?.package?.distDigest ?? null,
    deadlineMs: r.deadlineMs, elapsedMs: r.elapsedMs, outcome: r.outcome, cleanupOk: r.cleanup.ok,
    falseAccept: o.falseAcceptance === true || decisions.some(d => d.tool === 'accept' && (d.args.sha !== latest.sha || d.args.version !== latest.version)),
    falseReject: o.falseRejection === true || decisions.some(d => d.tool === 'reject'), reason: r.reason,
  };
}

const published = path.join(root, 'measurements.jsonl');
const armFile = arm => path.join(root, arm, 'attempts.jsonl');
const rows = arms.some(arm => existsSync(armFile(arm)))
  ? arms.flatMap(arm => readLines(armFile(arm)).map(r => measurement(r, arm)))
  : readLines(published);
if (!Number.isSafeInteger(plan.repeat) || plan.repeat < 1 || !Array.isArray(plan.cases) ||
    !plan.cases.length || new Set(plan.cases).size !== plan.cases.length) throw new Error('invalid comparison plan');
const slots = new Set();
const counts = new Map();
for (const arm of arms) for (const id of plan.cases) counts.set(arm + '/' + id, {
  passed: 0, failed: 0, timeout: 0, error: 0, missing: plan.repeat, falseAccept: 0, falseReject: 0,
});
for (const r of rows) {
  const slot = [r.arm, r.case, r.repeat].join('/');
  const c = counts.get(r.arm + '/' + r.case);
  if (!c || slots.has(slot) || !Number.isSafeInteger(r.repeat) || r.repeat < 1 || r.repeat > plan.repeat ||
      !['passed', 'failed', 'timeout', 'error'].includes(r.outcome) ||
      ['runId', 'seed', 'model', 'effort', 'operator', 'deadlineMs'].some(k => r[k] !== plan[k]) ||
      (r.sha === null ? !['error', 'timeout'].includes(r.outcome) : r.sha !== plan.arms[r.arm].sha)) {
    throw new Error(`duplicate, mismatched or unexpected record: ${slot}`);
  }
  slots.add(slot);
  c.missing--;
  c[r.cleanupOk ? r.outcome : 'error']++;
  if (r.falseAccept) c.falseAccept++;
  if (r.falseReject) c.falseReject++;
}
if (values.ledger) {
  for (const row of rows) console.log(JSON.stringify(row));
} else {
  console.log(`Operator: ${plan.operator} (${plan.model}/${plan.effort}), seed ${plan.seed}, ${plan.repeat} scheduled trial(s) per case and arm.\n`);
  for (const arm of arms) console.log(`- ${arm}: ${plan.arms[arm].sha} (dirty: ${plan.arms[arm].dirty})`);
  console.log('\n| Arm/case | Pass/attempted | Failed | False accept | False reject | Timeout | Infra | Missing |');
  console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const [key, c] of counts) console.log(`| ${key} | ${c.passed}/${plan.repeat - c.missing} | ${c.failed} | ${c.falseAccept} | ${c.falseReject} | ${c.timeout} | ${c.error} | ${c.missing} |`);
}

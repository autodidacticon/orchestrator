// Replay the milestone 24 shutdown audit from the recorded terminal events.
// Usage: node --import tsx <this-file> <recorded-pair.jsonl> > <audited-pair.jsonl>
import assert from 'node:assert/strict';
import { parseCodexUsage } from '../../../../src/runner/codex.ts';
import { aggregateUsage, budgetStatus, judgePair } from '../../../benchmark/compare.ts';
import { readPairs } from '../../../benchmark/runner.ts';
import { normalizeStoredTokens } from '../../../benchmark/worker-parts.ts';

const pairs = readPairs(process.argv[2]);
assert.equal(pairs.length, 1);
const [pair] = pairs;
const arm = pair.arms.orchestrated;
assert.equal(arm.outcome, 'completed');
assert.equal(arm.evidence.abort, null);
assert.equal(arm.budget.exhausted, false);
assert.deepEqual(arm.inputs.budget, { tokens: arm.budget.limitTokens });
assert.equal(pair.valid, false);
assert.deepEqual(judgePair(pair.arms).invalidReasons, pair.invalidReasons);

const logs = arm.evidence.workerLogAudit.logs;
const missing = arm.usage.parts.filter(p => !p.known);
const sortedIds = rows => rows.map(r => r.id).sort();
assert.deepEqual(sortedIds(logs), sortedIds(missing));
assert.deepEqual(sortedIds(logs), sortedIds(arm.evidence.launches));
assert.ok(logs.length > 0);
assert.equal(new Set(logs.map(l => l.id)).size, logs.length);
assert.equal(new Set(logs.map(l => l.thread)).size, logs.length);
assert.equal(new Set(logs.map(l => l.logSha256)).size, logs.length);

const parts = arm.usage.parts.map(part => {
  if (part.known) return part;
  assert.equal(part.role, 'worker');
  const launch = arm.evidence.launches.find(l => l.id === part.id);
  assert.equal(launch.runner, 'codex');
  assert.equal(launch.status, 'live');
  assert.equal(launch.model, part.model);
  assert.equal(launch.effort, part.effort);
  const log = logs.find(l => l.id === part.id);
  assert.match(log.logSha256, /^[0-9a-f]{64}$/);
  assert.match(log.thread, /^[0-9a-f]{64}$/);
  assert.deepEqual(log.counts, { 'thread.started': 1, 'turn.started': 1, 'turn.completed': 1, 'turn.failed': 0, error: 0 });
  assert.equal(log.last.type, 'turn.completed');
  const { input_tokens: input, output_tokens: output } = log.last.usage;
  assert.ok([input, output].every(n => Number.isSafeInteger(n) && n >= 0));
  const parsed = parseCodexUsage(JSON.stringify(log.last));
  assert.ok(parsed?.tokens);
  return { role: part.role, id: part.id, model: part.model, effort: part.effort, known: true, tokens: normalizeStoredTokens(parsed.tokens, 'codex') };
});

arm.usage = aggregateUsage(parts);
arm.budget = budgetStatus(arm.usage, arm.inputs.budget, false);
Object.assign(pair, judgePair(pair.arms));
assert.equal(pair.valid, true, pair.invalidReasons.join('\n'));
process.stdout.write(JSON.stringify(pair) + '\n');

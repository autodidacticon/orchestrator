// Usage: node native-startup-trace.mjs <benchmark-root> <oneWorker|twoWorkers>
// Only emit operation labels, counts and validated aggregate measurements. Raw
// session inputs and outputs can contain a launch reference or lease credential.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const [root, variant] = process.argv.slice(2);
assert.ok(['oneWorker', 'twoWorkers'].includes(variant));
const record = JSON.parse(fs.readFileSync(path.join(root, 'records', variant + '.json'), 'utf8'));
const evidence = record.evidence;
const sessions = path.join(root, 'work', 'r1-' + variant, 'scratch/codex-home/sessions');
const files = fs.readdirSync(sessions, { recursive: true }).filter(name => name.endsWith('.jsonl'));
const operations = new Set(['codex_bootstrap', 'launch_report', 'launch_heartbeat', 'launch_inbox', 'launch_block']);
function measureSession(thread, expected) {
  const matching = files.filter(name => name.endsWith(thread + '.jsonl'));
  assert.equal(matching.length, 1);
  const counts = new Map();
  const calls = new Map();
  const batches = [];
  let batch = [];
  let firstMcpCall;
  for (const line of fs.readFileSync(path.join(sessions, matching[0]), 'utf8').trim().split('\n')) {
    const { type, payload } = JSON.parse(line);
    if (type === 'token_usage_record' && !counts.has(payload.response_id)) {
      counts.set(payload.response_id, payload.usage);
      batches.push(batch);
      batch = [];
    }
    if (type === 'event_msg' && payload.type === 'item_completed' && payload.item?.type === 'McpToolCall') {
      firstMcpCall ??= operations.has(payload.item.tool) ? payload.item.tool : 'other';
    }
    if (type !== 'response_item') continue;
    if (['function_call', 'custom_tool_call'].includes(payload.type)) {
      const source = String(payload.input ?? payload.arguments ?? '');
      const discovery = /\bALL_TOOLS\b/.test(source);
      const direct = /\btools\.mcp__orchestrator_operator__codex_bootstrap\s*\(/.test(source)
        || payload.name.endsWith('__codex_bootstrap');
      const work = /\btools(?:\.|\[)|\bawait\b/.test(source);
      const bootstrapLookup = discovery && source.includes('codex_bootstrap');
      const call = { discovery, bootstrapLookup, onlyDiscovery: discovery && !work, direct, schemaChars: 0, lifecycleChars: 0 };
      calls.set(payload.call_id, call);
      batch.push(call);
    }
    if (!['function_call_output', 'custom_tool_call_output'].includes(payload.type)) continue;
    const call = calls.get(payload.call_id);
    if (!call?.discovery) continue;
    const blocks = Array.isArray(payload.output) ? payload.output : [{ text: payload.output }];
    for (const block of blocks) {
      let rows;
      try { rows = JSON.parse(block.text); } catch { continue; }
      if (!Array.isArray(rows) || !rows.length || !rows.every(row => typeof row?.description === 'string' && typeof row.name === 'string')) continue;
      call.schemaChars += block.text.length;
      if (rows.every(row => row.name.startsWith('mcp__orchestrator_operator__launch_'))) call.lifecycleChars += block.text.length;
    }
  }
  assert.equal(batch.length, 0, 'unmetered final call');
  const responses = Array.from(counts.values(), u => ({ cachedInput: u.cached_input_tokens, otherInput: u.input_tokens - u.cached_input_tokens, output: u.output_tokens }));
  const total = responses.reduce((sum, row) => ({
    cachedInput: sum.cachedInput + row.cachedInput,
    otherInput: sum.otherInput + row.otherInput,
    output: sum.output + row.output,
  }), { cachedInput: 0, otherInput: 0, output: 0 });
  assert.deepEqual([total.cachedInput, total.otherInput + total.cachedInput, total.output], [expected.cachedInput, expected.input, expected.output]);
  const ordered = [...calls.values()];
  const first = ordered[0];
  return {
    firstCall: first?.direct ? 'invoke codex_bootstrap'
      : first?.onlyDiscovery && first.bootstrapLookup ? 'discover codex_bootstrap' : 'other',
    firstMcpCall, discoveryOnlyResponses: batches.filter(group => group.length && group.every(call => call.onlyDiscovery)).length,
    schemaChars: ordered.reduce((n, call) => n + call.schemaChars, 0),
    lifecycleSchemaChars: ordered.reduce((n, call) => n + call.lifecycleChars, 0),
    responses, total,
  };
}
assert.equal(record.grade, 'passed');
assert.equal(record.outcome, 'completed');
assert.equal(record.acceptance.publicOk, true);
assert.equal(record.acceptance.hiddenPassed, 12);
assert.equal(record.acceptance.hiddenFailed, 0);
assert.equal(evidence.head, record.acceptance.source.commit);
const publications = evidence.launches.map(launch => {
  assert.equal(launch.endReason, 'reported');
  assert.equal(launch.reportKind, 'submit');
  const publication = launch.verification.find(entry => entry.status === 'published');
  assert.ok(publication?.publishedSha);
  return { task: launch.taskId, sha: publication.publishedSha, check: evidence.taskCheckCommands[launch.taskId] };
});
const participants = {};
for (const part of record.usage.parts) {
  const launch = evidence.launches.find(launch => launch.id === part.id);
  const parent = part.role === 'coordinator';
  assert.ok(part.known && (parent || launch));
  const trace = measureSession(parent ? evidence.threadId : launch.native.child, part.tokens);
  participants[parent ? 'parent' : launch.taskId] = parent ? { total: trace.total } : trace;
}
assert.equal(evidence.launches.length, variant === 'oneWorker' ? 1 : 2);
assert.equal(evidence.eventCounts['launch.childBound'], evidence.launches.length);
console.log(JSON.stringify({ variant, bound: evidence.eventCounts['launch.childBound'], reported: evidence.eventCounts['agent.report'], pluginId: evidence.plugin.id, pluginRevision: evidence.plugin.revision.sha, grade: record.grade, checks: record.acceptance, publications, participants }, null, 2));

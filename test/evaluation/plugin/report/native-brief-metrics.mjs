// Run inside the benchmark's network-disabled reader container with read-only /sessions
// and /state mounts and a private /tmp tmpfs. Only counts and public fixture task IDs leave it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const runs = '/state/runs';
const databases = fs.readdirSync(runs).filter(d => fs.existsSync(path.join(runs, d, 'store.sqlite')));
assert.equal(databases.length, 1, 'expected one disposable run');
for (const suffix of ['', '-wal', '-shm']) {
  const name = 'store.sqlite' + suffix;
  const source = path.join(runs, databases[0], name);
  if (fs.existsSync(source)) fs.copyFileSync(source, path.join('/tmp', name));
}
const db = new DatabaseSync('/tmp/store.sqlite', { readOnly: true });
const sessions = fs.readdirSync('/sessions', { recursive: true });
const result = {};
const reqs = fs.readFileSync('/requirements.md', 'utf8').trimEnd();
const markdownEnd = '- If any call returns 401, stop immediately: your launch has been revoked.';

function parse(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

// A shell can print other files before or after its JSON brief. Decode exactly the JSON object.
function machineBriefChars(shell) {
  const match = /\{\s*"launchId"\s*:/.exec(shell);
  if (!match) return 0;
  const json = shell.slice(match.index);
  for (let end = json.indexOf('}'); end >= 0; end = json.indexOf('}', end + 1)) {
    const doc = parse(json.slice(0, end + 1));
    if (doc?.token && doc.acceptanceCriteria && doc.task) return end + 1;
  }
  return 0;
}

for (const row of db.prepare('SELECT task_id, doc, token FROM launches').all()) {
  const launch = JSON.parse(row.doc);
  const child = launch.worker?.native?.child;
  if (!child) continue;
  assert.ok(['A', 'B', 'AB'].includes(row.task_id), 'expected ledger fixture task');
  const matches = sessions.filter(file => file.endsWith(child + '.jsonl'));
  assert.equal(matches.length, 1, 'one bound child transcript required');
  const counts = { markdownBriefChars: 0, markdownShellOutputChars: 0, machineBriefChars: 0, nativeBriefChars: 0,
    fullRequirementsReads: 0, fullMachineBriefReads: 0, launchCredentialInOutputs: 0, launchCredentialInCalls: 0,
    entryInput: 0, firstEditInput: 0, input: 0, cachedInput: 0, otherInput: 0, output: 0 };
  const responses = new Set();
  let editing = false;

  for (const line of fs.readFileSync(path.join('/sessions', matches[0]), 'utf8').split('\n').filter(Boolean)) {
    const event = JSON.parse(line);
    const p = event.payload;
    if (event.type === 'token_usage_record' && !responses.has(p.response_id)) {
      responses.add(p.response_id);
      const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = p.usage;
      counts.entryInput ||= input;
      if (editing) counts.firstEditInput ||= input;
      counts.input += input;
      counts.cachedInput += cached;
      counts.otherInput += input - cached;
      counts.output += output;
    }
    if (event.type !== 'response_item') continue;
    if (['custom_tool_call', 'function_call'].includes(p.type)) {
      const args = String(p.input ?? p.arguments ?? '');
      if (args.includes(row.token)) counts.launchCredentialInCalls++;
      // The ledger runs use shell here-documents, apply_patch or a file write for their first edit.
      if (/\*\*\* (?:Update|Add) File: [^\n]*src\/(?:export|import)\.mjs/.test(args) ||
          /(?:cat\s*>|>\s*|writeFile(?:Sync)?\(\s*['"`])[^\s'"`]*src\/(?:export|import)\.mjs/.test(args) ||
          /src\/(?:export|import)\.mjs['"]\)\.write_text\(/.test(args)) editing = true;
      continue;
    }
    if (!['custom_tool_call_output', 'function_call_output'].includes(p.type)) continue;
    if (JSON.stringify(p.output).includes(row.token)) counts.launchCredentialInOutputs++;
    const shells = new Set(), briefs = new Set(), texts = new Set();
    function visit(value) {
      if (typeof value === 'string') {
        if (texts.has(value)) return;
        texts.add(value);
        const parsed = parse(value);
        if (parsed?.launchId && parsed.token && parsed.task && parsed.acceptanceCriteria) shells.add(value);
        else if (parsed && typeof parsed === 'object') visit(parsed);
        else if (value.includes(reqs) || value.includes(markdownEnd) || /\{\s*"launchId"\s*:/.test(value)) shells.add(value);
      } else if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') {
        if (typeof value.nativeBrief === 'string') briefs.add(value.nativeBrief);
        if (typeof value.output === 'string') shells.add(value.output);
        for (const key of ['content', 'text', 'structuredContent', 'output']) visit(value[key]);
      }
    }
    visit(p.output);
    for (const shell of shells) {
      const start = shell.indexOf('# Task ');
      const end = shell.indexOf(markdownEnd, start);
      if (start >= 0 && end >= start) {
        // Text from the Markdown title through the final recovery bullet, excluding its terminal newline.
        counts.markdownBriefChars += end + markdownEnd.length - start;
        counts.markdownShellOutputChars += shell.length;
      }
      const machine = machineBriefChars(shell);
      if (machine) { counts.fullMachineBriefReads++; counts.machineBriefChars += machine; }
      if (shell.includes(reqs)) counts.fullRequirementsReads++;
    }
    for (const brief of briefs) counts.nativeBriefChars += brief.length;
  }
  assert.ok(counts.firstEditInput > 0, 'first fixture edit must be identifiable');
  counts.inputGrowthBeforeFirstEdit = counts.firstEditInput - counts.entryInput;
  result[row.task_id] = counts;
}
db.close();
console.log(JSON.stringify(result));

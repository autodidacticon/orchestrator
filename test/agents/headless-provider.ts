// Claude and OpenCode stand-ins. Capture only public invocation settings and use the
// existing scripted worker to perform the task and report with its launch credential.
import assert from 'node:assert/strict';
import { readFileSync, writeSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [provider, ...argv] = process.argv.slice(2);
const briefPath = path.resolve('.orchestrator/brief.json');
const brief = JSON.parse(readFileSync(briefPath, 'utf8'));
assert.equal(process.cwd(), brief.worktree);
assert.equal(process.env.ORCH_OPERATOR_TOKEN, undefined);
assert.equal(process.env.ORCH_WORKER_TOKEN, undefined);
assert.equal(process.env.ORCH_TOKEN, brief.token);
assert.ok(readFileSync(0, 'utf8').includes(brief.taskId));
const permissions = provider === 'opencode'
  ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT!).permission
  : undefined;
writeFileSync(path.join(process.env.FIXTURE_DIR!, brief.launchId + '.json'), JSON.stringify({ argv, permissions }));
process.argv = [process.argv[0]!, process.argv[1]!, briefPath];
await (await import('./scripted.js')).finished;
const usage = provider === 'opencode'
  ? { type: 'step_finish', part: { id: 'fixture-part', type: 'step-finish', tokens: { input: 20, output: 3 }, cost: 0 } }
  : { type: 'result', num_turns: 1, total_cost_usd: 0.25, usage: { input_tokens: 10, output_tokens: 2 } };
writeSync(1, JSON.stringify(usage) + '\n');

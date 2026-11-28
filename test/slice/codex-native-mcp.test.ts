import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { runPaths } from '../../src/runs/runDir.js';
import { makeSlice, type SliceHarness, tsxLoader } from './harness.js';
let h: SliceHarness; let client: Client;
afterEach(async () => { await client?.close(); await h?.cleanup(); vi.restoreAllMocks(); });
async function tool(name: string, args = {}) {
  const r = await client.callTool({ name, arguments: { repo: h.repo, ...args } });
  const text = (r.content as Array<{ text: string }>)[0]!.text;
  if (!text.startsWith('{')) throw new Error(text);
  return JSON.parse(text) as Record<string, any>;
}
const parent = '11111111-1111-4111-8111-111111111111';
const child = '22222222-2222-4222-8222-222222222222';
describe('native Codex through the real stdio MCP server', () => {
  it.each([false, true])('renews across silence/questions, accounts once and releases on close (authenticated=%s)', async (authenticated) => {
    const tokens = authenticated ? { operator: 'native-operator-test', worker: 'native-worker-test' } : undefined;
    h = await makeSlice({ tokens, kind: 'codex', graph: 'nodes:\n  - { id: A, deps: [], acceptanceCriteria: [a] }\n  - { id: B, deps: [], acceptanceCriteria: [a] }', config: { leaseTtlMs: 1200, runner: { mode: 'pull' }, budgets: { prices: { 'gpt-6-astra': { inputPerMTok: 1, outputPerMTok: 2, cachedInputPerMTok: 0.5 } } } } });
    const env = { ...process.env as Record<string, string>, ORCH_HOME: path.join(h.dir, 'home'), CODEX_HOME: path.join(h.dir, 'codex'), ...(tokens ? { ORCH_OPERATOR_TOKEN: tokens.operator, ORCH_WORKER_TOKEN: tokens.worker } : {}) };
    const paths = runPaths(realpathSync(h.repo), env); mkdirSync(paths.runDir, { recursive: true });
    writeFileSync(path.join(paths.runDir, 'daemon.pid'), String(process.pid));
    writeFileSync(path.join(paths.runDir, 'daemon.json'), JSON.stringify({ pid: process.pid, url: h.orch.apiBaseUrl, startedAt: Date.now() }));
    client = new Client({ name: 'native-test', version: '0' });
    await client.connect(new StdioClientTransport({ command: 'node', args: ['--import', tsxLoader, fileURLToPath(new URL('../../src/operator/mcp.ts', import.meta.url))], env, stderr: 'pipe' }));
    await h.orch.tick();
    const unscoped = await tool('claim', { workerId: 'a', native: true, runner: 'codex' });
    expect(unscoped, JSON.stringify(unscoped)).toMatchObject({ status: 409 });
    expect(await tool('attach_session', { threadId: parent })).toMatchObject({ status: 200, nativeWorkers: 1, session: { id: parent } });
    expect(await tool('attach_session', { threadId: child })).toMatchObject({ status: 409 });
    const a = await tool('claim', { workerId: 'a', native: true, taskId: 'A', runner: 'codex' });
    expect(a.status).toBe(200);
    expect(await tool('launch_bind_child', { launchId: a.launchId, workerId: 'a', childId: child })).toMatchObject({ status: 200 });
    const progress = h.store.getLaunch(a.launchId)!.progressAt;
    const expired = h.orch.entry('A').lease!.expiresAt;
    await new Promise((r) => setTimeout(r, 1600));
    expect(h.orch.entry('A').lease!.expiresAt).toBeGreaterThan(expired);
    expect(h.store.getLaunch(a.launchId)!.progressAt).toBe(progress);
    await h.orch.tick();
    expect(h.store.getLaunch(a.launchId)!.status).toBe('live');
    // Human wait: let the operator tool time out without ending the child's question.
    const blocked = tool('launch_block', { launchId: a.launchId, token: a.token, kind: 'needsDecision', seq: 1, message: 'Which value?', options: ['yes'] });
    await h.waitFor(() => h.orch.entry('A').status.kind === 'waiting');
    const beforeWait = h.orch.entry('A').lease!.expiresAt;
    await new Promise((r) => setTimeout(r, 1400));
    expect(h.orch.entry('A').lease!.expiresAt).toBeGreaterThan(beforeWait);
    await tool('answer', { task: 'A', text: 'yes' }); await h.orch.tick(); await blocked;
    const usageArgs = { launchId: a.launchId, workerId: 'a' };
    expect(await tool('launch_usage', usageArgs)).toMatchObject({ state: 'pending', recorded: false });
    const sessionDir = path.join(env.CODEX_HOME, 'sessions/2026/11/27'); mkdirSync(sessionDir, { recursive: true });
    const counts = { input_tokens: 100, cached_input_tokens: 50, cache_write_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 120 };
    const rows = [
      { type: 'session_meta', payload: { id: child, source: { subagent: { thread_spawn: { parent_thread_id: parent } } } } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { type: 'turn_context', payload: { model: a.model } },
      { type: 'token_usage_record', payload: { thread_id: child, turn_id: 't1', response_id: 'r1', usage: counts, thread_token_usage: counts } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } },
    ];
    writeFileSync(path.join(sessionDir, `rollout-test-${child}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    expect(await tool('launch_usage', usageArgs)).toMatchObject({ status: 200, recorded: true });
    expect(await tool('launch_usage', usageArgs)).toMatchObject({ status: 200, recorded: false });
    expect(h.store.getLaunch(a.launchId)).toMatchObject({ tokens: { input: 100, cachedInput: 50, output: 15 }, usageSource: 'worker', costSource: 'priced', costUsd: 0.000115 });
    expect(h.store.listEvents({ kind: 'launch.usage' })).toHaveLength(1);
    const renew = vi.spyOn(h.orch, 'renewClaim');
    expect(await tool('launch_report', { launchId: a.launchId, token: a.token, seq: 2, kind: 'submit', summary: 'fixture verification complete', noChanges: { justification: 'fixture requires no changes' }, acceptance: [{ criterion: 'a', evidence: 'fixture verified' }] })).toMatchObject({ status: 200 });
    await h.orch.tick();
    await new Promise((r) => setTimeout(r, 500));
    const terminalCalls = renew.mock.calls.filter(([id]) => id === a.launchId).length;
    await new Promise((r) => setTimeout(r, 500));
    expect(renew.mock.calls.filter(([id]) => id === a.launchId)).toHaveLength(terminalCalls);
    const b = await tool('claim', { workerId: 'b', native: true, taskId: 'B', runner: 'codex' });
    expect(b.status).toBe(200);
    await client.close();
    await h.orch.tick();
    expect(h.store.getLaunch(a.launchId)).toMatchObject({ status: 'ended', endReason: 'reported' });
    expect(h.store.getLaunch(b.launchId)).toMatchObject({ status: 'ended', endReason: 'released' });
    expect(h.orch.entry('A').attempts).toBe(0);
    const stopped = h.orch.entry('B').lease?.expiresAt;
    await new Promise((r) => setTimeout(r, 500));
    expect(h.orch.entry('B').lease?.expiresAt).toBe(stopped);
  }, 20000);
});

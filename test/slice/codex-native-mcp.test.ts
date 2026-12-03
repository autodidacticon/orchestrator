import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { selectDestination } from '../../src/runs/destination.js';
import { setRunId } from '../../src/state/store.js';
import { runPaths } from '../../src/runs/runDir.js';
import { makeSlice, type SliceHarness, tsxLoader } from './harness.js';
let h: SliceHarness; let client: Client;
afterEach(async () => { await client?.close(); await h?.cleanup(); vi.restoreAllMocks(); });
async function tool(name: string, args = {}, caller = client, threadId?: string) {
  const r = await caller.callTool({ name, arguments: { repo: h.repo, ...args }, ...(threadId ? { _meta: { threadId } } : {}) });
  const text = (r.content as Array<{ text: string }>)[0]!.text;
  if (!text.startsWith('{')) throw new Error(text);
  return JSON.parse(text) as Record<string, any>;
}
const parent = '11111111-1111-4111-8111-111111111111';
const child = '22222222-2222-4222-8222-222222222222';
async function connect(env: Record<string, string>) {
  const paths = runPaths(realpathSync(h.repo), env); mkdirSync(paths.runDir, { recursive: true });
  writeFileSync(path.join(paths.runDir, 'daemon.pid'), String(process.pid));
  writeFileSync(path.join(paths.runDir, 'daemon.json'), JSON.stringify({ pid: process.pid, url: h.orch.apiBaseUrl, startedAt: Date.now() }));
  const operator = new Client({ name: 'native-test', version: '0' });
  await operator.connect(new StdioClientTransport({ command: 'node', args: ['--import', tsxLoader, fileURLToPath(new URL('../../src/operator/mcp.ts', import.meta.url))], env, stderr: 'pipe' }));
  return operator;
}
describe('native Codex through the real stdio MCP server', () => {
  it('receives and redeems private batch references through per-chat MCP servers', async () => {
    h = await makeSlice({ kind: 'codex', graph: 'nodes:\n  - { id: A, deps: [], scope: [src/a], description: "Shared format v1", acceptanceCriteria: [a] }', config: { runner: { mode: 'pull' } } });
    const env = { ...process.env as Record<string, string>, ORCH_HOME: path.join(h.dir, 'home'), CODEX_HOME: path.join(h.dir, 'codex'), CODEX_THREAD_ID: parent };
    vi.stubEnv('CODEX_HOME', env.CODEX_HOME);
    client = await connect(env);
    const leaf = await connect({ ...env, CODEX_THREAD_ID: '' });
    try {
      const attached = await tool('attach_session', { threadId: parent });
      setRunId(h.store, 'test');
      const owner = h.store.listAttachments().find(a => a.id === attached.attachment)!;
      expect(selectDestination(h.store, h.config, { destination: 'this-session', runId: 'test', repo: h.repo }, owner).status).toBe(200);
      await h.orch.tick();
      expect(await tool('codex_ready_batch', { capacity: 1 }, leaf, child)).toMatchObject({ status: 409 });
      const { batch } = await tool('codex_ready_batch', { capacity: 1 });
      expect(batch).toHaveLength(1);
      const offer = batch[0];
      expect(await tool('codex_ready_batch', { capacity: 1 })).toMatchObject({ batch: [] });
      const dir = path.join(env.CODEX_HOME, 'sessions');
      mkdirSync(dir, { recursive: true });
      const rows = [
        { type: 'session_meta', payload: { id: child, source: { subagent: { thread_spawn: { parent_thread_id: parent, agent_path: '/root/' + offer.name } } } } },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'first' } }, { type: 'turn_context', payload: { model: offer.model, effort: offer.effort } },
      ];
      writeFileSync(path.join(dir, 'rollout-test-' + child + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      const args = { launchId: offer.launchId, bootstrap: offer.bootstrap };
      const launch = h.store.getLaunch(offer.launchId)!;
      const calls = vi.spyOn(h.orch, 'agentCall');
      const transcript: string[] = [];
      const invoke = async (name: string, params: Record<string, unknown>, thread = child) => {
        transcript.push(JSON.stringify({ name, params }));
        const response = await tool(name, params, leaf, thread);
        transcript.push(JSON.stringify(response));
        return response;
      };
      const scope = { launchId: offer.launchId };
      expect(await invoke('launch_heartbeat', scope)).toMatchObject({ status: 401 });
      const bound = await invoke('codex_bootstrap', args);
      expect(bound).toMatchObject({ status: 200, worktree: launch.worktree });
      for (const part of ['src/a', 'Shared format v1', '1. a', 'Assigned check: true', 'Dependencies: none', 'every 1666ms', 'The daemon commits', launch.worktree, launch.branch]) {
        expect(bound.nativeBrief).toContain(part);
      }
      expect(await invoke('codex_bootstrap', args)).toEqual(bound);
      expect(await invoke('codex_bootstrap', args, parent)).toMatchObject({ status: 403 });
      expect(await invoke('launch_heartbeat', scope, parent)).toMatchObject({ status: 401 });
      expect(await tool('launch_heartbeat', scope, client, child)).toMatchObject({ status: 401 });
      expect(await invoke('launch_heartbeat', { launchId: 'different-launch' })).toMatchObject({ status: 401 });
      expect(await invoke('launch_heartbeat', scope)).toMatchObject({ status: 200 });
      expect(await invoke('launch_inbox', scope)).toMatchObject({ status: 200 });
      const question = { ...scope, seq: 1, kind: 'needsDecision', message: 'Which format?' };
      const waiting = invoke('launch_block', question);
      await h.waitFor(() => h.orch.entry('A').status.kind === 'waiting');
      await tool('answer', { task: 'A', text: 'v1' });
      await h.orch.tick();
      expect(await waiting).toMatchObject({ status: 200, answer: 'v1' });
      expect(await invoke('launch_block', question)).toMatchObject({ status: 200, answer: 'v1' });
      expect(await invoke('launch_log', { ...scope, seq: 2, text: 'Confirmed format' })).toMatchObject({ status: 200 });
      expect(await invoke('launch_report', { ...scope, seq: 3, kind: 'submit', summary: 'Verified', noChanges: { justification: 'fixture' },
        acceptance: [{ criterion: '1', evidence: 'confirmed format' }] })).toMatchObject({ status: 200 });
      expect(await invoke('launch_heartbeat', scope)).toMatchObject({ status: 401 });
      expect(transcript.join('\n')).not.toContain(launch.token);
      const grant = calls.mock.calls.find(([, , op, , options]) => op === 'report' && options?.boundChild === child)![1];
      expect(grant).toMatch(/^[a-f0-9]{64}$/);
      expect(transcript.join('\n')).not.toContain(grant);
    } finally { vi.unstubAllEnvs(); await leaf.close(); }
  });
  it('renews across silence/questions, accounts once and releases on close', async () => {
    h = await makeSlice({ kind: 'codex', graph: 'nodes:\n  - { id: A, deps: [], acceptanceCriteria: [a] }\n  - { id: B, deps: [], acceptanceCriteria: [a] }', config: { leaseTtlMs: 1200, runner: { mode: 'pull' }, budgets: { prices: { 'gpt-6-astra': { inputPerMTok: 1, outputPerMTok: 2, cachedInputPerMTok: 0.5 } } } } });
    const env = { ...process.env as Record<string, string>, ORCH_HOME: path.join(h.dir, 'home'), CODEX_HOME: path.join(h.dir, 'codex') };
    client = await connect(env);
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

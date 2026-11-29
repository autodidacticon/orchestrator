/**
 * POST /v1/claims/preview over HTTP (provider-profile-equivalence task 2.3): a worker route like POST /v1/claims, so it
 * needs the worker token once auth is on and refuses the operator token; it takes no claimKey, writes no event, and
 * allocates nothing. Clients send the worker token on it. See docs/claims-preview.md.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { clientAuthHeaders, isWorkerRoute } from '../../src/agent/auth.js';
import { listRuns, stopDaemon } from '../../src/runs/lifecycle.js';
import { makeRepo, makeSlice, single, type SliceHarness, tsxLoader } from './harness.js';

const harnesses: SliceHarness[] = [];
let client: Client | undefined;
let env: Record<string, string> | undefined;
const dirs: string[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
  await client?.close().catch(() => undefined);
  client = undefined;
  if (env) for (const r of await listRuns(env)) if (r.alive && r.repo) await stopDaemon({ repo: r.repo, env, reap: true });
  env = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/operator/mcp.ts');

const OP = 'operator-secret-0123456789';
const WK = 'worker-secret-0123456789';
const GRAPH = single('hang', ', description: d, acceptanceCriteria: [a]');
const pull = { runner: { mode: 'pull' as const, claimWindowMs: 60_000 }, health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 } };

async function call(h: SliceHarness, route: string, bearer: string | undefined, body: Record<string, unknown> = {}) {
  const res = await fetch(`${h.orch.apiBaseUrl}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('POST /v1/claims/preview', () => {
  it('is a worker route: 401 without a token, with a wrong one and with the operator token; the worker token passes, and clients send it', async () => {
    const h = await makeSlice({ graph: GRAPH, config: pull, tokens: { operator: OP, worker: WK } });
    harnesses.push(h);
    await h.orch.tick();
    for (const bad of [undefined, 'wrong', OP, `${WK}x`]) {
      expect(await call(h, '/v1/claims/preview', bad, { workerId: 'w1' }), String(bad)).toEqual({ status: 401, body: { error: 'unauthorized' } });
    }
    const ok = await call(h, '/v1/claims/preview', WK, { workerId: 'w1' });
    expect(ok).toMatchObject({ status: 200, body: { ok: true, preview: true, verdict: 'claim', claimWith: 'exact', counts: { claimable: 1 } } });
    expect(isWorkerRoute('/v1/claims/preview')).toBe(true);
    expect(clientAuthHeaders('/v1/claims/preview', { ORCH_OPERATOR_TOKEN: OP, ORCH_WORKER_TOKEN: WK })).toEqual({ authorization: `Bearer ${WK}` });
  });

  it('is read-only: no event, no launch change, no token; a claimKey is refused; the following claim still gets the launch', async () => {
    const h = await makeSlice({ graph: GRAPH, config: pull });
    harnesses.push(h);
    await h.orch.tick();
    const seq = h.orch.store.latestEventSeq();
    const launches = h.orch.store.listLaunches();
    const p = await call(h, '/v1/claims/preview', undefined, { workerId: 'w1', runner: 'claude-code' });
    expect(p.status).toBe(200);
    expect(p.body['eligible']).toEqual([expect.objectContaining({ taskId: 'T1', claim: 'exact' })]);
    expect(JSON.stringify(p.body)).not.toContain(launches[0]!.token);
    const keyed = await call(h, '/v1/claims/preview', undefined, { workerId: 'w1', claimKey: 'k'.repeat(24) });
    expect(keyed).toMatchObject({ status: 400, body: { code: 'invalidNegotiation', field: 'claimKey' } });
    const badId = await call(h, '/v1/claims/preview', undefined, { workerId: 'w\u0000' });
    expect(badId.status).toBe(400);
    expect(h.orch.store.latestEventSeq()).toBe(seq);
    expect(h.orch.store.listLaunches()).toEqual(launches);
    const c = await call(h, '/v1/claims', undefined, { workerId: 'w1', runner: 'claude-code' });
    expect(c).toMatchObject({ status: 200, body: { taskId: 'T1' } });
  });
});

describe('claims_preview operator tool', () => {
  it('calls the preview route over stdio and claims nothing', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'orch-preview-home-'));
    const base = mkdtempSync(path.join(tmpdir(), 'orch-preview-repo-'));
    dirs.push(home, base);
    const repo = realpathSync(makeRepo(base));
    writeFileSync(path.join(repo, 'orchestrator.yaml'), ['checkCommand: "true"', 'tickIntervalMs: 150', 'leaseTtlMs: 60000', 'runner: { confirmProfile: false }'].join('\n'));
    env = { ...(process.env as Record<string, string>), ORCH_HOME: home, ORCH_REPO: repo, ORCH_WAIT_CAP_MS: '2000' };
    client = new Client({ name: 'test', version: '0' });
    await client.connect(new StdioClientTransport({ command: 'node', args: ['--import', tsxLoader, entry], env, stderr: 'pipe' }));
    const tool = async (name: string, args: Record<string, unknown> = {}) =>
      JSON.parse((await client!.callTool({ name, arguments: args }) as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;
    expect(await tool('start', { mode: 'pull' })).toMatchObject({ status: 200, mode: 'pull' });
    expect(await tool('import_graph', { content: 'nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [works] }\n' })).toMatchObject({ accepted: true });
    let p: Record<string, unknown> = {};
    for (let i = 0; i < 200; i++) {
      p = await tool('claims_preview', { workerId: 'w1', runner: 'claude-code' });
      if ((p['eligible'] as unknown[] | undefined)?.length) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(p).toMatchObject({ status: 200, preview: true, verdict: 'claim', claimWith: 'exact', counts: { claimable: 1 }, eligible: [expect.objectContaining({ taskId: 'T1', claim: 'exact' })] });
    expect(p['token']).toBeUndefined();
    const s = await tool('status');
    expect(s['workers']).toEqual([]);
    expect(s['claimable']).toEqual(['T1']);
    // The profile-bearing preview on the default policy says negotiation is unavailable and stays exact.
    const withProfile = await tool('claims_preview', { workerId: 'w2', executionProfile: { protocol: 1, runner: 'codex', inventory: [{ runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effortControl: { kind: 'levels', levels: ['medium'] } }] } });
    expect(withProfile).toMatchObject({ status: 200, policyMode: 'off', negotiation: { available: false, code: 'negotiationUnavailable' }, claimWith: 'exact', counts: { claimable: 0 } });
  }, 60_000);
});

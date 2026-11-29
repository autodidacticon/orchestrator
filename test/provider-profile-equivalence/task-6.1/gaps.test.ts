/**
 * provider-profile-equivalence task 6.1: acceptance scenarios and P1 counterexamples that no earlier task's test
 * asserted directly (see test/fixtures/equivalence/e2e/acceptance-manifest.json). Real daemon, real HTTP API with
 * tokens; no model is called.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mapIssues } from '../../../src/import/mapping.js';
import { parseProfileField } from '../../../src/launch/negotiation.js';
import { makeSlice, type SliceHarness } from '../../slice/harness.js';

type Json = Record<string, any>;
const WORKER = 'worker-token-0123456789abcdef';
const OPERATOR = 'operator-token-0123456789abcdef';
const ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const codexEntry = (model: string) => ({ runner: 'codex', author: 'openai', model, effortControl: { kind: 'levels', levels: ALL } });
const claudeEntry = (model: string) => ({ runner: 'claude-code', author: 'anthropic', model, effortControl: { kind: 'levels', levels: ['low', 'medium', 'high', 'xhigh', 'max'] } });
const CODEX_PROFILE = { protocol: 1, runner: 'codex', inventory: [codexEntry('gpt-6.2-astra'), codexEntry('gpt-6.2-sol')] };
const CLAUDE_PROFILE = { protocol: 1, runner: 'claude-code', inventory: [claudeEntry('claude-opus-5-5'), claudeEntry('claude-sonnet-5-5')] };
const POLICY = { mode: 'pull-equivalent', allowedTargets: [{ runner: 'claude-code', provider: 'anthropic' }, { runner: 'codex', provider: 'openai' }] };

const opened: SliceHarness[] = [];
afterEach(async () => {
  for (const h of opened.splice(0)) await h.cleanup();
});

async function slice(graph: string, config: Json): Promise<SliceHarness> {
  const h = await makeSlice({ graph, fileGraph: true, tokens: { worker: WORKER, operator: OPERATOR }, config: { leaseTtlMs: 60_000, ...config } as never });
  opened.push(h);
  return h;
}

async function call(h: SliceHarness, method: string, route: string, token: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${h.orch.apiBaseUrl}${route}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}

const ISSUES = {
  root: 'GH-1',
  issues: [
    { id: 'GH-1', title: 'Epic', state: 'open', blockedBy: [] },
    { id: 'GH-2', title: 'Explicit', parent: 'GH-1', state: 'open', blockedBy: [], description: 'D.\n\n## Acceptance criteria\n- works', labels: ['runner:claude-code', 'model:claude-opus-5-5', 'effort:high'] },
    { id: 'GH-3', title: 'Codex explicit', parent: 'GH-1', state: 'open', blockedBy: [], description: 'D.\n\n## Acceptance criteria\n- works', labels: ['runner:codex', 'model:gpt-6.2-sol', 'effort:high'] },
  ],
};

describe('graph-import: the same issue imported by two hosts', () => {
  it('a Claude Code operator run and a Codex operator run adopt identical requested selectors; their workers then negotiate different profiles and the selectors stay', async () => {
    // Two operator sessions: one whose run is Claude Code, one whose run is Codex, both pull-equivalent.
    const claudeRun = await slice('nodes: []', { runner: { kind: 'claude-code', mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY } });
    const codexRun = await slice('nodes: []', { runner: { kind: 'codex', mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY } });
    const runs = [claudeRun, codexRun];
    // The import tool maps the tracker issues and adopts the mapped graph through the graph route of each run.
    for (const h of runs) {
      const put = await call(h, 'PUT', '/v1/graph', OPERATOR, { content: mapIssues(ISSUES).content });
      expect(put.body, JSON.stringify(put.body)).toMatchObject({ accepted: true });
    }
    const payloads = runs.map((h) => ['GH-2', 'GH-3'].map((id) => h.orch.graph().nodes.get(id)!.payload));
    expect(payloads[0]).toEqual(payloads[1]);
    expect(payloads[0]![0]).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' });
    expect(payloads[0]![1]).toMatchObject({ runner: 'codex', model: 'gpt-6.2-sol', effort: 'high' });
    expect(readFileSync(claudeRun.graphPath, 'utf8')).toBe(readFileSync(codexRun.graphPath, 'utf8'));

    // Different workers on each run negotiate different execution profiles for GH-2.
    for (const h of runs) await h.waitFor(() => h.store.listLaunches({ status: 'claimable' }).length === 2);
    const onClaude = await call(claudeRun, 'POST', '/v1/claims/preview', WORKER, { workerId: 'cl-1', access: 'local', runner: 'claude-code', executionProfile: CLAUDE_PROFILE });
    const onCodex = await call(codexRun, 'POST', '/v1/claims/preview', WORKER, { workerId: 'cx-1', access: 'local', runner: 'codex', executionProfile: CODEX_PROFILE });
    const gh2 = (p: { body: Json }) => (p.body['eligible'] as Json[]).find((e) => e['taskId'] === 'GH-2');
    expect(gh2(onClaude)).toMatchObject({ outcome: 'exact', effective: { runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' } });
    expect(gh2(onCodex)).toMatchObject({ outcome: 'translated', effective: { runner: 'codex', model: 'gpt-6.2-astra', effort: 'high' } });
    // Negotiation happens after import: the graphs still carry the issue's request.
    for (const h of runs) {
      expect(h.orch.graph().nodes.get('GH-2')!.payload).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' });
      expect(h.orch.selectionFor('GH-2')).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' });
    }
  }, 60_000);
});

const T1_CLAUDE = `nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a], runner: claude-code, model: claude-opus-5-5, effort: high }\n`;
const pullEquivalent = { runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY } };

describe('model-selection: attaching does not reconfigure a run', () => {
  it('an alternate-provider worker that previews without claiming changes no runner default, policy, mode or parked launch profile', async () => {
    const h = await slice(T1_CLAUDE, pullEquivalent);
    await h.waitFor(() => h.store.listLaunches({ status: 'claimable' }).length === 1);
    const config = async () => (await call(h, 'GET', '/v1/status', OPERATOR)).body['config'];
    const before = { config: await config(), launches: h.store.listLaunches(), kv: h.store.getKv('runner.mode') ?? null };
    for (let i = 0; i < 3; i++) {
      const p = await call(h, 'POST', '/v1/claims/preview', WORKER, { workerId: `cx-${i}`, access: 'local', runner: 'codex', executionProfile: CODEX_PROFILE });
      expect(p.body['eligible']).toEqual([expect.objectContaining({ taskId: 'T1', outcome: 'translated' })]);
    }
    await h.orch.tick();
    expect({ config: await config(), launches: h.store.listLaunches(), kv: h.store.getKv('runner.mode') ?? null }).toEqual(before);
    expect(h.orch.effective().config.runner.kind).toBe('claude-code');
    expect(h.store.listLaunches()[0]).toMatchObject({ status: 'claimable', runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' });
    expect(h.store.listEvents({ kind: 'launch.bindingReserved' })).toEqual([]);
    expect(h.store.listEvents({ kind: 'operator.config' })).toEqual([]);
  }, 60_000);
});

describe('pull-runner: a new session sees live work', () => {
  it('a bound live launch is not offered to a later Codex or Claude session, a rival gets no token, and its row and brief stay as bound', async () => {
    const h = await slice(T1_CLAUDE, pullEquivalent);
    await h.waitFor(() => h.store.listLaunches({ status: 'claimable' }).length === 1);
    const body = { workerId: 'cx-1', runner: 'codex', executionProfile: CODEX_PROFILE, claimKey: 'a'.repeat(32) };
    let claim = await call(h, 'POST', '/v1/claims', WORKER, body);
    for (let i = 0; claim.status === 202 && i < 50; i++) {
      await h.orch.tick();
      claim = await call(h, 'POST', '/v1/claims', WORKER, body);
    }
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    const [bound] = h.store.listLaunches();
    expect(bound).toMatchObject({ status: 'live', runner: 'codex', binding: { state: 'bound', outcome: 'translated' } });
    const brief = readFileSync(path.join(bound!.worktree!, '.orchestrator', 'brief.json'), 'utf8');

    // Later sessions of either provider: nothing to take, the live launch is not re-offered.
    const codexLater = await call(h, 'POST', '/v1/claims/preview', WORKER, { workerId: 'cx-2', access: 'local', runner: 'codex', executionProfile: CODEX_PROFILE });
    const claudeLater = await call(h, 'POST', '/v1/claims/preview', WORKER, { workerId: 'cl-2', access: 'local', runner: 'claude-code', executionProfile: CLAUDE_PROFILE });
    for (const p of [codexLater, claudeLater]) {
      expect(p.status).toBe(200);
      expect(p.body['eligible']).toEqual([]);
      expect(p.body['counts']).toMatchObject({ claimable: 0 });
    }
    const rival = await call(h, 'POST', '/v1/claims', WORKER, { workerId: 'cx-2', runner: 'codex', executionProfile: CODEX_PROFILE, claimKey: 'b'.repeat(32), taskId: 'T1' });
    expect(rival.status).toBe(409);
    expect(rival.body['token']).toBeUndefined();
    const legacy = await call(h, 'POST', '/v1/claims', WORKER, { workerId: 'cl-2', runner: 'claude-code' });
    expect(legacy.status).toBe(404);
    expect(legacy.body['token']).toBeUndefined();
    // The bound row and its artifacts are unchanged by the later sessions.
    expect(h.store.listLaunches()).toEqual([bound]);
    expect(readFileSync(path.join(bound!.worktree!, '.orchestrator', 'brief.json'), 'utf8')).toBe(brief);
    // The owner keeps it: the same request returns the same launch and token. A repeat whose execution profile
    // changed (an adapter, i.e. effort-transport, digest added to the bound entry) is 409 and replaces nothing.
    const owner = await call(h, 'POST', '/v1/claims', WORKER, body);
    expect(owner.status).toBe(200);
    expect(owner.body).toMatchObject({ launchId: bound!.launchId, token: bound!.token, runner: 'codex', model: 'gpt-6.2-astra' });
    const changed = structuredClone(CODEX_PROFILE) as Json;
    changed['inventory'][0]['adapterDigest'] = `sha256:${'2'.repeat(64)}`;
    const retarget = await call(h, 'POST', '/v1/claims', WORKER, { ...body, executionProfile: changed });
    expect(retarget.status, JSON.stringify(retarget.body)).toBe(409);
    expect(retarget.body).toMatchObject({ code: 'profileChanged' });
    expect(retarget.body['token']).toBeUndefined();
    const after = h.store.listLaunches()[0]!;
    expect({ ...after, binding: { ...after.binding, deliveredAt: undefined } }).toEqual({ ...bound, binding: { ...bound!.binding, deliveredAt: undefined } });
    expect(readFileSync(path.join(bound!.worktree!, '.orchestrator', 'brief.json'), 'utf8')).toBe(brief);
  }, 60_000);
});

describe('model-selection: unknown model fails the launch', () => {
  it('with equivalence off, a spawned launch for model not-a-model exits at once, ends dead, and the attempt is failed with the exit in the launch log', async () => {
    // A runner command that, like the real CLIs, refuses a model it does not know before doing anything.
    const reject = `node -e "const m=process.argv[1];if(m==='not-a-model'){console.error('unknown model: '+m);process.exit(2)}" {model}`;
    const h = await slice(`nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a], model: not-a-model, effort: high }\n`, {
      runnerCommand: reject,
      maxAttempts: 1,
      runner: { mode: 'spawn', confirmProfile: false },
    });
    expect(h.orch.effective().profileEquivalence.value.mode).toBe('off');
    await h.waitFor(() => h.store.listLaunches({ taskId: 'T1' }).some((l) => l.status === 'ended'), 20_000);
    const [l] = h.store.listLaunches({ taskId: 'T1' });
    // Dead at once: ended by its exit within moments of the spawn, without a report.
    expect(l).toMatchObject({ status: 'ended', endReason: 'exited', model: 'not-a-model', runner: 'claude-code' });
    expect(l!.endedAt! - l!.spawnedAt!).toBeLessThan(5_000);
    // The attempt is recorded as failed (charged), and with one attempt allowed the task is blocked, not retried.
    expect(h.orch.entry('T1')).toMatchObject({ attempts: 1, launches: 1 });
    expect(h.store.listEvents({ taskId: 'T1', kind: 'launch.failed' }).map((e) => e.payload)).toEqual([{ charged: true }]);
    expect(h.store.listEvents({ taskId: 'T1', kind: 'transition' }).map((e) => (e.payload as Json)['to'])).toEqual(['running', 'failed', 'blocked']);
    expect(JSON.stringify(h.orch.entry('T1').status)).toContain('exitedWithoutReport');
    const logs = path.join(h.config.dataDir, 'logs');
    const log = readdirSync(logs).filter((f) => f.includes(l!.launchId)).map((f) => readFileSync(path.join(logs, f), 'utf8')).join('\n');
    expect(log).toContain('unknown model: not-a-model');
  }, 60_000);
});

describe('P1: a worker advertises an arbitrary provider/model or privileged sandbox', () => {
  it('an execution profile carrying a sandbox, a credential or an unlisted provider is refused before any reservation; allowed targets come from the daemon', async () => {
    const h = await slice(`nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a], runner: claude-code, model: claude-opus-5-5, effort: high }\n`, {
      runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: { ...POLICY, allowedTargets: [{ runner: 'claude-code', provider: 'anthropic' }] } },
    });
    await h.waitFor(() => h.store.listLaunches({ status: 'claimable' }).length === 1);
    const smuggled: Json[] = [
      { ...CODEX_PROFILE, sandbox: 'danger-full-access' },
      { ...CODEX_PROFILE, inventory: [{ ...codexEntry('gpt-6.2-astra'), sandbox: 'danger-full-access' }] },
      { ...CODEX_PROFILE, inventory: [{ ...codexEntry('gpt-6.2-astra'), apiKey: 'sk-test-not-a-secret' }] },
      { ...CODEX_PROFILE, credentials: { OPENAI_API_KEY: 'sk-test-not-a-secret' } },
      { ...CODEX_PROFILE, commitPolicy: 'agent' },
    ];
    for (const p of smuggled) {
      expect(parseProfileField(p).ok, JSON.stringify(p)).toBe(false);
      const claim = await call(h, 'POST', '/v1/claims', WORKER, { workerId: 'cx-1', runner: 'codex', executionProfile: p, claimKey: 'k'.repeat(32) });
      expect(claim.status, JSON.stringify(claim.body)).toBeGreaterThanOrEqual(400);
      expect(claim.body['token']).toBeUndefined();
      expect(JSON.stringify(claim.body)).not.toContain('sk-test-not-a-secret');
    }
    // A well-formed Codex profile is narrowed by the daemon's allowed targets: Codex is not one, so nothing binds.
    const preview = await call(h, 'POST', '/v1/claims/preview', WORKER, { workerId: 'cx-1', access: 'local', runner: 'codex', executionProfile: CODEX_PROFILE });
    expect(preview.body['eligible'] ?? []).toEqual([]);
    const claim = await call(h, 'POST', '/v1/claims', WORKER, { workerId: 'cx-1', runner: 'codex', executionProfile: CODEX_PROFILE, claimKey: 'k'.repeat(32) });
    expect(claim.status, JSON.stringify(claim.body)).toBeGreaterThanOrEqual(400);
    expect(claim.body['token']).toBeUndefined();
    expect(h.store.listEvents({ kind: 'launch.bindingReserved' })).toEqual([]);
    expect(h.store.listLaunches()).toEqual([expect.objectContaining({ status: 'claimable', runner: 'claude-code', model: 'claude-opus-5-5' })]);
    expect(h.store.listLaunches()[0]!.pendingBinding).toBeUndefined();
    expect(existsSync(h.store.listLaunches()[0]!.worktree!)).toBe(true);
  }, 60_000);
});

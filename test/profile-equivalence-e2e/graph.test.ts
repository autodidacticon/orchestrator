/**
 * provider-profile-equivalence task 6.1: the scripted end-to-end graph.
 *
 * One fixture graph (test/fixtures/equivalence/e2e/graph.yaml) with one task per case runs on a real daemon (real HTTP
 * API with worker and operator tokens, real git worktrees, the git verifier with check command `true`):
 *
 * - pull-equivalent: the real Codex/OpenCode work loop (hosts/codex/bin/work.mjs, fake codex as the command) with a
 *   Codex execution profile takes MATCH exactly (matching pull) and ALT translated from Claude Code (alternate pull),
 *   both to done; it refuses EXACT (exact-task) and NOMAP (missing mapping) without consuming them and stops by its
 *   own preview verdict; a legacy Claude Code worker then claims both exactly and finishes them.
 * - spawn with the policy on and the Codex executable provably missing: MATCH is held before launch with a proposed,
 *   unapplied alternative (unavailable spawn); the Claude Code tasks spawn exactly and finish.
 * - mixed with the policy on: the preview answers exact, a negotiated claim is refused, the legacy claim is exact.
 * - pull with the policy off (the default): exact claims only; ALT is never offered to Codex.
 *
 * No model is called and no setting of the active run is touched.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConfigInput } from '../../src/config.js';
import { probeRunner } from '../../src/runner/availability.js';
import { DEFAULT_PROFILE_EQUIVALENCE } from '../../src/runner/equivalence-config.js';
import type { Launch } from '../../src/state/store.js';
import { agentFailures, agentFailuresFile, fakeCodexCommand, loopDiagnostics, makeSlice, scriptedAgent, type SliceHarness, tsxLoader } from '../slice/harness.js';

type Json = Record<string, any>;
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const workMjs = path.join(root, 'hosts/codex/bin/work.mjs');
export const E2E_GRAPH = readFileSync(path.join(root, 'test/fixtures/equivalence/e2e/graph.yaml'), 'utf8');
export const E2E_TASKS = ['MATCH', 'ALT', 'EXACT', 'NOMAP'] as const;

const ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const codex = (model: string) => ({ runner: 'codex', author: 'openai', model, effortControl: { kind: 'levels', levels: ALL } });
const CODEX_PROFILE = { protocol: 1, runner: 'codex', inventory: [codex('gpt-6.2-astra'), codex('gpt-6.2-sol')] };
const POLICY = { mode: 'pull-equivalent', allowedTargets: [{ runner: 'claude-code', provider: 'anthropic' }, { runner: 'codex', provider: 'openai' }] };
const WORKER = 'worker-token-0123456789abcdef';
const OPERATOR = 'operator-token-0123456789abcdef';
const KEY = 'e2e-claim-key-'.padEnd(32, 'k');
const ABSENT = '/nonexistent-orch-task-6-1/bin/codex';

let h: SliceHarness | undefined;
const children: ChildProcess[] = [];
let timer: ReturnType<typeof setInterval> | undefined;
afterEach(async () => {
  if (timer) clearInterval(timer);
  timer = undefined;
  for (const c of children.splice(0)) c.kill('SIGKILL');
  await h?.cleanup();
  h = undefined;
});

async function daemon(runner: Json, extra: ConfigInput = {}): Promise<SliceHarness> {
  h = await makeSlice({
    graph: E2E_GRAPH,
    tokens: { worker: WORKER, operator: OPERATOR },
    realVerifier: true,
    config: { leaseTtlMs: 60_000, ...extra, runner: { claimWindowMs: 60_000, confirmProfile: false, codex: { command: fakeCodexCommand }, ...runner } as never },
  });
  return h;
}

async function call(method: string, route: string, token: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${h!.orch.apiBaseUrl}${route}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}

const previewCodex = () => call('POST', '/v1/claims/preview', WORKER, { workerId: 'cx-1', access: 'local', runner: 'codex', executionProfile: CODEX_PROFILE });
const launchesOf = (id: string): Launch[] => h!.store.listLaunches({ taskId: id });
const eventsOf = (kind: string, taskId?: string) => h!.store.listEvents({ kind, ...(taskId ? { taskId } : {}) });
const tick = () => {
  timer = setInterval(() => void h?.orch.tick(), 100);
};

/** The real local work loop, one Codex worker, with the given extra arguments. */
function workLoop(args: string[]): Promise<{ code: number | null; stderr: string }> {
  let stderr = '';
  const c = spawn(process.execPath, ['--import', tsxLoader, workMjs, '--url', h!.orch.apiBaseUrl, '--poll-ms', '300', '--runner', 'codex', '--workers', '1', '--run-tag', 'cx', ...args], {
    env: { ...process.env, ORCH_EXECUTION_PROFILE: '', ORCH_WORKER_TOKEN: WORKER, ORCH_OPERATOR_TOKEN: OPERATOR, FAKE_AGENT_FAILURES: agentFailuresFile(h!) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(c);
  c.stderr!.on('data', (d: Buffer) => (stderr += d.toString()));
  return new Promise((resolve) => c.on('close', (code) => resolve({ code, stderr })));
}

/** A worker holding a claimed launch runs the scripted agent on its brief (commit, then submit). */
function runAgent(worktree: string): Promise<number | null> {
  const c = spawn(process.execPath, ['--import', tsxLoader, scriptedAgent, path.join(worktree, '.orchestrator', 'brief.json')], { stdio: 'ignore', env: { ...process.env, ORCH_PIDLOG: h!.pidlog } });
  children.push(c);
  return new Promise((resolve) => c.on('close', resolve));
}

const done = (id: string) => h!.orch.entry(id).status.kind === 'done';

function profileFile(): string {
  const f = path.join(h!.dir, 'codex-profile.json');
  writeFileSync(f, JSON.stringify(CODEX_PROFILE));
  return f;
}

describe('the scripted end-to-end graph', () => {
  it('the fixture graph is one task per case, every task independent', () => {
    expect(E2E_GRAPH).toContain('profilePolicy: exact');
    const ids = [...E2E_GRAPH.matchAll(/\bid: (\w+)/g)].map((m) => m[1]);
    expect(ids).toEqual([...E2E_TASKS]);
    expect(DEFAULT_PROFILE_EQUIVALENCE.mode).toBe('off');
  });

  it('pull-equivalent: matching and alternate pull run to done through the real work loop; exact-task and missing-mapping are refused unconsumed, then claimed exactly', async () => {
    await daemon({ mode: 'pull', profileEquivalence: POLICY });
    await h!.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 4);

    // The legacy per-kind count is unchanged: only MATCH names Codex.
    const before = (await call('GET', '/v1/status', OPERATOR)).body;
    expect(before['workByKind']['codex']['claimable']).toBe(1);
    expect(before['workByKind']['claude-code']['claimable']).toBe(3);

    // The worker-specific preview: MATCH exact, ALT translated, EXACT and NOMAP incompatible with their reasons.
    const preview = await previewCodex();
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({ preview: true, reservation: false, policyMode: 'pull-equivalent', claimWith: 'negotiated', verdict: 'claim', counts: { claimable: 2 } });
    const eligible = Object.fromEntries((preview.body['eligible'] as Json[]).map((e) => [e['taskId'], e]));
    expect(Object.keys(eligible).sort()).toEqual(['ALT', 'MATCH']);
    expect(eligible['MATCH']).toMatchObject({ outcome: 'exact', effective: { runner: 'codex', model: 'gpt-6.2-sol', effort: 'high' } });
    expect(eligible['ALT']).toMatchObject({ outcome: 'translated', ruleId: 'coding-v1.complex.codex', source: { runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' }, effective: { runner: 'codex', model: 'gpt-6.2-astra', effort: 'high' } });
    const incompatible = Object.fromEntries((preview.body['incompatible'] as Json[]).map((e) => [e['taskId'], e['reason']]));
    expect(incompatible).toEqual({ EXACT: 'exact-policy', NOMAP: 'unknown-source' });
    // The preview reserved nothing.
    expect(eventsOf('launch.bindingReserved')).toEqual([]);
    expect(h!.store.listLaunches().every((l) => l.status === 'claimable' && !l.pendingBinding)).toBe(true);

    // The real Codex loop: discovers and finishes MATCH and ALT, then stops by its own verdict.
    tick();
    const out = await workLoop(['--execution-profile', profileFile(), '--idle-exit-ms', '20000']);
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr, `fake agent failures: ${JSON.stringify(agentFailures(h!))}`).toMatch(/cx-1: stops: .*\(this worker's preview verdict\)/);
    await h!.waitFor(() => done('MATCH') && done('ALT'), 60_000, loopDiagnostics(h!, () => out.stderr, ['MATCH', 'ALT']));

    const [match] = launchesOf('MATCH');
    expect(launchesOf('MATCH')).toHaveLength(1);
    expect(match).toMatchObject({ runner: 'codex', model: 'gpt-6.2-sol', effort: 'high', worker: { id: 'cx-1' } });
    // A matching worker negotiates too: one exact final binding, no rule and no warning.
    expect(match!.binding).toMatchObject({ state: 'bound', outcome: 'exact', source: { runner: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, target: { runner: 'codex', model: 'gpt-6.2-sol', effort: 'high', effortAction: 'preserve' } });
    expect(match!.binding?.warning).toBeUndefined();
    expect(match!.binding?.ruleId).toBeUndefined();
    expect(eventsOf('launch.profileBound', 'MATCH')).toHaveLength(1);

    expect(launchesOf('ALT')).toHaveLength(1);
    const [alt] = launchesOf('ALT');
    expect(alt).toMatchObject({ runner: 'codex', model: 'gpt-6.2-astra', effort: 'high', worker: { id: 'cx-1' }, binding: { state: 'bound', outcome: 'translated', ruleId: 'coding-v1.complex.codex', source: { runner: 'claude-code', model: 'claude-opus-5-5' } } });
    expect(eventsOf('launch.profileBound', 'ALT')).toHaveLength(1);
    // Exactly one warning line for the one translation, and the durable warning is in status.
    expect(out.stderr.split('\n').filter((l) => l.includes('WARNING profile translated'))).toHaveLength(1);
    const mid = (await call('GET', '/v1/status', OPERATOR)).body;
    expect(mid['substitutionWarnings']).toEqual([expect.objectContaining({ taskId: 'ALT', warningId: alt!.binding!.warning!.id, requested: 'claude-code/claude-opus-5-5/high', effective: 'codex/gpt-6.2-astra/high' })]);
    // The source request is unchanged: translation is a launch binding, never a graph edit.
    expect(h!.orch.selectionFor('ALT')).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' });

    // Neither refused task was consumed: still parked, no attempt spent (an attempt is counted at the claim), no reservation or binding.
    for (const id of ['EXACT', 'NOMAP']) {
      expect(launchesOf(id), id).toHaveLength(1);
      expect(launchesOf(id)[0], id).toMatchObject({ status: 'claimable', runner: 'claude-code', model: id === 'EXACT' ? 'claude-opus-5-5' : 'claude-unregistered-9' });
      expect(launchesOf(id)[0]!.pendingBinding, id).toBeUndefined();
      expect(launchesOf(id)[0]!.binding, id).toBeUndefined();
      expect(eventsOf('launch.bindingReserved', id), id).toEqual([]);
      expect(h!.orch.entry(id).attempts, id).toBe(0);
    }

    // A legacy Claude Code worker (no execution profile) claims both exactly, oldest first, and finishes them.
    for (const id of ['EXACT', 'NOMAP']) {
      const c = await call('POST', '/v1/claims', WORKER, { workerId: `cl-${id}`, runner: 'claude-code', taskId: id });
      expect(c.status, JSON.stringify(c.body)).toBe(200);
      expect(c.body).toMatchObject({ taskId: id, runner: 'claude-code', model: launchesOf(id)[0]!.model, effort: 'high', commitPolicy: 'agent' });
      expect(c.body['binding']).toBeUndefined();
      expect(await runAgent(c.body['worktree'] as string)).toBe(0);
    }
    await h!.waitFor(() => E2E_TASKS.every(done), 60_000);
    expect(eventsOf('launch.profileBound').map((e) => e.taskId)).toEqual(['MATCH', 'ALT']);
    // One launch per task: nothing was retried or duplicated.
    expect(h!.store.listLaunches()).toHaveLength(4);
    const after = (await call('GET', '/v1/status', OPERATOR)).body;
    expect(after['substitutionWarnings']).toHaveLength(1);
  }, 180_000);

  it('spawn with the policy on and Codex missing: MATCH is held before launch with an unapplied alternative; the Claude Code tasks spawn exactly to done', async () => {
    await daemon({ mode: 'spawn', profileEquivalence: POLICY, codex: { command: `${ABSENT} exec --json -m {model} - < {brief}` } });
    // The slice runs every kind through one SubprocessRunner; probe as the production daemon's per-kind command runners
    // with the real file system. Claude Code is probed as an installed `claude` (a file that is never executed), so it
    // is available and can be proposed; the absolute Codex path is provably absent.
    const bin = path.join(h!.dir, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    h!.orch.runnerProbe = (i) => probeRunner({ ...i, adapter: 'command', ...(i.runner === 'claude-code' ? { template: `${bin}/claude -p {brief}` } : {}) });
    await h!.orch.refreshRunnerAvailability();
    await h!.waitFor(() => ['ALT', 'EXACT', 'NOMAP'].every(done), 60_000);

    expect(launchesOf('MATCH')).toEqual([]);
    expect(h!.orch.entry('MATCH')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    const [warn] = eventsOf('task.runnerUnavailable', 'MATCH');
    expect(warn?.payload).toMatchObject({ runner: 'codex', model: 'gpt-6.2-sol', effort: 'high', reason: 'executableMissing', applied: false });
    // The concrete coding-v1 proposal for a general Codex task, offered and not applied.
    expect((warn!.payload as Json)['alternatives']).toEqual([expect.objectContaining({ runner: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high', ruleId: 'coding-v1.general.claude-code', selectors: { runner: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' } })]);
    expect(h!.orch.selectionFor('MATCH')).toMatchObject({ runner: 'codex', model: 'gpt-6.2-sol', effort: 'high' });

    // Every spawned launch ran its requested profile; spawn never binds or warns.
    for (const id of ['ALT', 'EXACT', 'NOMAP']) {
      expect(launchesOf(id), id).toHaveLength(1);
      expect(launchesOf(id)[0], id).toMatchObject({ runner: 'claude-code', model: id === 'NOMAP' ? 'claude-unregistered-9' : 'claude-opus-5-5', effort: 'high' });
      expect(launchesOf(id)[0]!.binding, id).toBeUndefined();
    }
    expect(eventsOf('launch.bindingReserved')).toEqual([]);
    const preview = await previewCodex();
    expect(preview.body).toMatchObject({ claimWith: 'exact', negotiation: { available: false, code: 'negotiationUnavailable' } });
    const status = (await call('GET', '/v1/status', OPERATOR)).body;
    expect(status['runnerAvailability']['unavailable']).toEqual([expect.objectContaining({ runner: 'codex', held: 1, sample: ['MATCH'] })]);
  }, 120_000);

  it('mixed with the policy on: the preview is exact, a negotiated claim binds nothing, and the legacy Codex claim takes MATCH exactly', async () => {
    await daemon({ mode: 'mixed', profileEquivalence: POLICY });
    await h!.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 4);
    const preview = await previewCodex();
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ claimWith: 'exact', negotiation: { available: false, code: 'negotiationUnavailable' } });
    // Only exact work is listed: MATCH, claimed exactly; ALT is not offered to Codex.
    expect(preview.body['eligible']).toEqual([expect.objectContaining({ taskId: 'MATCH', claim: 'exact', outcome: 'exact' })]);

    // An alternate worker negotiating for the Claude-pinned ALT gets no translated claim, and is told why.
    const negotiated = await call('POST', '/v1/claims', WORKER, { workerId: 'cx-n', runner: 'codex', taskId: 'ALT', executionProfile: CODEX_PROFILE, claimKey: KEY });
    expect(negotiated.status, JSON.stringify(negotiated.body)).toBe(409);
    expect(negotiated.body['token']).toBeUndefined();
    expect(negotiated.body['code']).toBe('negotiationUnavailable');
    expect(JSON.stringify(negotiated.body)).toMatch(/pull/);
    expect(eventsOf('launch.bindingReserved')).toEqual([]);
    expect(h!.store.listLaunches().every((l) => !l.pendingBinding && !l.binding)).toBe(true);
    const legacy = await call('POST', '/v1/claims', WORKER, { workerId: 'cx-1', runner: 'codex' });
    expect(legacy.status, JSON.stringify(legacy.body)).toBe(200);
    expect(legacy.body).toMatchObject({ taskId: 'MATCH', runner: 'codex', model: 'gpt-6.2-sol', effort: 'high' });
    expect(legacy.body['binding']).toBeUndefined();
    // ALT is never offered to Codex in mixed mode.
    expect((await call('POST', '/v1/claims', WORKER, { workerId: 'cx-2', runner: 'codex' })).status).toBe(404);
    expect(launchesOf('ALT')[0]).toMatchObject({ status: 'claimable', runner: 'claude-code' });
  }, 60_000);

  it('pull with the policy off (the default): the loop with a profile claims MATCH exactly to done; ALT stays Claude Code', async () => {
    await daemon({ mode: 'pull' });
    expect(h!.orch.effective().profileEquivalence.value.mode).toBe('off');
    await h!.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 4);
    const preview = await previewCodex();
    expect(preview.body).toMatchObject({ policyMode: 'off', claimWith: 'exact', negotiation: { code: 'negotiationUnavailable' } });
    tick();
    const out = await workLoop(['--execution-profile', profileFile(), '--idle-exit-ms', '20000']);
    expect(out.code, out.stderr).toBe(0);
    await h!.waitFor(() => done('MATCH'), 60_000, loopDiagnostics(h!, () => out.stderr, ['MATCH']));
    expect(out.stderr).not.toContain('WARNING');
    expect(launchesOf('MATCH')[0]).toMatchObject({ runner: 'codex', model: 'gpt-6.2-sol', worker: { id: 'cx-1' } });
    expect(launchesOf('MATCH')[0]!.binding).toBeUndefined();
    for (const id of ['ALT', 'EXACT', 'NOMAP']) expect(launchesOf(id)[0], id).toMatchObject({ status: 'claimable', runner: 'claude-code' });
    expect(eventsOf('launch.bindingReserved')).toEqual([]);
    expect(eventsOf('operator.claim').every((e) => (e.payload as Json)['negotiated'] === undefined)).toBe(true);
  }, 120_000);
});

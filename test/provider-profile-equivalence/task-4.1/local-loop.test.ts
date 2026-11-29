/**
 * provider-profile-equivalence task 4.1 end to end: the Codex/OpenCode local work loop (hosts/codex/bin/work.mjs,
 * --runner codex, test/agents/fake-codex.ts as the codex command) against a real daemon in pull mode.
 * - pull-equivalent, every task on Claude Code, API tokens on: status workByKind.codex has nothing, yet the loop with
 *   an execution profile discovers the task through its preview, negotiates it (202, then 200), prints one warning
 *   before codex starts, runs the returned target profile, and the task is done;
 * - the same run without an execution profile: the loop claims exactly and stops by the idle rule, task untouched;
 * - equivalence off (the default) with a profile: exact Codex work is claimed exactly, with no binding and no warning.
 * No model is called: the fake codex runs the scripted behaviour through the HTTP API.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { agentFailures, agentFailuresFile, fakeCodexCommand, loopDiagnostics, makeSlice, type SliceHarness, tsxLoader } from '../../slice/harness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const workMjs = path.resolve(here, '../../../hosts/codex/bin/work.mjs');

const ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const PROFILE = { protocol: 1, runner: 'codex', inventory: [{ runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effortControl: { kind: 'levels', levels: ALL } }] };
const POLICY = { mode: 'pull-equivalent', allowedTargets: [{ runner: 'claude-code', provider: 'anthropic' }, { runner: 'codex', provider: 'openai' }] };
const WORKER = 'worker-token-0123456789abcdef';
const OPERATOR = 'operator-token-0123456789abcdef';
const one = `nodes:\n  - { id: T1, title: One, description: d, acceptanceCriteria: [a], deps: [], behavior: commitAndSubmit }\n`;

let h: SliceHarness | undefined;
let child: ChildProcess | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
/** The stderr of the loop the test started last, for the diagnostics of a wait while it runs. */
let loopStderr = '';
afterEach(async () => {
  if (timer) clearInterval(timer);
  timer = undefined;
  child?.kill('SIGKILL');
  child = undefined;
  await h?.cleanup();
  h = undefined;
});

function startLoop(h: SliceHarness, args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  loopStderr = '';
  child = spawn(process.execPath, ['--import', tsxLoader, workMjs, '--url', h.orch.apiBaseUrl, '--poll-ms', '300', '--runner', 'codex', '--workers', '1', '--run-tag', 'cx', ...args], {
    env: { ...process.env, ORCH_EXECUTION_PROFILE: '', FAKE_AGENT_FAILURES: agentFailuresFile(h), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', (d: Buffer) => (stdout += d.toString()));
  child.stderr!.on('data', (d: Buffer) => {
    stderr += d.toString();
    loopStderr = stderr;
  });
  const c = child;
  return new Promise((resolve) => c.on('close', (code) => resolve({ code, stdout, stderr })));
}

function profileFile(h: SliceHarness): string {
  const f = path.join(h.dir, 'codex-profile.json');
  writeFileSync(f, JSON.stringify(PROFILE));
  return f;
}

async function status(h: SliceHarness, token?: string): Promise<Record<string, any>> {
  const r = await fetch(`${h.orch.apiBaseUrl}/v1/status`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return (await r.json()) as Record<string, any>;
}

const pullEquivalent = { leaseTtlMs: 60_000, runner: { mode: 'pull' as const, claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never, codex: { command: fakeCodexCommand } } };

describe('task 4.1: the local Codex loop against a real daemon', () => {
  it('discovers a Claude Code task through its preview, negotiates it, warns once before codex starts, and runs the target profile', async () => {
    h = await makeSlice({ graph: one, tokens: { worker: WORKER, operator: OPERATOR }, config: pullEquivalent });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    // The legacy count says there is no Codex work: every parked task names Claude Code.
    const before = await status(h, OPERATOR);
    expect(h.store.listLaunches()[0]!.runner ?? 'claude-code').toBe('claude-code');
    expect(before['claimableByKind']?.['codex'] ?? 0).toBe(0);
    expect(before['workByKind']?.['codex']?.['claimable'] ?? 0).toBe(0);

    timer = setInterval(() => void h?.orch.tick(), 100);
    const loop = startLoop(h, ['--execution-profile', profileFile(h), '--idle-exit-ms', '20000'], { ORCH_WORKER_TOKEN: WORKER, ORCH_OPERATOR_TOKEN: OPERATOR });
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 90_000, loopDiagnostics(h, () => loopStderr, ['T1']));
    const out = await loop;
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(/cx-1: stops: .*\(this worker's preview verdict\)/);

    // One launch, bound to the Codex target at the first claim, translated from the Claude source.
    const [l] = h.store.listLaunches();
    expect(l!.runner).toBe('codex');
    expect(l!.model).toBe('gpt-6.2-astra');
    expect(l!.worker?.id).toBe('cx-1');
    expect(l!.binding?.outcome).toBe('translated');
    expect(l!.binding?.source?.runner).toBe('claude-code');
    const warningId = l!.binding!.warning!.id;
    // The claim went through the 202 receipt before the 200.
    expect(out.stderr).toMatch(new RegExp(`cx-1: T1 binding ${l!.binding!.bindingId} is being prepared; repeating the claim with backoff`));

    // Exactly one warning line, naming the durable warning id, before the agent command line.
    const lines = out.stderr.split('\n');
    const warnings = lines.filter((x) => x.includes('WARNING profile translated'));
    expect(warnings.length, out.stderr).toBe(1);
    expect(warnings[0]).toContain(`(warning ${warningId}, rule ${l!.binding!.ruleId}): requested claude-code/`);
    expect(warnings[0]).toContain('executing codex/gpt-6.2-astra/');
    const warnAt = lines.findIndex((x) => x.includes('WARNING profile translated'));
    const execAt = lines.findIndex((x) => x.includes('codex exec -m gpt-6.2-astra'));
    expect(execAt).toBeGreaterThan(warnAt);
    // One durable binding event; every claim the loop sent negotiated (it never fell back to the exact body).
    expect(h.store.listEvents({ kind: 'launch.profileBound' }).length).toBe(1);
    const claims = h.store.listEvents({ kind: 'operator.claim' }).map((e) => e.payload as Record<string, unknown>);
    expect(claims.length).toBeGreaterThanOrEqual(2);
    expect(claims.every((p) => p['negotiated'] === true && p['workerId'] === 'cx-1')).toBe(true);
    // The worker posted usage with the bound model.
    expect(l!.usageSource).toBe('worker');
    const usage = h.store.listEvents({ kind: 'operator.usage' }).map((e) => e.payload as { usage?: { model?: string } });
    expect(usage.map((u) => u.usage?.model)).toEqual(['gpt-6.2-astra']);
  }, 120_000);

  it('the same run without an execution profile: the loop claims exactly, sees nothing for codex, and stops by the idle rule', async () => {
    h = await makeSlice({ graph: one, config: pullEquivalent });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    timer = setInterval(() => void h?.orch.tick(), 100);
    const out = await startLoop(h, ['--idle-exit-ms', '1500']);
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(/cx-1: stops: nothing claimable for codex for 1500ms/);
    expect(out.stderr).not.toContain('WARNING');
    const [l] = h.store.listLaunches();
    expect(l!.status).toBe('claimable');
    expect(l!.pendingBinding).toBeUndefined();
    // Every claim was the legacy body (the route marks a request with any negotiation field as negotiated).
    const claims = h.store.listEvents({ kind: 'operator.claim' }).map((e) => e.payload as Record<string, unknown>);
    expect(claims.length).toBeGreaterThan(0);
    expect(claims.every((p) => p['negotiated'] === undefined && p['runner'] === 'codex' && p['workerId'] === 'cx-1')).toBe(true);
  }, 60_000);

  it('equivalence off (the default) with a profile: exact Codex work is claimed exactly, with no binding and no warning', async () => {
    h = await makeSlice({ graph: one, kind: 'codex', config: { runner: { mode: 'pull' } } });
    expect(h.orch.effective().profileEquivalence.value.mode).toBe('off');
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    timer = setInterval(() => void h?.orch.tick(), 100);
    const out = await startLoop(h, ['--execution-profile', profileFile(h), '--idle-exit-ms', '20000']);
    expect(out.code, out.stderr).toBe(0);
    expect(h.orch.entry('T1').status.kind, `fake agent failures: ${JSON.stringify(agentFailures(h))}\nwork loop stderr:\n${out.stderr}`).toBe('done');
    const [l] = h.store.listLaunches();
    expect(l!.runner).toBe('codex');
    expect(l!.worker?.id).toBe('cx-1');
    expect(l!.binding).toBeUndefined();
    expect(out.stderr).not.toContain('WARNING');
    expect(h.store.listEvents({ kind: 'launch.bindingReserved' }).length).toBe(0);
    // The preview said claim exactly, so no claim negotiated (the route marks one that sends any negotiation field).
    const claims = h.store.listEvents({ kind: 'operator.claim' }).map((e) => e.payload as Record<string, unknown>);
    expect(claims.length).toBeGreaterThan(0);
    expect(claims.every((p) => p['negotiated'] === undefined)).toBe(true);
    expect(out.stderr).toMatch(/cx-1: stops: .*\(this worker's preview verdict\)/);
  }, 120_000);
});

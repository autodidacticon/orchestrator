import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { USAGE as DAEMON_USAGE } from '../../src/main.js';
import { runCli, USAGE as CTL_USAGE } from '../../src/operator/cli.js';
import { digestOf } from '../../src/operator/routes.js';
import { health, listRuns, startDaemon, stopDaemon } from '../../src/runs/lifecycle.js';
import { parseSetFlags } from '../../src/runs/resolve.js';
import { readConfigJson, runPaths } from '../../src/runs/runDir.js';
import { SqliteStore } from '../../src/state/sqlite.js';
import { gitIn, makeRepo, makeSlice, scriptedCommand, single, type SliceHarness } from './harness.js';

let h: SliceHarness | undefined;
let dirs: string[] = [];
let env: NodeJS.ProcessEnv | undefined;

afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  if (env) for (const r of await listRuns(env)) if (r.alive && r.repo) await stopDaemon({ repo: r.repo, env, reap: true });
  env = undefined;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const fresh = (prefix: string) => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

async function http(base: string, method: 'GET' | 'PUT' | 'POST', route: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}${route}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function waitFor(pred: () => Promise<boolean> | boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('waitFor timed out');
}

// See specs/integration-pipeline "Check and verified tree" and specs/toolchain-discovery "Runtime overrides and start-only keys".
describe('verification while the check command is unresolved', () => {
  it('holds a submitted task without spending an attempt, reports needsConfig everywhere, and publishes once the command is set', async () => {
    h = await makeSlice({ graph: single('commitAndSubmit'), realVerifier: true, config: { checkCommand: undefined } });
    expect(h.orch.effective().needsConfig).toEqual(['checkCommand']);
    expect(h.orch.configReport().config.checkCommand).toEqual({ value: undefined, source: 'unresolved' });
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'submitted');
    const attempts = h.orch.entry('T1').attempts;
    for (let i = 0; i < 6; i++) {
      await h.orch.tick();
      await new Promise((r) => setTimeout(r, 50));
    }
    const [job] = h.store.listJobs({ taskId: 'T1' });
    expect(job?.status).toBe('queued');
    expect(job?.sealedSha).not.toBe(job?.baseSha);
    expect(h.orch.entry('T1')).toMatchObject({ status: { kind: 'submitted' }, attempts });
    expect(h.orch.status().needsConfig).toEqual(['checkCommand']);
    expect(digestOf(h.orch)['needsConfig']).toEqual(['checkCommand']);
    expect((await http(h.orch.apiBaseUrl, 'GET', '/v1/status')).body['needsConfig']).toEqual(['checkCommand']);
    expect((await http(h.orch.apiBaseUrl, 'GET', '/v1/events?after=0')).body['digest']).toMatchObject({ needsConfig: ['checkCommand'], verifying: ['T1'] });
    const shown = await http(h.orch.apiBaseUrl, 'GET', '/v1/config');
    expect(shown.body).toMatchObject({ needsConfig: ['checkCommand'], config: { checkCommand: { source: 'unresolved' } } });
    const put = await http(h.orch.apiBaseUrl, 'PUT', '/v1/config', { checkCommand: 'true' });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ ok: true, applied: ['checkCommand'], needsConfig: [], config: { checkCommand: { value: 'true', source: 'argument' } }, overrides: { checkCommand: 'true' } });
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done');
    expect(h.store.listJobs({ taskId: 'T1' })[0]?.status).toBe('published');
    expect(h.orch.entry('T1').attempts).toBe(attempts);
    expect(h.store.listEvents({ kind: 'operator.config' })).toHaveLength(1);
    expect(h.store.listEvents({ kind: 'config.resolved' })).toHaveLength(1);
    expect(digestOf(h.orch)['needsConfig']).toEqual([]);
  });

  it('a declared no-op with no commits ahead of its base publishes at once while the command is unresolved', async () => {
    h = await makeSlice({ graph: single('noopDeclared'), realVerifier: true, config: { checkCommand: undefined } });
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done');
    expect(h.store.listJobs({ taskId: 'T1' })[0]).toMatchObject({ status: 'published' });
    expect(h.orch.effective().needsConfig).toEqual(['checkCommand']);
  });

  it('a job checking with command A finishes with A while B applies to the next job', async () => {
    const log = path.join(fresh('orch-check-'), 'checks.log');
    const graph = 'nodes:\n  - { id: T1, deps: [], behavior: commitAndSubmit, description: d, acceptanceCriteria: [a] }\n  - { id: T2, deps: [], behavior: "slowSubmit:1500", description: d, acceptanceCriteria: [a] }';
    h = await makeSlice({ graph, realVerifier: true, config: { checkCommand: `sleep 1 && echo A >> ${log}` } });
    await h.waitFor(() => h!.store.listJobs({ taskId: 'T1', status: 'checking' }).length === 1);
    expect(h.orch.setConfig({ checkCommand: `echo B >> ${log}` })).toMatchObject({ ok: true });
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done' && h!.orch.entry('T2').status.kind === 'done', 40_000);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['A', 'B']);
  });
});

describe('orchestrator-ctl config', () => {
  it('prints the block without flags, adds rules with --allow, sets and clears keys, and relays a refusal', async () => {
    h = await makeSlice({ graph: single('hang'), config: { leaseTtlMs: 60_000 } });
    const url = h.orch.apiBaseUrl;
    const shown = await runCli(['--url', url, 'config']);
    expect(shown.status).toBe(200);
    expect(shown.body).toMatchObject({ config: { checkCommand: { value: 'true', source: 'file' }, capacity: { value: 4, source: 'file' } }, needsConfig: [], overrides: {} });
    expect((shown.body as { toolchain?: unknown }).toolchain).toBeUndefined();
    const added = await runCli(['--url', url, 'config', '--allow', 'Bash(docker:*)']);
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({ ok: true, applied: ['allowedTools'], config: { allowedTools: { parts: { argument: ['Bash(docker:*)'] } } } });
    const more = await runCli(['--url', url, 'config', '--allow', 'Bash(make:*)', '--allow', 'Bash(docker:*)', '--capacity', '3', '--check-command', 'make check']);
    expect(more.body).toMatchObject({ config: { allowedTools: { parts: { argument: ['Bash(docker:*)', 'Bash(make:*)'] } }, capacity: { value: 3, source: 'argument' }, checkCommand: { value: 'make check', source: 'argument' } } });
    const cleared = await runCli(['--url', url, 'config', '--clear', 'allowedTools', '--clear', 'capacity']);
    expect(((cleared.body as { applied: string[] }).applied).sort()).toEqual(['allowedTools', 'capacity']);
    expect(cleared.body).toMatchObject({ config: { allowedTools: { parts: { argument: [] } }, capacity: { value: 4, source: 'file' }, checkCommand: { value: 'make check', source: 'argument' } } });
    const bad = await runCli(['--url', url, 'config', '--capacity', '0']);
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ key: 'capacity' });
    expect(h.orch.effective().config.checkCommand).toBe('make check');
    // See specs/operator-control "Set the effort from the CLI" and specs/toolchain-discovery "Invalid effort refused".
    const effort = await runCli(['--url', url, 'config', '--effort', 'high', '--model', 'claude-sonnet-5-5']);
    expect(effort.status).toBe(200);
    expect(effort.body).toMatchObject({ config: { effort: { value: 'high', source: 'argument', applied: false }, model: { value: 'claude-sonnet-5-5', source: 'argument', applied: false } } });
    expect(h.orch.selectionFor('T1')).toEqual({ runner: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' });
    const huge = await http(url, 'PUT', '/v1/config', { effort: 'huge' });
    expect(huge.status).toBe(400);
    expect(huge.body).toMatchObject({ key: 'effort' });
    expect(h.orch.effective().effort.value).toBe('high');
  });

  // See specs/operator-control "Configuration route" and "Start arguments" (runner kind).
  it('selects the runner kind, the codex sandbox, and the commit policy, prints the codex leaves with sources, and names both kinds in the usage', async () => {
    h = await makeSlice({ graph: single('hang'), config: { leaseTtlMs: 60_000 } });
    const url = h.orch.apiBaseUrl;
    const set = await runCli(['--url', url, 'config', '--runner-kind', 'codex', '--sandbox', 'danger-full-access']);
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ ok: true, overrides: { runnerKind: 'codex', codex: { sandbox: 'danger-full-access' } } });
    const shown = await runCli(['--url', url, 'config']);
    expect(shown.body).toMatchObject({
      config: {
        runnerKind: { value: 'codex', source: 'argument' },
        model: { value: 'gpt-6-astra', source: 'default' },
        codex: { sandbox: { value: 'danger-full-access', source: 'argument' }, commit: { value: 'agent', source: 'default' } },
      },
    });
    // --commit binds to the kind in force (codex here), or to --runner-kind in the same call.
    const commit = await runCli(['--url', url, 'config', '--commit', 'daemon']);
    expect(commit.body).toMatchObject({ config: { codex: { commit: { value: 'daemon', source: 'argument' } }, claude: { commit: { value: 'agent', source: 'default' } } } });
    const claude = await runCli(['--url', url, 'config', '--runner-kind', 'claude-code', '--commit', 'daemon', '--effort', 'high']);
    expect(claude.body).toMatchObject({ config: { runnerKind: { value: 'claude-code', source: 'argument' }, claude: { commit: { value: 'daemon', source: 'argument' } }, effort: { value: 'high', source: 'argument' } } });
    const cleared = await runCli(['--url', url, 'config', '--clear', 'codex.sandbox', '--clear', 'runnerKind']);
    expect(cleared.body).toMatchObject({ config: { runnerKind: { value: 'claude-code', source: 'default' }, codex: { sandbox: { value: 'workspace-write', source: 'default' }, commit: { value: 'daemon', source: 'argument' } } } });
    const bad = await runCli(['--url', url, 'config', '--sandbox', 'open']);
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ key: 'codex.sandbox' });
    const usage = ((await runCli(['--help'])).body as { usage: string }).usage;
    for (const word of ['--runner-kind', '--sandbox', '--commit', 'runnerKind=claude-code|codex', 'codex.{model,effort,sandbox,commit,command,networkAccess}','claude-opus-5-5 at medium', 'gpt-6-astra at medium', 'ultra is codex-only']) expect(usage, word).toContain(word);
  });

  it('selects opencode with --permission and --data-dir, clears an opencode leaf, binds --commit to opencode, and names three kinds in the usage', async () => {
    // The exact bodies the CLI sends, from a stand-in daemon that records each PUT.
    const puts: unknown[] = [];
    const stub = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        if (req.method === 'PUT') puts.push(JSON.parse(raw));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ config: { runnerKind: { value: 'claude-code', source: 'default' } } }));
      });
    });
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
    const stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    try {
      await runCli(['--url', stubUrl, 'config', '--runner-kind', 'opencode', '--permission', 'allow', '--data-dir', 'launch']);
      await runCli(['--url', stubUrl, 'config', '--clear', 'opencode.permission']);
      await runCli(['--url', stubUrl, 'config', '--commit', 'daemon', '--runner-kind', 'opencode']);
    } finally {
      stub.close();
    }
    expect(puts).toEqual([
      { runnerKind: 'opencode', opencode: { permission: 'allow', dataDir: 'launch' } },
      { opencode: { permission: null } },
      { runnerKind: 'opencode', opencode: { commit: 'daemon' } },
    ]);

    h = await makeSlice({ graph: single('hang'), config: { leaseTtlMs: 60_000 } });
    const url = h.orch.apiBaseUrl;
    const set = await runCli(['--url', url, 'config', '--runner-kind', 'opencode', '--permission', 'allow', '--data-dir', 'launch']);
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ ok: true, overrides: { runnerKind: 'opencode', opencode: { permission: 'allow', dataDir: 'launch' } } });
    const shown = await runCli(['--url', url, 'config']);
    expect(shown.body).toMatchObject({
      config: {
        runnerKind: { value: 'opencode', source: 'argument' },
        model: { value: 'anthropic/claude-opus-5-5', source: 'default' },
        opencode: { permission: { value: 'allow', source: 'argument' }, dataDir: { value: 'launch', source: 'argument' }, commit: { value: 'agent', source: 'default' } },
      },
    });
    // --commit binds to the kind in force (opencode here); the other kinds keep theirs.
    const commit = await runCli(['--url', url, 'config', '--commit', 'daemon']);
    expect(commit.body).toMatchObject({ config: { opencode: { commit: { value: 'daemon', source: 'argument' } }, claude: { commit: { value: 'agent', source: 'default' } }, codex: { commit: { source: 'default' } } } });
    const cleared = await runCli(['--url', url, 'config', '--clear', 'opencode.permission']);
    expect(cleared.body).toMatchObject({ config: { opencode: { permission: { value: 'derived', source: 'default' }, dataDir: { value: 'launch', source: 'argument' } } } });
    const bad = await runCli(['--url', url, 'config', '--permission', 'ask']);
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ key: 'opencode.permission' });
    const usage = ((await runCli(['--help'])).body as { usage: string }).usage;
    for (const word of ['--permission', '--data-dir <shared|launch>', 'runnerKind=claude-code|codex|opencode', 'opencode.{model,effort,commit,command,permission,dataDir}', 'anthropic/claude-opus-5-5 at medium', 'opencode.permission']) expect(usage, word).toContain(word);
  });

  // See specs/operator-control "Configuration command: set flags".
  it('config --set stores any key in the one PUT, and a leaf named twice is refused before anything is sent', async () => {
    h = await makeSlice({ graph: single('hang'), config: { leaseTtlMs: 60_000 } });
    const url = h.orch.apiBaseUrl;
    const stored = () => JSON.parse(h!.store.getKv('config.overrides') ?? '{}') as Record<string, unknown>;
    const set = await runCli(['--url', url, 'config', '--set', 'budgets.maxLaunchMs=10800000']);
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ applied: ['budgets'], config: { budgets: { maxLaunchMs: { value: 10_800_000, source: 'argument' } } } });
    expect(stored()).toEqual({ budgets: { maxLaunchMs: 10_800_000 } });
    const cleared = await runCli(['--url', url, 'config', '--clear', 'budgets.maxLaunchMs']);
    expect(cleared.status).toBe(200);
    expect(stored()).toEqual({});
    await expect(runCli(['--url', url, 'config', '--set', 'nope=1'])).rejects.toThrow(/unknown key "nope"/);
    await expect(runCli(['--url', url, 'config', '--set', 'budgets.maxLaunchMs='])).rejects.toThrow(/budgets\.maxLaunchMs expects milliseconds/);
    expect(h.store.listEvents({ kind: 'operator.config' })).toHaveLength(2);
    for (const argv of [
      ['--set', 'capacity=3', '--capacity', '4'],
      ['--clear', 'budgets.maxLaunchMs', '--set', 'budgets.maxLaunchMs=1'],
      ['--set', 'capacity=3', '--set', 'capacity=4'],
      ['--clear', 'health', '--set', 'health.stuckAfterMs=1'],
      ['--clear', 'codex', '--set', 'codex.model=gpt-6-pro'],
      ['--set', 'codex.sandbox=read-only', '--sandbox', 'workspace-write'],
      ['--set', 'health={"stuckAfterMs":1}', '--set', 'health.stuckAfterMs=2'],
      ['--clear', 'allowedTools', '--allow', 'Bash(make:*)'],
    ]) {
      await expect(runCli(['--url', url, 'config', ...argv]), argv.join(' ')).rejects.toThrow(/^config: .* both name /);
      expect(stored(), argv.join(' ')).toEqual({});
    }
    expect(h.store.listEvents({ kind: 'operator.config' })).toHaveLength(2);
    // Different leaves of one block merge, and a repeated --set allowedTools appends.
    const merged = await runCli(['--url', url, 'config', '--set', 'codex.model=gpt-6-pro', '--sandbox', 'read-only', '--set', 'health.stuckAfterMs=600000', '--set', 'health.stuckFailAfterMs=1200000', '--set', 'allowedTools=Bash(make:*)', '--set', 'allowedTools=Bash(docker:*)']);
    expect(merged.status).toBe(200);
    expect(stored()).toEqual({ codex: { model: 'gpt-6-pro', sandbox: 'read-only' }, health: { stuckAfterMs: 600_000, stuckFailAfterMs: 1_200_000 }, allowedTools: ['Bash(make:*)', 'Bash(docker:*)'] });
    // The daemon's refusal is relayed: the pair rule names the key.
    const pair = await runCli(['--url', url, 'config', '--set', 'health.stuckFailAfterMs=600000']);
    expect(pair.status).toBe(400);
    expect(pair.body).toMatchObject({ key: 'health.stuckFailAfterMs' });
    const usage = ((await runCli(['--help'])).body as { usage: string }).usage;
    expect(usage).toBe(CTL_USAGE);
    for (const word of ['--set key=value', 'budgets.maxLaunchMs', 'health.stuckAfterMs', 'health.stuckFailAfterMs', '0 disables the limit']) expect(CTL_USAGE, word).toContain(word);
    for (const word of ['budgets.maxLaunchMs', 'health.stuckAfterMs', 'health.stuckFailAfterMs', '0 disables the limit']) expect(DAEMON_USAGE.replace(/\s+/g, ' '), word).toContain(word);
  });

  // See specs/worker-runners "Codex network access override".
  it('codex.networkAccess is set through the route, set and cleared through config --set and --clear, and a non-boolean is refused', async () => {
    h = await makeSlice({ graph: single('hang'), config: { leaseTtlMs: 60_000 } });
    const url = h.orch.apiBaseUrl;
    const raw = () => h!.store.getKv('config.overrides');
    const stored = () => JSON.parse(raw() ?? '{}') as Record<string, Record<string, unknown> | undefined>;
    const put = await http(url, 'PUT', '/v1/config', { codex: { networkAccess: true } });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ applied: ['codex'], overrides: { codex: { networkAccess: true } }, config: { codex: { networkAccess: { value: true, source: 'argument' } } } });
    const str = await http(url, 'PUT', '/v1/config', { codex: { networkAccess: 'true' } });
    expect(str.status).toBe(400);
    expect(str.body).toMatchObject({ key: 'codex.networkAccess' });
    const off = await runCli(['--url', url, 'config', '--set', 'codex.networkAccess=false']);
    expect(off.status).toBe(200);
    expect((await http(url, 'GET', '/v1/config')).body).toMatchObject({ config: { codex: { networkAccess: { value: false, source: 'argument' } } } });
    expect(stored()).toEqual({ codex: { networkAccess: false } });
    const cleared = await runCli(['--url', url, 'config', '--clear', 'codex.networkAccess']);
    expect(cleared.status).toBe(200);
    expect(stored()['codex']?.['networkAccess']).toBeUndefined();
    expect(((cleared.body as Record<string, unknown>)['overrides'] as Record<string, Record<string, unknown> | undefined>)['codex']?.['networkAccess']).toBeUndefined();
    const before = raw();
    await expect(runCli(['--url', url, 'config', '--set', 'codex.networkAccess=maybe'])).rejects.toThrow(/codex\.networkAccess/);
    expect(raw()).toBe(before);
  });

  // See specs/operator-control "Configuration route: a change that would end a live launch".
  it('a limit change that would end a live launch is refused with wouldEnd unless endLive confirms it; config --end-live sends it', async () => {
    h = await makeSlice({ graph: single('hang'), config: { leaseTtlMs: 60_000, budgets: { maxLaunchMs: 600_000, maxRunCostUsd: 0, prices: {} } } });
    const url = h.orch.apiBaseUrl;
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'running' && h!.store.listLaunches({ taskId: 'T1', status: 'live' }).length === 1);
    const launch = h.launchOf('T1');
    const raw = () => h!.store.getKv('config.overrides');
    // endLive alone: nothing to confirm, nothing stored.
    const alone = await http(url, 'PUT', '/v1/config', { endLive: true });
    expect(alone).toMatchObject({ status: 200, body: { ok: true, applied: [] } });
    expect(raw()).toBeUndefined();
    expect(h.store.listEvents({ kind: 'operator.config' })).toHaveLength(0);
    // Any live launch is already past 1 ms.
    const refused = await http(url, 'PUT', '/v1/config', { budgets: { maxLaunchMs: 1 } });
    expect(refused).toMatchObject({ status: 409, body: { ok: false, wouldEnd: [{ taskId: 'T1', launchId: launch.launchId, limit: 'budgets.maxLaunchMs', value: 1 }] } });
    expect(refused.body).not.toHaveProperty('startOnly');
    expect(String(refused.body['error'])).toContain('T1');
    expect(String(refused.body['error'])).toContain('endLive');
    expect(raw()).toBeUndefined();
    const startOnly = await http(url, 'PUT', '/v1/config', { integrationBranch: 'other' });
    expect(startOnly).toMatchObject({ status: 409, body: { ok: false, startOnly: ['integrationBranch'] } });
    expect(startOnly.body).not.toHaveProperty('wouldEnd');
    const confirmed = await http(url, 'PUT', '/v1/config', { budgets: { maxLaunchMs: 1 }, endLive: true });
    expect(confirmed).toMatchObject({ status: 200, body: { ok: true, applied: ['budgets'] } });
    expect(JSON.parse(raw()!)).toEqual({ budgets: { maxLaunchMs: 1 } });
    expect(h.store.listEvents({ kind: 'operator.config' }).at(-1)?.payload).toMatchObject({ endLive: true });
    // Clearing it is a raise for the live launch, never refused.
    expect(await http(url, 'PUT', '/v1/config', { budgets: null })).toMatchObject({ status: 200 });
    expect(JSON.parse(raw()!)).toEqual({});
    // The CLI relays the refusal, and --end-live confirms it.
    const ctl = await runCli(['--url', url, 'config', '--set', 'budgets.maxLaunchMs=1']);
    expect(ctl).toMatchObject({ status: 409, body: { wouldEnd: [{ taskId: 'T1', launchId: launch.launchId }] } });
    expect(JSON.parse(raw()!)).toEqual({});
    const ctlConfirmed = await runCli(['--url', url, 'config', '--set', 'budgets.maxLaunchMs=1', '--end-live']);
    expect(ctlConfirmed).toMatchObject({ status: 200, body: { applied: ['budgets'] } });
    expect(JSON.parse(raw()!)).toEqual({ budgets: { maxLaunchMs: 1 } });
    // --end-live with no key sends the PUT, not the GET.
    const bare = await runCli(['--url', url, 'config', '--end-live']);
    expect(bare).toMatchObject({ status: 200, body: { ok: true, applied: [] } });
    expect(JSON.parse(raw()!)).toEqual({ budgets: { maxLaunchMs: 1 } });
    expect(((await runCli(['--help'])).body as { usage: string }).usage).toContain('--end-live');
  });

  // See specs/toolchain-discovery "Limit leaves in the resolved configuration record".
  it('GET /v1/config, config.json and config.resolved carry the limit leaves under budgets and health', async () => {
    env = { ...process.env, ORCH_HOME: fresh('orch-limits-home-') };
    const repo = realpathSync(makeRepo(fresh('orch-limits-repo-')));
    writeFileSync(path.join(repo, 'orchestrator.yaml'), `runnerCommand: ${JSON.stringify(scriptedCommand)}\ncheckCommand: "true"\nhealth:\n  stuckFailAfterMs: 1800000\n`);
    const paths = runPaths(repo, env);
    const started = await startDaemon({ repo, env, overrides: { budgets: { maxLaunchMs: 10_800_000 } } });
    const leaves = {
      budgets: { maxLaunchMs: { value: 10_800_000, source: 'argument' } },
      health: { stuckAfterMs: { value: 900_000, source: 'default' }, stuckFailAfterMs: { value: 1_800_000, source: 'file' } },
    };
    expect((await http(started.url, 'GET', '/v1/config')).body['config']).toMatchObject(leaves);
    expect(readConfigJson(paths.runDir)?.config).toMatchObject(leaves);
    const put = await http(started.url, 'PUT', '/v1/config', { health: { stuckAfterMs: 0 } });
    expect(put).toMatchObject({ status: 200, body: { applied: ['health'] } });
    expect(readConfigJson(paths.runDir)?.config.health).toEqual({ stuckAfterMs: { value: 0, source: 'argument' }, stuckFailAfterMs: { value: 1_800_000, source: 'file' } });
    const bad = await http(started.url, 'PUT', '/v1/config', { health: { stuckAfterMs: 1.5 } });
    expect(bad).toMatchObject({ status: 400, body: { key: 'health.stuckAfterMs' } });
    await stopDaemon({ repo, env });
    const store = new SqliteStore(path.join(paths.runDir, 'store.sqlite'));
    const resolved = store.listEvents({ kind: 'config.resolved' }).map((e) => e.payload);
    expect(resolved[0]).toMatchObject(leaves);
    expect(resolved.at(-1)).toMatchObject({ budgets: leaves.budgets, health: { stuckAfterMs: { value: 0, source: 'argument' } }, overrides: ['budgets', 'health'] });
    store.close();
  }, 60_000);

  it('start accepts --set runnerKind=opencode and reports the opencode leaves with their sources', async () => {
    env = { ...process.env, ORCH_HOME: fresh('orch-kind-home-') };
    const repo = realpathSync(makeRepo(fresh('orch-kind-repo-')));
    writeFileSync(path.join(repo, 'orchestrator.yaml'), `runnerCommand: ${JSON.stringify(scriptedCommand)}\ncheckCommand: "true"\n`);
    const started = await startDaemon({ repo, env, overrides: parseSetFlags(['runnerKind=opencode']) });
    const status = await http(started.url, 'GET', '/v1/status');
    expect(status.body['config']).toMatchObject({
      runnerKind: { value: 'opencode', source: 'argument' },
      opencode: { model: { value: 'anthropic/claude-opus-5-5', source: 'default' }, effort: { value: 'medium', source: 'default' }, permission: { value: 'derived', source: 'default' }, dataDir: { value: 'shared', source: 'default' }, commit: { value: 'agent', source: 'default' } },
    });
    await stopDaemon({ repo, env });
  }, 60_000);

  it('start accepts --set runnerKind=codex and the dotted codex keys', async () => {
    env = { ...process.env, ORCH_HOME: fresh('orch-kind-home-') };
    const repo = realpathSync(makeRepo(fresh('orch-kind-repo-')));
    writeFileSync(path.join(repo, 'orchestrator.yaml'), `runnerCommand: ${JSON.stringify(scriptedCommand)}\ncheckCommand: "true"\n`);
    const overrides = parseSetFlags(['runnerKind=codex', 'codex.model=gpt-6-pro', 'codex.sandbox=read-only', 'effort=ultra']);
    expect(overrides).toEqual({ runnerKind: 'codex', codex: { model: 'gpt-6-pro', sandbox: 'read-only', effort: 'ultra' } });
    const started = await startDaemon({ repo, env, overrides });
    expect(started.config).toMatchObject({ runnerKind: { value: 'codex', source: 'argument' }, effort: { value: 'ultra', source: 'argument' }, codex: { model: { value: 'gpt-6-pro', source: 'argument' }, sandbox: { value: 'read-only', source: 'argument' }, commit: { value: 'daemon', source: 'default' } } });
    await stopDaemon({ repo, env });
  }, 60_000);

  // See specs/worker-runners "Codex network access override": the leaf travels to a spawned daemon as --set codex=<JSON object>.
  it('start accepts --set codex.networkAccess, true and false alike', async () => {
    env = { ...process.env, ORCH_HOME: fresh('orch-kind-home-') };
    for (const value of [true, false]) {
      const repo = realpathSync(makeRepo(fresh('orch-kind-repo-')));
      writeFileSync(path.join(repo, 'orchestrator.yaml'), `runnerCommand: ${JSON.stringify(scriptedCommand)}\ncheckCommand: "true"\nrunner: { codex: { networkAccess: ${!value} } }\n`);
      const overrides = parseSetFlags(['runnerKind=codex', `codex.networkAccess=${value}`]);
      expect(overrides).toEqual({ runnerKind: 'codex', codex: { networkAccess: value } });
      const started = await startDaemon({ repo, env, overrides });
      expect(started.config).toMatchObject({ codex: { networkAccess: { value, source: 'argument' } } });
      await stopDaemon({ repo, env });
    }
  }, 90_000);
});

// See openspec/changes/provider-profile-equivalence specs/model-selection "Profile equivalence configuration surfaces".
describe('runner.profileEquivalence on a spawned daemon', () => {
  it('file A, start --set B, a refused route patch, a restart, config --set in another key order, then --clear: B from argument, then A from the file', async () => {
    env = { ...process.env, ORCH_HOME: fresh('orch-pe-home-') };
    const repo = realpathSync(makeRepo(fresh('orch-pe-repo-')));
    const policyA = { mode: 'off', allowedTargets: [{ runner: 'claude-code', provider: 'anthropic' }, { runner: 'codex', provider: 'openai' }] };
    const policyB = { allowLossyEffort: true, mode: 'off', allowedTargets: [{ provider: 'openai', runner: 'codex' }] };
    const policyBReordered = { allowedTargets: [{ runner: 'codex', provider: 'openai' }], mode: 'off', allowLossyEffort: true };
    writeFileSync(path.join(repo, 'orchestrator.yaml'), ['checkCommand: "true"', `runner: { mode: spawn, profileEquivalence: ${JSON.stringify(policyA)} }`, ''].join('\n'));
    const paths = runPaths(repo, env);
    type PE = { value: Record<string, unknown>; source: string; revision: string; digest: string; matrixDigest?: string };
    const peOf = (body: Record<string, unknown> | { config?: unknown } | undefined) => (body as { config?: { profileEquivalence?: PE } } | undefined)?.config?.profileEquivalence;

    // A bad policy is refused before any daemon is spawned, naming the field.
    await expect(startDaemon({ repo, env, overrides: { profileEquivalence: { matrix: 'coding-v9' } as never } })).rejects.toThrow(/invalid configuration argument profileEquivalence\.matrix/);
    // start passes the policy as a --set flag to the daemon it spawns.
    const first = await startDaemon({ repo, env, overrides: { profileEquivalence: policyB as never } });
    expect(first.started).toBe(true);
    expect(first.applied).toEqual(['profileEquivalence']);
    const b = peOf(first)!;
    expect(b).toMatchObject({ source: 'argument', revision: 'coding-v1', value: { mode: 'off', allowLossyEffort: true } });
    expect(b.digest).toMatch(/^sha256:/);
    expect(b.matrixDigest).toMatch(/^sha256:/);
    expect(readConfigJson(paths.runDir)?.config.profileEquivalence).toMatchObject({ source: 'argument', digest: b.digest });

    // The route refuses an invalid policy whole, naming its field.
    const refused = await http(first.url, 'PUT', '/v1/config', { capacity: 3, profileEquivalence: { ...policyB, aliases: [{ alias: 'gpt-6-astra', author: 'openrouter', model: 'gpt-6-astra', runner: 'codex' }] } });
    expect(refused.status).toBe(400);
    expect(String(refused.body['key'])).toMatch(/^profileEquivalence\.aliases\.0\./);
    expect(peOf((await http(first.url, 'GET', '/v1/config')).body)).toEqual(b);
    expect(peOf((await http(first.url, 'GET', '/v1/status')).body)).toEqual(b);
    await stopDaemon({ repo, env });

    // The override survives a restart with its source and digest.
    const second = await startDaemon({ repo, env });
    expect(second.started).toBe(true);
    expect(peOf(second)).toEqual(b);
    // config --set with the same policy in another key order stores the same digest.
    const set = await runCli(['--url', second.url, 'config', '--set', `profileEquivalence=${JSON.stringify(policyBReordered)}`]);
    expect(set.status).toBe(200);
    expect(peOf(set.body as Record<string, unknown>)?.digest).toBe(b.digest);
    // One field is never cleared alone; the whole override is.
    await expect(runCli(['--url', second.url, 'config', '--clear', 'profileEquivalence.mode'])).rejects.toThrow(/cleared whole/);
    const cleared = await runCli(['--url', second.url, 'config', '--clear', 'profileEquivalence']);
    expect(cleared.status).toBe(200);
    const a = peOf(cleared.body as Record<string, unknown>)!;
    expect(a).toMatchObject({ source: 'file', revision: 'coding-v1', value: { mode: 'off', allowLossyEffort: false, allowedTargets: policyA.allowedTargets } });
    expect(a.digest).not.toBe(b.digest);
    expect((cleared.body as { overrides?: Record<string, unknown> }).overrides).toEqual({});
    await stopDaemon({ repo, env });
    const store = new SqliteStore(path.join(paths.runDir, 'store.sqlite'));
    const resolvedEvents = store.listEvents({ kind: 'config.resolved' }).map((e) => (e.payload as { profileEquivalence?: { source: string; digest: string } }).profileEquivalence);
    expect(resolvedEvents.at(-1)).toMatchObject({ source: 'file', digest: a.digest });
    expect(resolvedEvents.some((p) => p?.source === 'argument' && p.digest === b.digest)).toBe(true);
    store.close();
  }, 90_000);
});

// See specs/toolchain-discovery "Resolved configuration record" and "Integration branch detection and pinning".
describe('the daemon resolves, records, and pins', () => {
  it('writes config.json at boot and after an override, keeps overrides across a restart, and keeps the pinned branch against detection but refuses an explicit change mid-run', async () => {
    env = { ...process.env, ORCH_HOME: fresh('orch-cfg-home-') };
    const repo = realpathSync(makeRepo(fresh('orch-cfg-repo-')));
    writeFileSync(path.join(repo, 'Makefile'), 'test:\n\ttrue\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-q', '-m', 'makefile');
    const paths = runPaths(repo, env);
    mkdirSync(paths.runDir, { recursive: true });
    writeFileSync(paths.graphPath, 'nodes:\n  - { id: T1, deps: [], behavior: commitAndSubmit, description: d, acceptanceCriteria: [a] }\n');
    // A bad selector is refused before any daemon is spawned; a good one becomes a `--set` flag. See specs/operator-control "Start arguments".
    await expect(startDaemon({ repo, env, overrides: { runnerCommand: scriptedCommand, effort: 'huge' as never } })).rejects.toThrow(/effort/);
    const first = await startDaemon({ repo, env, overrides: { runnerCommand: scriptedCommand, model: 'claude-sonnet-5-5' } });
    expect(first.started).toBe(true);
    expect(first.config?.model).toEqual({ value: 'claude-sonnet-5-5', source: 'argument', applied: false });
    expect(first.config?.effort).toEqual({ value: 'medium', source: 'default', applied: false });
    expect(first.config?.checkCommand).toEqual({ value: 'make test', source: 'detected' });
    expect(first.config?.integrationBranch).toEqual({ value: 'main', source: 'detected' });
    expect(first.config?.runnerCommand).toEqual({ value: scriptedCommand, source: 'argument' });
    expect(first.config?.allowedTools).toMatchObject({ applied: false, parts: { detected: ['Bash(make:*)'] } });
    expect(first.toolchain).toMatchObject({ kinds: ['make'], manifests: ['Makefile'], checkCommand: 'make test' });
    expect(first.needsConfig).toEqual([]);
    expect([...(first.applied ?? [])].sort()).toEqual(['model', 'runnerCommand']);
    const record = readConfigJson(paths.runDir);
    expect(record?.repo).toBe(repo);
    expect(record?.config.checkCommand).toEqual({ value: 'make test', source: 'detected' });
    expect(record?.config.capacity).toEqual({ value: 2, source: 'default' });
    expect(record?.toolchain?.kinds).toEqual(['make']);
    expect(record?.needsConfig).toEqual([]);
    await waitFor(async () => Boolean((await health(first.url))?.['finished']), 60_000);
    const put = await http(first.url, 'PUT', '/v1/config', { capacity: 3 });
    expect(put.status).toBe(200);
    expect(readConfigJson(paths.runDir)?.config.capacity).toEqual({ value: 3, source: 'argument' });
    expect((await http(first.url, 'GET', '/v1/status')).body).toMatchObject({ config: { capacity: { value: 3, source: 'argument' } }, needsConfig: [] });
    await stopDaemon({ repo, env });
    const store = new SqliteStore(path.join(paths.runDir, 'store.sqlite'));
    expect(store.listEvents().map((e) => e.kind).filter((k) => k === 'operator.config' || k === 'config.resolved')).toEqual(['config.resolved', 'operator.config', 'config.resolved']);
    expect(store.getKv('integrationBranch')).toBe('main');
    expect(store.listLaunches().length).toBeGreaterThan(0);
    store.close();

    // A restart without arguments keeps the overrides, with source argument.
    const second = await startDaemon({ repo, env });
    expect(second.config?.model).toEqual({ value: 'claude-sonnet-5-5', source: 'argument', applied: false }); // the override survives the restart; specs/model-selection
    expect(second.config?.model).toEqual({ value: 'claude-sonnet-5-5', source: 'argument', applied: false });
    expect(second.started).toBe(true);
    expect(second.config?.capacity).toEqual({ value: 3, source: 'argument' });
    expect(second.config?.runnerCommand).toEqual({ value: scriptedCommand, source: 'argument' });
    await stopDaemon({ repo, env });

    // origin/HEAD re-pointed and another branch checked out: the pin wins silently.
    gitIn(repo, 'branch', 'develop');
    gitIn(repo, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
    gitIn(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
    gitIn(repo, 'checkout', '-q', 'develop');
    const third = await startDaemon({ repo, env });
    expect(third.config?.integrationBranch).toEqual({ value: 'main', source: 'pinned' });
    await stopDaemon({ repo, env });

    // An explicit different branch is refused while the run holds a launch, and leaves no override behind.
    await expect(startDaemon({ repo, env, overrides: { integrationBranch: 'develop' } })).rejects.toThrow(/pinned to main/);
    const log = readFileSync(paths.daemonLog, 'utf8');
    expect(log).toContain('names develop');
    expect(log).toContain('fresh run directory');
    const fourth = await startDaemon({ repo, env });
    expect(fourth.config?.integrationBranch).toEqual({ value: 'main', source: 'pinned' });
    expect(readConfigJson(paths.runDir)?.overrides).toEqual({ runnerCommand: scriptedCommand, capacity: 3, claude: { model: 'claude-sonnet-5-5' } });
    await stopDaemon({ repo, env });
  }, 180_000);

  it('the file naming another branch on an untouched run re-pins it with a new baselineHead', async () => {
    env = { ...process.env, ORCH_HOME: fresh('orch-pin-home-') };
    const repo = realpathSync(makeRepo(fresh('orch-pin-repo-')));
    writeFileSync(path.join(repo, 'orchestrator.yaml'), `runnerCommand: ${JSON.stringify(scriptedCommand)}\ncheckCommand: "true"\n`);
    const paths = runPaths(repo, env);
    const first = await startDaemon({ repo, env });
    expect(first.config?.integrationBranch).toEqual({ value: 'main', source: 'detected' });
    expect(first.config?.checkCommand).toEqual({ value: 'true', source: 'file' });
    await stopDaemon({ repo, env });
    const mainHead = gitIn(repo, 'rev-parse', 'main');
    gitIn(repo, 'checkout', '-q', '-b', 'develop');
    writeFileSync(path.join(repo, 'dev.txt'), 'x\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-q', '-m', 'dev');
    gitIn(repo, 'checkout', '-q', 'main');
    writeFileSync(path.join(repo, 'orchestrator.yaml'), `runnerCommand: ${JSON.stringify(scriptedCommand)}\ncheckCommand: "true"\nintegrationBranch: develop\n`);
    const second = await startDaemon({ repo, env });
    expect(second.config?.integrationBranch).toEqual({ value: 'develop', source: 'file' });
    await stopDaemon({ repo, env });
    const store = new SqliteStore(path.join(paths.runDir, 'store.sqlite'));
    expect(store.getKv('integrationBranch')).toBe('develop');
    expect(store.getKv('baselineHead')).toBe(gitIn(repo, 'rev-parse', 'develop'));
    expect(store.getKv('baselineHead')).not.toBe(mainHead);
    store.close();
  }, 60_000);

  // See specs/worker-runners "Runner kinds and defaults" and specs/toolchain-discovery "Runtime overrides and start-only keys".
  it('selects codex through the route and a namespaced start argument, records the codex leaves, and refuses an unknown kind or an effort the kind lacks', async () => {
    env = { ...process.env, ORCH_HOME: fresh('orch-kind-home-') };
    const repo = realpathSync(makeRepo(fresh('orch-kind-repo-')));
    writeFileSync(path.join(repo, 'orchestrator.yaml'), `runnerCommand: ${JSON.stringify(scriptedCommand)}\ncheckCommand: "true"\n`);
    const paths = runPaths(repo, env);
    const first = await startDaemon({ repo, env, overrides: { codex: { model: 'gpt-6-pro' } } });
    expect(first.config?.runnerKind).toEqual({ value: 'claude-code', source: 'default' });
    expect(first.config?.codex.model).toEqual({ value: 'gpt-6-pro', source: 'argument' });
    expect((await http(first.url, 'PUT', '/v1/config', { effort: 'ultra' })).body).toMatchObject({ key: 'effort', error: expect.stringContaining('claude-code') });
    const put = await http(first.url, 'PUT', '/v1/config', { runnerKind: 'codex' });
    expect(put.status).toBe(200);
    const record = readConfigJson(paths.runDir);
    expect(record?.config.runnerKind).toEqual({ value: 'codex', source: 'argument' });
    expect(record?.config.model).toEqual({ value: 'gpt-6-pro', source: 'argument', applied: true });
    expect(record?.config.allowedTools).toMatchObject({ value: [], applied: false });
    expect(record?.config.codex).toMatchObject({ effort: { value: 'medium', source: 'default' }, sandbox: { value: 'workspace-write', source: 'default' }, ignoreUserConfig: { value: true, source: 'default' }, ephemeral: { value: true, source: 'default' } });
    expect((await http(first.url, 'PUT', '/v1/config', { effort: 'ultra' })).status).toBe(200);
    const cursor = await http(first.url, 'PUT', '/v1/config', { runnerKind: 'cursor' });
    expect(cursor.status).toBe(400);
    expect(cursor.body).toMatchObject({ key: 'runnerKind' });
    const huge = await http(first.url, 'PUT', '/v1/config', { effort: 'huge' });
    expect(huge.status).toBe(400);
    expect(huge.body).toMatchObject({ key: 'effort', error: expect.stringContaining('codex') });
    expect(readConfigJson(paths.runDir)?.overrides).toEqual({ runnerKind: 'codex', codex: { model: 'gpt-6-pro', effort: 'ultra' } });
    await stopDaemon({ repo, env });
  }, 60_000);

  // See specs/worker-runners "Runner kinds and defaults" and "Sandbox and commit policy", and specs/model-selection "Run default model and effort".
  it('selects opencode in the file, resolves its defaults, takes the dotted opencode keys at start and a provider/model through the route, and refuses one for claude-code', async () => {
    env = { ...process.env, ORCH_HOME: fresh('orch-oc-home-') };
    const repo = realpathSync(makeRepo(fresh('orch-oc-repo-')));
    writeFileSync(path.join(repo, 'orchestrator.yaml'), `runnerCommand: ${JSON.stringify(scriptedCommand)}\ncheckCommand: "true"\nrunner:\n  kind: opencode\n`);
    const paths = runPaths(repo, env);
    const plain = await startDaemon({ repo, env });
    expect(plain.config?.runnerKind).toEqual({ value: 'opencode', source: 'file' });
    expect(plain.config?.model).toEqual({ value: 'anthropic/claude-opus-5-5', source: 'default', applied: true });
    expect(plain.config?.allowedTools).toMatchObject({ value: [], applied: false });
    expect(plain.config?.opencode).toMatchObject({
      model: { value: 'anthropic/claude-opus-5-5', source: 'default' },
      commit: { value: 'agent', source: 'default' },
      permission: { value: 'derived', source: 'default' },
      dataDir: { value: 'shared', source: 'default' },
      ignoreUserConfig: { value: false, source: 'default' },
      pure: { value: true, source: 'default' },
      snapshots: { value: false, source: 'default' },
    });
    await stopDaemon({ repo, env, reap: true });

    const set = await startDaemon({ repo, env, overrides: parseSetFlags(['opencode.model=opencode/big-pickle', 'opencode.dataDir=launch']) });
    expect(set.config?.model).toEqual({ value: 'opencode/big-pickle', source: 'argument', applied: true });
    expect(set.config?.opencode).toMatchObject({ dataDir: { value: 'launch', source: 'argument' }, permission: { value: 'derived', source: 'default' } });
    const flat = await http(set.url, 'PUT', '/v1/config', { model: 'ollama/qwen3.6:35b-mlx', effort: 'ultra' });
    expect(flat.body).toMatchObject({ key: 'effort', error: expect.stringContaining('opencode') });
    expect((await http(set.url, 'PUT', '/v1/config', { model: 'ollama/qwen3.6:35b-mlx', effort: 'max' })).status).toBe(200);
    expect(readConfigJson(paths.runDir)?.config.model).toEqual({ value: 'ollama/qwen3.6:35b-mlx', source: 'argument', applied: true });
    const claude = await http(set.url, 'PUT', '/v1/config', { runnerKind: 'claude-code', model: 'opencode/big-pickle' });
    expect(claude.status).toBe(400);
    expect(claude.body).toMatchObject({ key: 'model' });
    expect(readConfigJson(paths.runDir)?.overrides).toEqual({ opencode: { model: 'ollama/qwen3.6:35b-mlx', effort: 'max', dataDir: 'launch' } });
    // A nested OpenRouter selector goes through the route whole; an unsafe nested one is refused naming the key (provider-profile-equivalence task 1.4).
    const traversal = await http(set.url, 'PUT', '/v1/config', { opencode: { model: 'openrouter/../model' } });
    expect(traversal.status).toBe(400);
    expect(traversal.body).toMatchObject({ key: 'opencode.model' });
    expect((await http(set.url, 'PUT', '/v1/config', { model: 'openrouter/deepseek/deepseek-v4.1-flash-1017' })).status).toBe(200);
    expect(readConfigJson(paths.runDir)?.config.model).toEqual({ value: 'openrouter/deepseek/deepseek-v4.1-flash-1017', source: 'argument', applied: true });
    await stopDaemon({ repo, env });
  }, 60_000);
});

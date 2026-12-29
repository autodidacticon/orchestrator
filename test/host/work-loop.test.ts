import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { composeOpenCodeCommand, OpenCodeRunner, openCodePermission, type OpenCodeSettings } from '../../src/runner/opencode.js';
import { DEFAULT_OPENCODE_COMMAND } from '../../src/runner/command.js';
import type { Launch } from '../../src/state/store.js';
import { agentFailuresFile, loopDiagnostics, makeSlice, type SliceHarness, tsxCommand, tsxLoader } from '../slice/harness.js';
// @ts-expect-error a plain .mjs host script without type declarations
import { codexThreadId, DEFAULT_GAP_AFTER_MS, DEFAULT_MAX_SILENCE_MS, launchState, makeAdapter, noteEveryMs, packageModules, parseWorkArgs, renewEveryMs, silenceClock, silenceLimitMs, startRenewal, stopVerdict, watchVerdict, workerPreamble } from '../../hosts/codex/bin/work.mjs';

/**
 * The work loop by runner kind (hosts/codex/bin/work.mjs) with `--runner opencode` against a
 * pull-mode opencode run, with a fake `opencode` first on PATH. The fake records its argv, its
 * environment and its stdin, runs the scripted behaviour through the HTTP API (it is not a model),
 * and prints the recorded JSONL of test/fixtures/opencode/events/H1.jsonl; with `opencodeMode: locked`
 * in the task payload it prints the recorded `database is locked` startup failure (K2.err) instead.
 * See specs/host-integration "Work loop by runner kind".
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const workMjs = path.resolve(here, '../../hosts/codex/bin/work.mjs');
const scripted = path.resolve(here, '../agents/scripted.ts');
const events = path.resolve(here, '../fixtures/opencode/events');
const execFileP = promisify(execFile);

let h: SliceHarness | undefined;
let child: ChildProcess | undefined;
afterEach(async () => {
  child?.kill('SIGKILL');
  child = undefined;
  await h?.cleanup();
  h = undefined;
});

const FAKE = `import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const stdin = readFileSync(0, 'utf8');
const orchDir = path.join(process.cwd(), '.orchestrator');
mkdirSync(orchDir, { recursive: true });
const keys = ['OPENCODE_CONFIG_CONTENT', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'ORCH_API', 'ORCH_LAUNCH_ID', 'ORCH_TOKEN', 'ORCH_RETRY_WINDOW_MS', 'ORCH_COMMIT_POLICY', 'ORCH_URL'];
const env = Object.fromEntries(keys.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
const briefPath = path.join(orchDir, 'brief.json');
const brief = JSON.parse(readFileSync(briefPath, 'utf8'));
const read = (f) => { try { return readFileSync(path.join(orchDir, f), 'utf8'); } catch { return undefined; } };
// Outside the worktree, which is removed once the task is done.
writeFileSync(path.join(process.env.FAKE_OPENCODE_CAPTURE, process.env.ORCH_LAUNCH_ID + '.json'), JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), cwd: process.cwd(), env, stdin, brief: read('brief.md'), prompt: read('opencode-work-prompt.md'), configFile: read('opencode.json'), configMode: statSync(path.join(orchDir, 'opencode.json')).mode & 0o777 }, null, 2));
if (brief.task.opencodeMode === 'locked') {
  process.stderr.write(readFileSync(${JSON.stringify(path.join(events, 'K2.err'))}, 'utf8'));
  process.exit(1);
}
if (brief.task.opencodeMode === 'limited') {
  process.stdout.write(JSON.stringify({ type: 'step_start', part: {} }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'error', error: { name: 'APIError', data: { message: 'Rate limit reached. Please try again in 600s' } } }) + '\\n');
  process.exit(1);
}
// hang: the first launch of the task never writes and never exits (a provider stream error, ORC-79); later launches run normally.
const hung = path.join(process.env.FAKE_OPENCODE_CAPTURE, 'hung-' + brief.taskId);
if (brief.task.opencodeMode === 'hang' && !existsSync(hung)) {
  writeFileSync(hung, String(process.pid));
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1 << 30);
  await new Promise(() => {});
}
// orphan: the first launch exits at once without a report, leaving a grandchild that holds its stdout open (ORC-90).
if (brief.task.opencodeMode === 'orphan' && !existsSync(hung)) {
  const { spawn } = await import('node:child_process');
  // The marker path in its argv lets the test's cleanup recognise it as its own before killing it.
  const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', hung], { stdio: ['ignore', 'inherit', 'inherit'] });
  writeFileSync(hung, String(g.pid));
  process.exit(0);
}
// slow: one long silent step (a full test suite in the foreground), then the normal run.
if (brief.task.opencodeMode === 'slow') await new Promise((r) => setTimeout(r, Number(brief.task.slowMs)));
const lines = readFileSync(${JSON.stringify(path.join(events, 'H1.jsonl'))}, 'utf8').trimEnd().split('\\n');
writeSync(1, lines[0] + '\\n');
process.argv = [process.argv[0], ${JSON.stringify(scripted)}, briefPath];
const { finished } = await import(pathToFileURL(${JSON.stringify(scripted)}).href);
await finished;
for (const l of lines.slice(1)) writeSync(1, l + '\\n');
`;

/** A bin directory whose `opencode` is the fake. */
function binDir(h: SliceHarness): string {
  const dir = path.join(h.dir, 'bin');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'fake-opencode.mjs'), FAKE);
  writeFileSync(path.join(dir, 'opencode'), `#!/bin/sh\nexec ${tsxCommand(path.join(dir, 'fake-opencode.mjs'))} "$@"\n`, { mode: 0o755 });
  return dir;
}

function captureDir(h: SliceHarness): string {
  const dir = path.join(h.dir, 'captures');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function startLoop(h: SliceHarness, bin: string, args: string[]): { done: Promise<{ code: number | null; stdout: string; stderr: string }>; stderr: () => string } {
  let stdout = '';
  let stderr = '';
  child = spawn(process.execPath, ['--import', tsxLoader, workMjs, '--url', h.orch.apiBaseUrl, '--poll-ms', '300', ...args], {
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}`, FAKE_OPENCODE_CAPTURE: captureDir(h), FAKE_AGENT_FAILURES: agentFailuresFile(h) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', (d: Buffer) => (stdout += d.toString()));
  child.stderr!.on('data', (d: Buffer) => (stderr += d.toString()));
  const c = child;
  return { done: new Promise((resolve) => c.on('close', (code) => resolve({ code, stdout, stderr }))), stderr: () => stderr };
}

interface Capture {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  brief?: string;
  prompt?: string;
  configFile?: string;
  configMode: number;
}

const one = (extra = '') => `nodes:\n  - { id: T1, title: One, description: d, acceptanceCriteria: [a], deps: [], behavior: commitAndSubmit${extra} }`;
const opencodePull = { runner: { mode: 'pull' as const, kind: 'opencode' as const } };

describe('work loop --runner opencode (work.mjs, fake opencode on PATH)', () => {
  it('a claimed opencode launch runs the composed opencode run with the per-launch config, and its usage is posted with source worker', async () => {
    h = await makeSlice({ graph: one(), config: opencodePull });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const loop = startLoop(h, binDir(h), ['--runner', 'opencode', '--workers', '1', '--run-tag', 'oc', '--idle-exit-ms', '20000']);
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000, loopDiagnostics(h, loop.stderr, ['T1']));
    const timer = setInterval(() => void h?.orch.tick(), 100);
    const out = await loop.done.finally(() => clearInterval(timer));
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(/stops: (the run is finished|nothing is claimable for opencode and the run waits on a human)/);

    const [l] = h.store.listLaunches();
    expect(l!.runner).toBe('opencode');
    expect(l!.worker?.id).toBe('oc-1');
    expect(l!.pid).toBeUndefined();
    // H1.jsonl: one step_finish with input 14534, output 11, reasoning 19.
    expect(l!.usageSource).toBe('worker');
    expect(l!.tokens?.input).toBe(14534);
    expect(l!.tokens?.output).toBeGreaterThanOrEqual(11);
    const usage = h.store.listEvents({ kind: 'operator.usage' }).map((e) => e.payload as { workerId?: string });
    expect(usage.map((p) => p.workerId)).toEqual(['oc-1']);
    const claims = h.store.listEvents({ kind: 'operator.claim' }).map((e) => e.payload as { runner?: unknown });
    expect(claims.length).toBeGreaterThan(0);
    expect(claims.every((p) => p.runner === 'opencode')).toBe(true);

    // The command: the default template, -m with the launch's model, stdin from the loop's prompt file.
    const cap = JSON.parse(readFileSync(path.join(captureDir(h), `${l!.launchId}.json`), 'utf8')) as Capture;
    expect(cap.cwd.endsWith(path.join('worktrees', path.basename(l!.worktree)))).toBe(true);
    expect(cap.argv.slice(0, 3)).toEqual(['run', '--format', 'json']);
    expect(cap.argv).toContain('--pure');
    expect(cap.argv[cap.argv.indexOf('-m') + 1]).toBe(l!.model);
    expect(cap.stdin.startsWith('You are an OpenCode worker')).toBe(true);
    expect(cap.stdin).toContain('orchestrator_report');
    expect(cap.stdin).toContain(`claimed launch ${l!.launchId}`);
    expect(cap.brief).toBeTruthy();
    expect(cap.stdin.endsWith(cap.brief!)).toBe(true);
    // Stdin is redirected from the loop's prompt file (the preamble, then the brief).
    expect(cap.stdin).toBe(cap.prompt);
    // The shim's identity comes from the environment the MCP child inherits.
    expect(cap.env['ORCH_LAUNCH_ID']).toBe(l!.launchId);
    expect(cap.env['ORCH_TOKEN']).toBe(l!.token);
    expect(cap.env['ORCH_API']).toBe(h.orch.apiBaseUrl);
    expect(cap.env['ORCH_URL']).toBeUndefined();
    // dataDir shared and ignoreUserConfig false by default: no XDG overrides.
    expect(cap.env['XDG_DATA_HOME']).toBeUndefined();
    expect(cap.env['XDG_CONFIG_HOME']).toBeUndefined();

    const config = JSON.parse(cap.env['OPENCODE_CONFIG_CONTENT']!) as { mcp: Record<string, { command: string[]; timeout: number }>; permission: unknown; snapshots?: boolean };
    const shim = config.mcp['orchestrator']!;
    expect(shim.command[0]).toBe('node');
    expect(shim.command.at(-1)).toMatch(/agent[/\\]mcp-shim\.(ts|js)$/);
    expect(shim.timeout).toBe(h.config.maxWaitMs + 60_000);
    expect(config.snapshots).toBe(false);
    // The ruleset is the one the runner derives from the rules the claim carries.
    const allowedTools = h.orch.openCodeAllowedTools();
    expect(config.permission).toEqual(openCodePermission('derived', allowedTools, h.config.checkCommand));
    expect(JSON.parse(cap.configFile!)).toEqual(config);
    expect(cap.configMode).toBe(0o600);
  }, 90_000);

  it('an opencode claim carries the runner.opencode settings, the allowedTools, the long-poll ceiling, and the agent environment', async () => {
    h = await makeSlice({ graph: one(), config: { runner: { mode: 'pull', kind: 'opencode', opencode: { permission: 'allow', dataDir: 'launch' } } } });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const res = await fetch(`${h.orch.apiBaseUrl}/v1/claims`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workerId: 'w', runner: 'opencode' }) });
    const body = (await res.json()) as {
      token: string;
      runner: string;
      commitPolicy: string;
      codex?: unknown;
      opencode: { settings: OpenCodeSettings; allowedTools: string[]; maxWaitMs: number; retryWindowMs: number; env: Record<string, string> };
    };
    expect(res.status).toBe(200);
    expect(body.runner).toBe('opencode');
    expect(body.commitPolicy).toBe('agent');
    expect(body.codex).toBeUndefined();
    expect(body.opencode.settings.permission).toBe('allow');
    expect(body.opencode.settings.dataDir).toBe('launch');
    expect(body.opencode.allowedTools).toEqual(h.orch.openCodeAllowedTools());
    expect(body.opencode.maxWaitMs).toBe(h.config.maxWaitMs);
    expect(body.opencode.retryWindowMs).toBe(h.config.retryWindowMs);
    expect(body.opencode.env['ORCH_TOKEN']).toBe(body.token);
    expect(body.opencode.env['ORCH_API']).toBe(h.orch.apiBaseUrl);
  });

  it('a recorded `database is locked` start is named startupContended and released with keep for a relaunch, not failed', async () => {
    h = await makeSlice({ graph: one(', opencodeMode: locked'), config: opencodePull });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const loop = startLoop(h, binDir(h), ['--runner', 'opencode', '--workers', '1', '--run-tag', 'lk', '--max-failures', '2']);
    const timer = setInterval(() => void h?.orch.tick(), 100);
    const out = await loop.done.finally(() => clearInterval(timer));
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(/opencode exited \(code 1\) startupContended/);
    expect(out.stderr).toMatch(/2 launches in a row ended without opencode running or reporting/);
    const releases = h.store.listEvents({ kind: 'operator.release' }).map((e) => e.payload as { keep?: boolean; reason?: string });
    expect(releases.length).toBe(2);
    expect(releases.every((r) => r.keep === true && /opencode failed to start: startupContended/.test(String(r.reason)))).toBe(true);
    // Nothing ran, so each release returned the task to unstarted at no cost: no attempt was charged.
    const claimed = h.store.listLaunches().filter((l) => l.worker);
    expect(claimed.length).toBe(2);
    expect(claimed.every((l) => l.worker?.id === 'lk-1' && l.pid === undefined && l.status === 'ended')).toBe(true);
    const entry = h.orch.entry('T1');
    expect(['unstarted', 'running']).toContain(entry.status.kind);
    expect(entry.attempts ?? 0).toBe(0);
    const result = JSON.parse(out.stdout.trim().split('\n').pop()!) as { runner: string; outcomes: Array<{ result: string }> };
    expect(result.runner).toBe('opencode');
    expect(result.outcomes.map((o) => o.result)).toEqual(['contended', 'contended']);
  }, 90_000);

  it('a release the daemon confirms as a provider limit holds the pool and does not count toward --max-failures', async () => {
    h = await makeSlice({ graph: one(', opencodeMode: limited'), config: opencodePull });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const loop = startLoop(h, binDir(h), ['--runner', 'opencode', '--workers', '1', '--run-tag', 'lm', '--max-failures', '1', '--idle-exit-ms', '1500']);
    const timer = setInterval(() => void h?.orch.tick(), 100);
    try {
      await h.waitFor(() => h!.orch.limitPools().length === 1, 20_000);
      await new Promise((r) => setTimeout(r, 2500));
      expect(child?.exitCode, loop.stderr()).toBeNull();
      expect(loop.stderr()).not.toMatch(/launches in a row ended without/);
      expect(h.orch.limitPools()).toMatchObject([{ name: 'opencode' }]);
      expect(h.orch.entry('T1').attempts ?? 0).toBe(0);
    } finally {
      clearInterval(timer);
    }
  }, 60_000);

  it('against a daemon with no opencode launches, --runner opencode exits by the idle rule naming opencode', async () => {
    h = await makeSlice({ graph: one(), config: { runner: { mode: 'pull', kind: 'codex' } } });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const loop = startLoop(h, binDir(h), ['--runner', 'opencode', '--idle-exit-ms', '500']);
    const out = await loop.done;
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(/stops: nothing claimable for opencode for 500ms/);
    // The codex launch was left alone.
    expect(h.store.listLaunches({ status: 'claimable' }).length).toBe(1);
  }, 30_000);
});

/** Whether a process is alive; a zombie is not. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Kill the process the fake recorded in `marker`, only if it is still the test's own: its command line
 * names this harness's directory (the fake's script or the marker). A recycled pid is left alone.
 */
function killOwnFake(marker: string, harnessDir: string): void {
  const pid = existsSync(marker) ? Number(readFileSync(marker, 'utf8')) : 0;
  if (!pid || !pidAlive(pid)) return;
  let command = '';
  try {
    command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  } catch {
    return;
  }
  if (command.includes(harnessDir)) process.kill(pid, 'SIGKILL');
}

describe('work loop ends a hung agent (ORC-79)', () => {
  // The fake's first launch of T1 never writes and never exits, and ignores SIGTERM, so only the SIGKILL escalation ends it.
  const health = (over: { stuckAfterMs?: number; stuckFailAfterMs?: number } = {}) => ({ stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0, baseMovedNotice: true, ...over });

  /**
   * Each launch row as it was when the daemon began removing its worktree. A tick that read the launch as live
   * before it ended can still record a progress signal on the ended row afterwards: its worktree fingerprint,
   * taken while `git worktree remove` has deleted tracked files but not yet `.git`, differs from the claim's
   * baseline (openspec/changes/suite-flake-causes). The row at removal is what the run decided on.
   */
  function rowsAtRemoval(h: SliceHarness): Map<string, Launch> {
    const rows = new Map<string, Launch>();
    const ws = h.orch.workspace;
    const remove = ws.remove.bind(ws);
    ws.remove = async (launch, opts) => {
      const row = h.store.getLaunch(launch.launchId);
      if (row && !rows.has(launch.launchId)) rows.set(launch.launchId, { ...row });
      return remove(launch, opts);
    };
    return rows;
  }

  /**
   * ORCH_TEST_REPRO=silent-agent-progress makes that race happen on demand (see openspec/changes/suite-flake-causes):
   * the first tick fingerprint of T1's first launch after its baseline is held until the release has ended the
   * launch and its worktree removal is part way, in the state `git worktree remove` passes through (it deletes
   * entries in directory order, `.git` last: a tracked file gone, `.git` still there). The held read then runs,
   * and the real removal follows.
   */
  function injectRemovalRace(h: SliceHarness): { hit: () => boolean } {
    const ws = h.orch.workspace;
    const fingerprint = ws.fingerprint.bind(ws);
    const remove = ws.remove.bind(ws);
    let releasing = false;
    let held: Promise<unknown> | undefined;
    let midway!: () => void;
    const reached = new Promise<void>((r) => (midway = r));
    let hit = false;
    const release = h.orch.release.bind(h.orch);
    h.orch.release = (...a: Parameters<typeof release>) => {
      releasing = true;
      return release(...a);
    };
    ws.fingerprint = (launch) => {
      // The claim's baseline (no fingerprint stored yet) and the release's own read pass through.
      if (held || releasing || !h.store.getLaunch(launch.launchId)?.fingerprint) return fingerprint(launch);
      const p = reached.then(() => fingerprint(launch));
      held = p.then(() => (hit = true), () => undefined);
      return p;
    };
    ws.remove = async (launch, opts) => {
      if (held && !hit && existsSync(launch.worktree)) {
        execFileSync('rm', ['-f', path.join(launch.worktree, 'shared.txt')]);
        midway();
        await held;
      }
      return remove(launch, opts);
    };
    return { hit: () => hit };
  }

  /** Wait, without ticking the daemon, until the loop has claimed T1 and logged the limit it took from the claim, just before the spawn. */
  async function claimed(h: SliceHarness, loop: { stderr: () => string }): Promise<Launch> {
    for (const deadline = Date.now() + 30_000; ; await new Promise((r) => setTimeout(r, 20))) {
      const [l] = h.store.listLaunches({ taskId: 'T1', status: 'live' });
      if (l?.worker && /; silence limit \d+ms/.test(loop.stderr())) return l;
      if (Date.now() > deadline) throw new Error(`the loop never claimed T1; loop stderr:\n${loop.stderr()}`);
    }
  }

  /** Raise the daemon's stuck fail limit through PUT /v1/config, as an operator would. */
  async function raiseStuckFail(h: SliceHarness, ms: number): Promise<void> {
    const res = await fetch(`${h.orch.apiBaseUrl}/v1/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ health: { stuckFailAfterMs: ms } }) });
    expect(res.status, await res.clone().text()).toBe(200);
  }

  async function hangThenRun(config: Record<string, unknown>, args: string[] = [], mode: 'hang' | 'orphan' = 'hang', onClaimed?: () => Promise<void>) {
    h = await makeSlice({ graph: one(`, opencodeMode: ${mode}`), config: { ...opencodePull, ...config } });
    const repro = process.env['ORCH_TEST_REPRO'] === 'silent-agent-progress' ? injectRemovalRace(h) : undefined;
    const atRemoval = rowsAtRemoval(h);
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const loop = startLoop(h, binDir(h), ['--runner', 'opencode', '--workers', '1', '--run-tag', 'hg', '--idle-exit-ms', '20000', ...args]);
    const marker = path.join(captureDir(h), 'hung-T1');
    let timer: NodeJS.Timeout | undefined;
    try {
      if (onClaimed) {
        await claimed(h, loop);
        await onClaimed();
      }
      // Tick only once the fake hangs, so that a slow start under load is not what the daemon ends.
      // A plain poll: the harness's waitFor ticks the daemon.
      for (const deadline = Date.now() + 30_000; !existsSync(marker); await new Promise((r) => setTimeout(r, 50))) {
        if (Date.now() > deadline) throw new Error(`the fake never hung; loop stderr:\n${loop.stderr()}`);
      }
      timer = setInterval(() => void h?.orch.tick(), 100);
      // Bounded well under the test timeout: a loop that still waits on the hung agent fails here.
      await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 40_000, loopDiagnostics(h, loop.stderr, ['T1']));
      const out = await loop.done;
      expect(out.code, out.stderr).toBe(0);
      const launches = h.store.listLaunches({ taskId: 'T1' }).sort((a, b) => a.launchNo - b.launchNo);
      expect(launches.length).toBe(2);
      const [first, second] = launches as [Launch, Launch];      // The hung agent's process group was ended, and the same loop claimed the next launch and finished it.
      const cap = JSON.parse(readFileSync(path.join(captureDir(h), `${first.launchId}.json`), 'utf8')) as Capture & { pid: number };
      expect(pidAlive(cap.pid)).toBe(false);
      expect(second.worker?.id).toBe('hg-1');
      const result = JSON.parse(out.stdout.trim().split('\n').pop()!) as { outcomes: Array<{ launchId: string; result: string }> };
      expect(result.outcomes.map((o) => o.result)).toEqual(['hung', 'started']);
      return { first, second, out, atRemoval, repro };
    } finally {
      clearInterval(timer);
      // A failed run must not leave the hung fake behind.
      killOwnFake(marker, h!.dir);
    }
  }

  // ORC-85: one long command (here the agent is silent throughout) must not lose the launch while the loop's child lives.
  it('the loop renews the lease of a silent agent: the claim outlives several TTLs and the renewals are not progress', async () => {
    const ttl = 1500;
    const silence = 4 * ttl;
    const { first, out, atRemoval, repro } = await hangThenRun({ leaseTtlMs: ttl, health: health() }, ['--max-silence-ms', String(silence)]);
    // The loop, not the lease, ended the launch, after its silence limit of four TTLs.
    expect(first).toMatchObject({ status: 'ended', endReason: 'released' });
    expect(h!.store.listEvents({ kind: 'launch.ended', launchId: first.launchId }).map((e) => e.payload)).toEqual([{ endReason: 'released' }]);
    const claimedAt = h!.store.listEvents({ kind: 'launch.claimed', launchId: first.launchId })[0]!.ts;
    const [released] = h!.store.listEvents({ kind: 'launch.released', launchId: first.launchId });
    expect(released!.ts - claimedAt).toBeGreaterThanOrEqual(silence);
    expect(out.stderr).toMatch(/no output for \d+s \(limit 6000ms\)/);
    // No call from the agent and no worktree change: the renewals left the progress clock at the claim,
    // so the release found no progress and the task went back unstarted at no cost.
    expect(h!.store.listEvents({ kind: 'agent.heartbeat', launchId: first.launchId })).toEqual([]);
    expect(released!.payload).toMatchObject({ progressed: false, kept: false });
    expect(h!.orch.entry('T1').attempts).toBe(0);
    // Read as the row stood when the release removed the worktree, not after: a tick that read the launch as live
    // before the release may record a worktree signal on the ended row from a half-removed worktree (product defect,
    // proposal in openspec/changes/suite-flake-causes).
    const row = atRemoval.get(first.launchId)!;
    expect(row).toMatchObject({ status: 'ended', endReason: 'released' });
    expect(row.progressAt).toBe(first.worker!.claimedAt);
    expect(row.lastSignal).toBe('claimed');
    if (repro) {
      // The injected race took place: the ended row's progress clock moved after the release.
      expect(repro.hit()).toBe(true);
      expect(h!.store.getLaunch(first.launchId)).toMatchObject({ lastSignal: 'worktree' });
    }
  }, 150_000);

  // ORC-90: renewal follows the agent process (`exit`), not the pipes (`close`), which a grandchild may hold.
  it('renewal stops when the agent exits, though a grandchild keeps its stdout open: the lease expires, not the silence limit', async () => {
    const ttl = 1500;
    const silence = 20_000;
    const { first } = await hangThenRun({ leaseTtlMs: ttl, health: health() }, ['--max-silence-ms', String(silence)], 'orphan');
    expect(first).toMatchObject({ status: 'ended', endReason: 'leaseExpired' });
    const claimedAt = h!.store.listEvents({ kind: 'launch.claimed', launchId: first.launchId })[0]!.ts;
    // Well before the silence limit, which renewals until `close` would have reached first.
    expect(first.endedAt! - claimedAt).toBeLessThan(silence / 2);
    expect(h!.store.listEvents({ kind: 'operator.release', launchId: first.launchId })).toEqual([]);
  }, 150_000);

  it('an agent silent for longer than several TTLs under the loop keeps its launch and submits on it', async () => {
    const ttl = 1500;
    h = await makeSlice({ graph: one(', opencodeMode: slow, slowMs: 5000'), config: { ...opencodePull, leaseTtlMs: ttl, health: health() } });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const loop = startLoop(h, binDir(h), ['--runner', 'opencode', '--workers', '1', '--run-tag', 'slow', '--idle-exit-ms', '20000']);
    const timer = setInterval(() => void h?.orch.tick(), 100);
    try {
      await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000, loopDiagnostics(h, loop.stderr, ['T1']));
      const out = await loop.done;
      expect(out.code, out.stderr).toBe(0);
    } finally {
      clearInterval(timer);
    }
    const launches = h.store.listLaunches({ taskId: 'T1' });
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ endReason: 'reported', worker: { id: 'slow-1' } });
    expect(h.orch.entry('T1')).toMatchObject({ attempts: 0, launches: 1 });
    expect(h.store.listEvents({ kind: 'launch.ended', taskId: 'T1' }).map((e) => e.payload?.['endReason'])).toEqual(['reported']);
  }, 150_000);

  it('a claim whose loop is gone expires within the TTL plus a tick, though its agent still runs', async () => {
    const ttl = 1500;
    h = await makeSlice({ graph: one(', opencodeMode: hang'), config: { ...opencodePull, leaseTtlMs: ttl, health: health() } });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const loop = startLoop(h, binDir(h), ['--runner', 'opencode', '--workers', '1', '--run-tag', 'gone', '--idle-exit-ms', '20000']);
    const marker = path.join(captureDir(h), 'hung-T1');
    let timer: NodeJS.Timeout | undefined;
    try {
      for (const deadline = Date.now() + 30_000; !existsSync(marker); await new Promise((r) => setTimeout(r, 50))) {
        if (Date.now() > deadline) throw new Error(`the fake never hung; loop stderr:\n${loop.stderr()}`);
      }
      timer = setInterval(() => void h?.orch.tick(), 100);
      const [claimed] = h.store.listLaunches({ status: 'live' });
      // Two TTLs under the loop's renewal: still live.
      await new Promise((r) => setTimeout(r, 2 * ttl));
      expect(h.store.getLaunch(claimed!.launchId)?.status).toBe('live');
      // The loop dies without a word; the detached agent lives on, unseen by the daemon.
      child!.kill('SIGKILL');
      await loop.done;
      const killedAt = Date.now();
      await h.waitFor(() => h!.store.getLaunch(claimed!.launchId)?.status === 'ended', 20_000);
      const ended = h.store.getLaunch(claimed!.launchId)!;
      expect(ended.endReason).toBe('leaseExpired');
      // Bound: the TTL plus one tick (100ms), with margin for a loaded machine.
      expect(ended.endedAt! - killedAt).toBeLessThanOrEqual(ttl + 100 + 1000);
      expect(h.orch.entry('T1')).toMatchObject({ attempts: 1 });
    } finally {
      clearInterval(timer);
      killOwnFake(marker, h!.dir);
    }
  }, 150_000);

  it('the daemon fails the silent claim as stuck; the loop ends the agent and claims the relaunch', async () => {
    // The claim now states stuckFailAfterMs, which would be the loop's own silence limit: set one well past it, so the daemon's verdict comes first.
    const { first, out } = await hangThenRun({ leaseTtlMs: 60_000, health: health({ stuckFailAfterMs: 1500 }) }, ['--max-silence-ms', '60000']);
    expect(first).toMatchObject({ status: 'ended', endReason: 'stuck' });
    expect(out.stderr).toMatch(/T1 ending opencode \(process group \d+\): the daemon ended the launch/);
    // The loop's renewal kept the lease, so stuck, not leaseExpired, ended it; the daemon's verdict stands and the loop does not release.
    expect(h!.store.listEvents({ kind: 'operator.release' })).toEqual([]);
  }, 150_000);

  it('past --max-silence-ms the loop ends the agent, releases the launch without keep, and claims the next one', async () => {
    const { first, out } = await hangThenRun({ leaseTtlMs: 60_000, health: health() }, ['--max-silence-ms', '5000']);
    expect(first).toMatchObject({ status: 'ended', endReason: 'released' });
    expect(out.stderr).toMatch(/T1 ending opencode \(process group \d+\): no output for \d+s \(limit 5000ms\)/);
    const releases = h!.store.listEvents({ kind: 'operator.release', launchId: first.launchId }).map((e) => e.payload as { keep?: boolean; reason?: string });
    expect(releases.length).toBe(1);
    expect(releases[0]!.keep).toBe(false);
    expect(releases[0]!.reason).toMatch(/opencode was terminated by the work loop: no output for/);
  }, 150_000);

  // See specs/host-integration "Work loop silence limit": the limit follows status unless --max-silence-ms pins it.
  const OLD_LIMIT = 4000;
  const NEW_LIMIT = 60_000;

  it('without --max-silence-ms the loop follows a raised stuck limit: the agent outlives the old limit', async () => {
    h = await makeSlice({ graph: one(', opencodeMode: hang'), config: { ...opencodePull, leaseTtlMs: 60_000, health: health({ stuckFailAfterMs: OLD_LIMIT }) } });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const loop = startLoop(h, binDir(h), ['--runner', 'opencode', '--workers', '1', '--run-tag', 'fl', '--idle-exit-ms', '20000']);
    const marker = path.join(captureDir(h), 'hung-T1');
    let timer: NodeJS.Timeout | undefined;
    try {
      const l = await claimed(h, loop);
      // Raised at once, well before the old limit, while the agent is silent.
      expect(loop.stderr()).toContain(`silence limit ${OLD_LIMIT}ms`);
      await raiseStuckFail(h, NEW_LIMIT);
      const raisedAt = Date.now();
      for (const deadline = Date.now() + 30_000; !existsSync(marker); await new Promise((r) => setTimeout(r, 50))) {
        if (Date.now() > deadline) throw new Error(`the fake never hung; loop stderr:\n${loop.stderr()}`);
      }
      timer = setInterval(() => void h?.orch.tick(), 100);
      // Several seconds past the old limit, counted from the raise (the loop's clock started before it, at spawn).
      await new Promise((r) => setTimeout(r, OLD_LIMIT + 5000 - (Date.now() - raisedAt)));
      expect(loop.stderr()).toContain(`silence limit ${OLD_LIMIT}ms -> ${NEW_LIMIT}ms`);
      expect(loop.stderr()).not.toMatch(/ending opencode/);
      expect(h.store.getLaunch(l.launchId)?.status).toBe('live');
      const cap = JSON.parse(readFileSync(path.join(captureDir(h), `${l.launchId}.json`), 'utf8')) as Capture & { pid: number };
      expect(pidAlive(cap.pid)).toBe(true);
      expect(h.store.listEvents({ kind: 'operator.release' })).toEqual([]);
    } finally {
      clearInterval(timer);
      child?.kill('SIGKILL');
      killOwnFake(marker, h!.dir);
    }
  }, 150_000);

  it('with --max-silence-ms at the old limit the raise does not move the loop: it ends the agent at that limit', async () => {
    const { first, out } = await hangThenRun({ leaseTtlMs: 60_000, health: health({ stuckFailAfterMs: OLD_LIMIT }) }, ['--max-silence-ms', String(OLD_LIMIT)], 'hang', () => raiseStuckFail(h!, NEW_LIMIT));
    // The daemon's limit was raised, so the loop, not the daemon, ended the launch.
    expect(first).toMatchObject({ status: 'ended', endReason: 'released' });
    expect(out.stderr).toMatch(new RegExp(`T1 ending opencode \\(process group \\d+\\): no output for \\d+s \\(limit ${OLD_LIMIT}ms\\)`));
    expect(out.stderr).not.toContain('silence limit 4000ms ->');
    expect(h!.orch.effective().config.health.stuckFailAfterMs).toBe(NEW_LIMIT);
  }, 150_000);
});

describe('composeOpenCodeCommand in the loop', () => {
  const settings: OpenCodeSettings = { permission: 'derived', dataDir: 'shared', ignoreUserConfig: false, pure: true, snapshots: false };
  const launch = { worktree: '/tmp/wt', launchId: 'L1', taskId: 'T1', model: 'opencode/big-pickle', effort: 'high' } as Pick<Launch, 'worktree' | 'launchId' | 'taskId' | 'model' | 'effort'>;

  it('is the command the OpenCode runner spawns, with the brief swapped for the loop prompt', () => {
    const cmd = composeOpenCodeCommand(launch, { settings });
    expect(cmd.endsWith('< /tmp/wt/.orchestrator/brief.md')).toBe(true);
    const swapped = composeOpenCodeCommand(launch, { settings, brief: '/tmp/wt/.orchestrator/opencode-work-prompt.md' });
    expect(swapped).toBe(cmd.replace('/tmp/wt/.orchestrator/brief.md', '/tmp/wt/.orchestrator/opencode-work-prompt.md'));
    const runner = new OpenCodeRunner({ command: DEFAULT_OPENCODE_COMMAND, settings: () => settings, maxWaitMs: 60_000, retryWindowMs: 1000, logDir: '/tmp' });
    expect((runner as unknown as { opts: { compose: (l: unknown) => string } }).opts.compose(launch)).toBe(cmd);
  });
});

describe('work.mjs by kind', () => {
  it('--runner defaults to codex and accepts opencode and agy; another kind is refused', () => {
    expect(parseWorkArgs([]).runner).toBe('codex');
    expect(parseWorkArgs(['--runner', 'opencode']).runner).toBe('opencode');
    expect(parseWorkArgs(['--runner', 'opencode']).runTag).toMatch(/^opencode-/);
    expect(parseWorkArgs(['--runner', 'agy']).runner).toBe('agy');
    expect(parseWorkArgs(['--runner', 'agy']).runTag).toMatch(/^agy-/);
    expect(() => parseWorkArgs(['--runner', 'claude-code'])).toThrow(/codex, opencode, agy/);
  });

  it('--help names --runner <codex|opencode|agy> with codex as the default', async () => {
    const { stdout } = await execFileP(process.execPath, [workMjs, '--help']);
    expect(stdout).toContain('--runner <codex|opencode|agy>');
    expect(stdout).toMatch(/--runner codex \(the default\)/);
  });

  it('the stop rule reads the chosen kind', () => {
    const base = { finished: false, stalled: false, paused: false, claimableByKind: { 'claude-code': 0, codex: 2, opencode: 0 }, liveLaunches: [], openQuestions: [], awaitingReview: [] };
    expect(stopVerdict(base, 0, 1000, 1000, 'opencode')).toEqual({ stop: true, why: 'nothing claimable for opencode for 1000ms' });
    expect(stopVerdict(base, 0, 1000, 1000).stop).toBe(false);
    expect(stopVerdict({ ...base, liveLaunches: [{ runner: 'opencode' }] }, 0, 5000, 1000, 'opencode').stop).toBe(false);
    expect(stopVerdict({ ...base, openQuestions: ['T1'] }, undefined, 0, 1000, 'opencode').why).toMatch(/for opencode and the run waits on a human/);
  });

  // ORC-132: a launch being prepared, or a task waiting for a prepare retry, keeps a loop of its kind up.
  it('the stop rule counts preparingByKind for the chosen kind; a status without it counts as 0', () => {
    const quiet = { finished: false, stalled: false, paused: false, claimableByKind: { 'claude-code': 0, codex: 0, opencode: 0 }, liveLaunches: [], verifying: [], openQuestions: ['T1'], awaitingReview: [] };
    const preparing = { ...quiet, preparingByKind: { codex: 1 } };
    expect(stopVerdict(preparing, undefined, 0, 1000, 'codex')).toEqual({ stop: false, quiet: false });
    expect(stopVerdict(preparing, undefined, 0, 1000, 'opencode')).toEqual({ stop: true, why: 'nothing is claimable for opencode and the run waits on a human' });
    const noQuestion = { ...preparing, openQuestions: [] };
    expect(stopVerdict(noQuestion, 0, 120_000, 120_000, 'codex').stop).toBe(false);
    expect(stopVerdict(noQuestion, 0, 500_000, 120_000, 'codex').stop).toBe(false);
    // An older daemon: no preparingByKind, so today's verdicts.
    expect(stopVerdict(quiet, undefined, 0, 1000, 'codex')).toEqual({ stop: true, why: 'nothing is claimable for codex and the run waits on a human' });
    expect(stopVerdict({ ...quiet, openQuestions: [] }, 0, 1000, 1000, 'codex')).toEqual({ stop: true, why: 'nothing claimable for codex for 1000ms' });
    expect(stopVerdict({ ...quiet, openQuestions: [] }, 0, 500, 1000, 'codex')).toEqual({ stop: false, quiet: true });
  });

  it('the silence limit: --max-silence-ms, else the claim, else 45 minutes; 0 is off', () => {
    expect(parseWorkArgs([]).maxSilenceMs).toBeUndefined();
    expect(parseWorkArgs(['--max-silence-ms', '0']).maxSilenceMs).toBe(0);
    expect(silenceLimitMs(undefined, {})).toBe(DEFAULT_MAX_SILENCE_MS);
    expect(DEFAULT_MAX_SILENCE_MS).toBe(45 * 60_000);
    expect(silenceLimitMs(undefined, { health: { stuckFailAfterMs: 7000 } })).toBe(7000);
    expect(silenceLimitMs(undefined, { health: { stuckFailAfterMs: 0 } })).toBe(DEFAULT_MAX_SILENCE_MS);
    expect(silenceLimitMs(2000, { health: { stuckFailAfterMs: 7000 } })).toBe(2000);
    expect(silenceLimitMs(0, { health: { stuckFailAfterMs: 7000 } })).toBe(0);
  });

  // See specs/host-integration "Work loop silence limit".
  it('the silence limit follows status: --max-silence-ms wins, a claim without health stays at 45 minutes, 0 is 45 minutes, unreadable keeps the previous', () => {
    const claim = { health: { stuckFailAfterMs: 7000 } };
    const status = (v: unknown) => ({ budgets: { stuckFailAfterMs: v } });
    expect(silenceLimitMs(2000, claim, status(60_000), 7000)).toBe(2000);
    expect(silenceLimitMs(2000, {}, status(60_000), 2000)).toBe(2000);
    expect(silenceLimitMs(0, claim, status(60_000), 0)).toBe(0);
    expect(silenceLimitMs(undefined, {}, status(60_000), DEFAULT_MAX_SILENCE_MS)).toBe(DEFAULT_MAX_SILENCE_MS);
    expect(silenceLimitMs(undefined, {}, status(1000), undefined)).toBe(DEFAULT_MAX_SILENCE_MS);
    expect(silenceLimitMs(undefined, claim, status(60_000), 7000)).toBe(60_000);
    expect(silenceLimitMs(undefined, claim, status(0), 7000)).toBe(DEFAULT_MAX_SILENCE_MS);
    // A claim of 0 still follows a positive status value later.
    expect(silenceLimitMs(undefined, { health: { stuckFailAfterMs: 0 } }, status(9000), DEFAULT_MAX_SILENCE_MS)).toBe(9000);
    // No readable status: the previous limit.
    expect(silenceLimitMs(undefined, claim, undefined, 60_000)).toBe(60_000);
    expect(silenceLimitMs(undefined, claim, {}, 60_000)).toBe(60_000);
    expect(silenceLimitMs(undefined, claim, status('x'), 60_000)).toBe(60_000);
    expect(silenceLimitMs(undefined, claim, status(-1), 60_000)).toBe(60_000);
  });

  it('--help says the silence limit follows the daemon\'s status without --max-silence-ms', async () => {
    const { stdout } = await execFileP(process.execPath, [workMjs, '--help']);
    const text = stdout.replace(/\s+/g, ' ');
    expect(text).toContain('Without it the limit follows the daemon\'s health.stuckFailAfterMs');
    expect(text).toContain('budgets.stuckFailAfterMs from status at every poll');
  });

  it('--gap-after-ms: 60000 by default, 0 is off, else the given threshold', () => {
    expect(DEFAULT_GAP_AFTER_MS).toBe(60_000);
    expect(parseWorkArgs([]).gapAfterMs).toBe(60_000);
    expect(parseWorkArgs(['--gap-after-ms', '0']).gapAfterMs).toBe(0);
    expect(parseWorkArgs(['--gap-after-ms', '5000']).gapAfterMs).toBe(5000);
    expect(noteEveryMs(60_000)).toBe(1000);
    expect(noteEveryMs(2000)).toBe(500);
  });

  describe('the silence clock leaves a sleep of this machine out of the silence', () => {
    const limit = 10_000;
    const gapAfterMs = 3000;
    const verdict = (clock: { lastOutputAt: number }, now: number) => watchVerdict('running', { now, lastOutputAt: clock.lastOutputAt, maxSilenceMs: limit });
    const t = 1_000_000;

    it('awake: notes one second apart past the limit make the silence the wall time and end the agent', () => {
      const clock = silenceClock({ now: t - 500, gapAfterMs });
      clock.output(t);
      let now = t;
      for (let i = 0; i < limit / 1000 + 1; i++) {
        now += 1000;
        expect(clock.note(now)).toBe(0);
        expect(clock.silence(now)).toBe(now - t);
      }
      expect(verdict(clock, now)).toMatchObject({ hung: true });
    });

    it('asleep: one step of twice the limit is left out, and a further limit of awake notes ends the agent', () => {
      const clock = silenceClock({ now: t, gapAfterMs });
      clock.output(t);
      let now = t + 1000;
      clock.note(now);
      now += 2 * limit;
      expect(clock.note(now)).toBe(2 * limit);
      expect(clock.silence(now)).toBeLessThan(limit);
      expect(clock.silence(now)).toBe(1000);
      expect(verdict(clock, now)).toBeUndefined();
      const asleepUntil = now;
      while (now < asleepUntil + limit) {
        now += 1000;
        expect(clock.note(now)).toBe(0);
      }
      expect(clock.silence(now)).toBe(limit + 1000);
      expect(verdict(clock, now)).toMatchObject({ hung: true });
    });

    it('a step exactly at the threshold is not a gap; a note earlier than the one before it is not a gap', () => {
      const clock = silenceClock({ now: t, gapAfterMs });
      expect(clock.note(t + gapAfterMs)).toBe(0);
      expect(clock.silence(t + gapAfterMs)).toBe(gapAfterMs);
      expect(clock.note(t + gapAfterMs + 1)).toBe(0);
      expect(clock.note(t)).toBe(0); // the clock stepped back
      expect(clock.silence(t)).toBe(0);
      expect(clock.lastOutputAt).toBe(t);
    });

    it('the silence is never below 0 nor above the wall time; output right after a wake is capped at the present', () => {
      const clock = silenceClock({ now: t, gapAfterMs });
      // Output arrives after the wake, before any note: the gap's shift is capped at the note, not pushed into the future.
      clock.output(t + 50_000);
      expect(clock.note(t + 50_001)).toBe(1);
      expect(clock.lastOutputAt).toBe(t + 50_001);
      expect(clock.silence(t + 50_001)).toBe(0);
      // Random walks: 0 <= silence <= wall time since the last output.
      let seed = 7;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
      for (let run = 0; run < 50; run++) {
        const c2 = silenceClock({ now: 0, gapAfterMs });
        let now = 0;
        let lastOut = 0;
        for (let i = 0; i < 200; i++) {
          const r = rnd();
          now += r < 0.05 ? -Math.floor(rnd() * 5000) : r < 0.15 ? Math.floor(rnd() * 4 * limit) : Math.floor(rnd() * 1500);
          if (rnd() < 0.1) {
            c2.output(now);
            lastOut = now;
          }
          c2.note(now);
          expect(c2.silence(now)).toBeGreaterThanOrEqual(0);
          expect(c2.silence(now)).toBeLessThanOrEqual(Math.max(0, now - lastOut));
        }
      }
    });

    it('with a threshold of 0 a step of twice the limit ends the agent as today', () => {
      const clock = silenceClock({ now: t, gapAfterMs: 0 });
      clock.output(t);
      expect(clock.note(t + 2 * limit)).toBe(0);
      expect(clock.silence(t + 2 * limit)).toBe(2 * limit);
      expect(verdict(clock, t + 2 * limit)).toMatchObject({ hung: true });
    });

    it('a look that finds the task waiting resets the clock', () => {
      const clock = silenceClock({ now: t, gapAfterMs });
      clock.waiting(t + 5000);
      expect(clock.silence(t + 5000)).toBe(0);
    });
  });

  it('--help names --gap-after-ms and its default', async () => {
    const { stdout } = await execFileP(process.execPath, [workMjs, '--help']);
    expect(stdout).toContain('--gap-after-ms');
    expect(stdout).toMatch(/--gap-after-ms \(default 60000; 0 is off\)/);
  });

  it('the watcher reads the launch from status and ends the agent only when the launch ended, it outlived its report, or it was silent while running', () => {
    const c = { launchId: 'L1', taskId: 'T1' };
    const by = (k: string) => ({ running: [], waiting: [], submitted: [], done: [], [k]: ['T1'] });
    const holds = [{ id: 'w-1', launchId: 'L1' }];
    expect(launchState({ byStatus: by('running'), workers: holds }, 'w-1', c)).toBe('running');
    expect(launchState({ byStatus: by('waiting'), workers: holds }, 'w-1', c)).toBe('waiting');
    expect(launchState({ byStatus: by('submitted'), workers: [] }, 'w-1', c)).toBe('reported');
    // Relaunched after a lease expiry: the task runs again, on a launch this worker does not hold.
    expect(launchState({ byStatus: by('running'), workers: [{ id: 'w-2', launchId: 'L2' }] }, 'w-1', c)).toBe('ended');
    expect(launchState({ byStatus: by('failed'), workers: [] }, 'w-1', c)).toBe('ended');
    const at = { now: 10_000, lastOutputAt: 0, maxSilenceMs: 5000 };
    expect(watchVerdict('ended', at)).toMatchObject({ hung: true });
    expect(watchVerdict('running', at)?.why).toMatch(/no output for 10s/);
    expect(watchVerdict('running', { ...at, maxSilenceMs: 0 })).toBeUndefined();
    expect(watchVerdict('waiting', at)).toBeUndefined();
    expect(watchVerdict('reported', { ...at, reportedAt: 9000 })).toBeUndefined();
    expect(watchVerdict('reported', { ...at, reportedAt: 9000, reportGraceMs: 500 })).toMatchObject({ hung: false });
  });

  it('the opencode preamble names the orchestrator_<tool> names and keeps the 401 and fallback-file rules', () => {
    const p = workerPreamble({ launchId: 'L1', taskId: 'T1', worktree: '/wt' }, 'oc-1', 'opencode') as string;
    expect(p).toContain('OpenCode worker');
    for (const t of ['heartbeat', 'report', 'block', 'inbox', 'log']) expect(p).toContain(`orchestrator_${t}`);
    expect(p).toContain('401');
    expect(p).toContain('Never write a fallback report file');
    expect(workerPreamble({ launchId: 'L1', taskId: 'T1', worktree: '/wt' }, 'cx-1')).toContain('Codex worker');
  });

  it('packageModules resolves the kind module', () => {
    const oc = packageModules('opencode') as { runner?: string; codex?: string; reexec?: string[] };
    if (oc.reexec) return; // not under tsx and no dist: the loop re-runs itself
    expect(oc.runner).toMatch(/runner[/\\]opencode\.(ts|js)$/);
    expect(oc.codex).toBeUndefined();
    expect((packageModules() as { codex: string }).codex).toMatch(/runner[/\\]codex\.(ts|js)$/);
  });

  // See hosts/codex/README.md "Workers in a Codex session": the first --json event names the thread.
  it('the codex adapter names the session thread id once it is in the output, and says whether it is kept', () => {
    const id = '01a1f189-1873-7350-8677-4072d2c7582e';
    const out = `Reading prompt from stdin...\n{"type":"thread.started","thread_id":"${id}"}\n{"type":"turn.started"}\n`;
    expect(codexThreadId(out)).toBe(id);
    expect(codexThreadId('{"type":"turn.started"}\n')).toBeUndefined();
    const codex = makeAdapter('codex', {}) as { session?: (text: string, block: unknown) => string | undefined };
    expect(codex.session!('', { settings: { ephemeral: true } })).toBeUndefined();
    expect(codex.session!(out, { settings: { ephemeral: true } })).toBe(`codex session ${id} (ephemeral: not kept)`);
    expect(codex.session!(out, { settings: { ephemeral: false } })).toBe(`codex session ${id} (kept: codex exec resume ${id})`);
    expect((makeAdapter('opencode', {}) as { session?: unknown }).session).toBeUndefined();
  });
});

describe('work.mjs lease renewal (ORC-85)', () => {
  it('takes the interval from the claim, and the preamble names it', () => {
    expect(renewEveryMs({ lease: { ttlMs: 600_000, renewEveryMs: 200_000 } })).toBe(200_000);
    expect(renewEveryMs({ leaseTtlMs: 9000 })).toBe(3000);
    expect(renewEveryMs({})).toBeUndefined();
    const p = workerPreamble({ launchId: 'L1', taskId: 'T1', worktree: '/wt', leaseTtlMs: 600_000, lease: { ttlMs: 600_000, renewEveryMs: 200_000 } }, 'cx-1') as string;
    expect(p).toContain('a lease of 600000ms');
    expect(p).toContain('at least every 200000ms');
    expect(p).toMatch(/longer than that in the background and call heartbeat while it runs/);
    expect(workerPreamble({ launchId: 'L1', taskId: 'T1', worktree: '/wt' }, 'cx-1')).not.toContain('Lease:');
  });

  it('renews on the interval with the launch token, and stops for good on 401, 404 or 409, or when stopped', async () => {
    for (const status of [401, 404, 409]) {
      const calls: Array<{ route: string; headers: Record<string, string> }> = [];
      const http = async (_m: string, route: string, _b: unknown, headers: Record<string, string>) => {
        calls.push({ route, headers });
        return { status: calls.length < 2 ? 200 : status, body: {} };
      };
      const r = startRenewal(http, { launchId: 'L1', taskId: 'T1', token: 'tok', lease: { renewEveryMs: 20 } });
      expect(r.every).toBe(20);
      await new Promise((res) => setTimeout(res, 200));
      r.stop();
      expect(calls.length).toBe(2);
      expect(calls[0]).toEqual({ route: '/v1/launches/L1/renew', headers: { authorization: 'Bearer tok' } });
    }
    let n = 0;
    const r = startRenewal(async () => {
      n++;
      return { status: 200, body: {} };
    },{ launchId: 'L1', token: 't', leaseTtlMs: 60 });
    await new Promise((res) => setTimeout(res, 120));
    r.stop();
    const at = n;
    expect(at).toBeGreaterThan(0);
    await new Promise((res) => setTimeout(res, 100));
    expect(n).toBe(at);
    expect(startRenewal(async () => ({ status: 200, body: {} }), { launchId: 'L1' }).every).toBeUndefined();
  });
  it('the Claude Code workflow passes the claimed lease to the worker prompt, which names the interval', () => {
    const src = readFileSync(path.resolve(here, '../../hosts/claude-code/workflows/work.js'), 'utf8');
    expect(src).toContain('leaseTtlMs: lease.ttlMs, renewEveryMs: lease.renewEveryMs');
    expect(src).toContain('leaseTtlMs: { type: \'number\' }');
    expect(src).toContain('    leaseRule(c),');
    const body = /function leaseRule\(c\) \{[\s\S]*?\n\}\n/.exec(src)![0];
    const leaseRule = new Function(`${body}; return leaseRule`)() as (c: Record<string, unknown>) => string;
    const rule = leaseRule({ leaseTtlMs: 600_000, renewEveryMs: 200_000 });
    expect(rule).toContain('Your lease lasts 600000ms and only your own calls renew it');
    expect(rule).toContain('at least every 200000ms');
    expect(rule).toMatch(/run any command expected to take longer than 200000ms .* in the background and call launch_heartbeat while it runs/);
    expect(leaseRule({ leaseTtlMs: 9000 })).toContain('at least every 3000ms');
    expect(leaseRule({})).not.toMatch(/\d+ms/);
  });

  // ORC-90: run the workflow script itself with stub agents, so the path from the claimer's output to the worker prompt is exercised, not string-matched.
  it('the Claude Code workflow asks the claimer for lease.ttlMs and lease.renewEveryMs and gives the claimed numbers to the worker', async () => {
    const src = readFileSync(path.resolve(here, '../../hosts/claude-code/workflows/work.js'), 'utf8').replace(/^export const meta/m, 'const meta');
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...a: string[]) => (...v: unknown[]) => Promise<unknown>;
    const run = new AsyncFunction('args', 'agent', 'parallel', 'log', src);
    const prompts: Array<{ label: string; prompt: string; schema?: { properties?: Record<string, unknown> } }> = [];
    let claims = 0;
    const agent = async (prompt: string, opts: { label: string; schema?: { properties?: Record<string, unknown> } }) => {
      prompts.push({ label: opts.label, prompt, schema: opts.schema });
      if (opts.label.startsWith('begin')) return { status: 200, action: 'spawn' };
      if (opts.label.startsWith('claim')) {
        return claims++ === 0
          ? { claimed: true, launchId: 'L1', taskId: 'T1', token: 'tok', worktree: '/wt', briefPath: '/wt/b.md', leaseTtlMs: 90_000, renewEveryMs: 30_000 }
          : { claimed: false, verdict: 'finished' };
      }
      return { taskId: 'T1', outcome: 'submitted', summary: 's' };
    };
    const parallel = async (fns: Array<() => Promise<unknown>>) => Promise.all(fns.map((f) => f()));
    await run({ workers: 1 }, agent, parallel, () => {});
    const claim = prompts.find((p) => p.label.startsWith('claim'))!;
    expect(claim.prompt).toContain('leaseTtlMs: lease.ttlMs, renewEveryMs: lease.renewEveryMs');
    expect(claim.schema?.properties).toMatchObject({ leaseTtlMs: { type: 'number' }, renewEveryMs: { type: 'number' } });
    const work = prompts.find((p) => p.label.startsWith('work'))!;
    expect(work.prompt).toContain('Your lease lasts 90000ms');
    expect(work.prompt).toContain('at least every 30000ms');
  });

  // ORC-132, GH-182, GH-196: the claimer copies the claude-code entry of workByKind from the wait digest, counts and verdict together.
  it('the Claude Code workflow claimer takes the claude-code work entry from the wait digest', async () => {
    const claim = (await runWorkflow({ claims: [{ claimed: false, verdict: 'finished' }] })).prompts.find((p) => p.label.startsWith('claim'))!;
    expect(claim.prompt).toContain('take workByKind["claude-code"] (its verdict, claimable, preparing and working)');
    expect(claim.prompt).not.toContain('preparingByKind');
    expect(claim.prompt).not.toContain('claimableByKind');
  });
});

// GH-182: the claimer passes the brief's path, the script decides when a loop stops, the claimer reads the wait digest
// and never status, and a claimer that returns nothing is retried once. See specs/host-integration "Work workflow: claimer agent".
type Prompt = { label: string; prompt: string; schema?: { properties?: Record<string, unknown>; required?: string[] }; model?: string };
type Claim = Record<string, unknown> | null;
const workJs = () => readFileSync(path.resolve(here, '../../hosts/claude-code/workflows/work.js'), 'utf8');
async function runWorkflow(o: { begin?: unknown; workers?: number; claims?: Claim[]; claimer?: (workerId: string, n: number) => Promise<Claim>; worker?: (taskId: string) => Promise<unknown> }) {
  const src = workJs().replace(/^export const meta/m, 'const meta');
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...a: string[]) => (...v: unknown[]) => Promise<unknown>;
  const run = new AsyncFunction('args', 'agent', 'parallel', 'log', src);
  const prompts: Prompt[] = [];
  const logs: string[] = [];
  const perWorker: Record<string, number> = {};
  const agent = async (prompt: string, opts: { label: string; schema?: Prompt['schema']; model?: string }) => {
    prompts.push({ label: opts.label, prompt, schema: opts.schema, model: opts.model });
    if (opts.label.startsWith('begin')) return 'begin' in o ? o.begin : { status: 200, action: 'spawn' };
    if (opts.label.startsWith('release')) return '200';
    if (opts.label.startsWith('claim')) {
      const id = opts.label.slice('claim '.length);
      const n = (perWorker[id] = (perWorker[id] ?? 0) + 1);
      if (o.claimer) return o.claimer(id, n);
      return n <= (o.claims?.length ?? 0) ? o.claims![n - 1] : { claimed: false, verdict: 'finished' };
    }
    const taskId = opts.label.split(' ')[2]!;
    return o.worker ? o.worker(taskId) : { taskId, outcome: 'submitted', summary: 's' };
  };
  const parallel = async (fns: Array<() => Promise<unknown>>) => Promise.all(fns.map((f) => f()));
  const result = (await run({ workers: o.workers ?? 1 }, agent, parallel, (m: string) => logs.push(m))) as Record<string, unknown>;
  return { prompts, logs, result, perWorker };
}

describe('work.js claimer by path (GH-182) and stop on the daemon verdict (GH-196)', () => {
  const launch = { claimed: true, launchId: 'L1', taskId: 'T1', token: 'tok', worktree: '/wt', briefPath: '/wt/.orchestrator/brief.md', leaseTtlMs: 600_000, renewEveryMs: 200_000 };

  it('1: the worker prompt names briefPath and says to read the whole file first; the claimer claims with brief: false and never reads the brief', async () => {
    const { prompts } = await runWorkflow({ claims: [launch] });
    const work = prompts.find((p) => p.label === 'work work-1 T1')!;
    expect(work.prompt).toContain('/wt/.orchestrator/brief.md');
    expect(work.prompt).toContain('The brief is the file /wt/.orchestrator/brief.md. Read the whole file before doing anything else');
    const claim = prompts.find((p) => p.label === 'claim work-1')!;
    expect(Object.keys(claim.schema!.properties!)).not.toContain('briefMarkdown');
    expect(workJs()).not.toContain('briefMarkdown');
    expect(claim.prompt).toContain('access "local", and runner "claude-code", plus brief: false');
    expect(claim.prompt).toContain('Do not open or read the brief file.');
    expect(claim.prompt).not.toMatch(/read the (markdown )?brief at/i);
    expect(claim.prompt).not.toMatch(/full brief/i);
  });

  it('GH-188: a claim answer without briefPath gives a worker prompt naming <worktree>/.orchestrator/brief.md', async () => {
    const { briefPath: _omit, ...bare } = launch;
    const { prompts } = await runWorkflow({ claims: [{ ...bare, worktree: '/runs/r1/worktrees/L9' }] });
    const work = prompts.find((p) => p.label === 'work work-1 T1')!;
    expect(work.prompt).toContain('The brief is the file /runs/r1/worktrees/L9/.orchestrator/brief.md. Read the whole file before doing anything else');
    expect(work.prompt).not.toContain('undefined');
    const slash = await runWorkflow({ claims: [{ ...bare, worktree: '/wt/' }] });
    expect(slash.prompts.find((p) => p.label === 'work work-1 T1')!.prompt).toContain('The brief is the file /wt/.orchestrator/brief.md.');
  });

  it('2: the claimer waits on the digest, never calls status, takes workByKind["claude-code"], and returns at once only on finished, stalled or human', async () => {
    const { prompts } = await runWorkflow({ claims: [{ claimed: false, verdict: 'finished' }] });
    const claim = prompts.find((p) => p.label === 'claim work-1')!;
    expect(claim.prompt).not.toMatch(/\bstatus\b/);
    expect(claim.prompt).not.toMatch(/\bstop\b/i);
    expect(claim.prompt).toContain('call wait with until "any" and timeoutMs 90000');
    expect(claim.prompt).toContain('From the digest in its answer take workByKind["claude-code"] (its verdict, claimable, preparing and working), openQuestions and awaitingReview.');
    expect(claim.prompt).toContain('If verdict is finished, stalled or human, return { claimed: false, verdict, claimable, preparing, working, openQuestions, awaitingReview } at once.');
    expect(claim.prompt).toContain('if you have done fewer than 3 polls (a poll is one claim followed by one wait), go back to step 1; after poll 3 return those fields with claimed false');
    expect(claim.prompt).toContain('If the digest has no workByKind, return { claimed: false } with no other field.');
    expect(claim.schema!.required).toEqual(['claimed']);
    const keys = Object.keys(claim.schema!.properties!);
    for (const k of ['verdict', 'working', 'claimable', 'preparing', 'openQuestions', 'awaitingReview']) expect(keys, k).toContain(k);
    for (const k of ['finished', 'stalled', 'verifying', 'stop']) expect(keys, k).not.toContain(k);
  });

  it('the script holds no stopRule and no held map', () => {
    expect(workJs()).not.toMatch(/stopRule|held\[|const held/);
  });

  const digest = (verdict: string) => ({ claimed: false, verdict, claimable: 0, preparing: verdict === 'standby' ? 1 : 0, working: 0, openQuestions: ['T9'], awaitingReview: [] });

  it('3: standby then human runs two claimers and ends; idle, paused, claim or an unknown word runs another; finished or stalled ends after one', async () => {
    const human = await runWorkflow({ claims: [digest('standby'), digest('human'), launch] });
    expect(human.perWorker['work-1']).toBe(2);
    expect(human.prompts.some((p) => p.label.startsWith('work '))).toBe(false);
    for (const v of ['idle', 'paused', 'claim', 'sideways']) {
      const r = await runWorkflow({ claims: [digest(v), digest('human')] });
      expect(r.perWorker['work-1'], v).toBe(2);
    }
    for (const v of ['finished', 'stalled']) {
      const r = await runWorkflow({ claims: [digest(v), launch] });
      expect(r.perWorker['work-1'], v).toBe(1);
      expect(r.prompts.some((p) => p.label.startsWith('work ')), v).toBe(false);
    }
  });

  it('4: loop 2 claims again on standby while loop 1\'s worker is pending, and ends on human although that worker is still pending', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let workerPendingAtHuman = false;
    let workerDone = false;
    const seenAtRelease: number[] = [];
    let counts: Record<string, number> = {};
    const { perWorker, logs } = await runWorkflow({
      workers: 2,
      claimer: async (id, n) => {
        if (id === 'work-1') return n === 1 ? launch : digest('finished');
        counts[id] = n;
        await new Promise((r) => setTimeout(r, 10));
        if (n === 1) return digest('standby');
        workerPendingAtHuman = !workerDone;
        // Release loop 1's worker well after loop 2 has had time to claim again, were it going to.
        setTimeout(() => {
          seenAtRelease.push(counts['work-2'] ?? 0);
          release();
        }, 60);
        return digest('human');
      },
      worker: async (taskId) => {
        await held;
        workerDone = true;
        return { taskId, outcome: 'submitted', summary: 's' };
      },
    });
    expect(workerPendingAtHuman).toBe(true);
    expect(seenAtRelease).toEqual([2]);
    expect(perWorker['work-2']).toBe(2);
    expect(perWorker['work-1']).toBe(2);
    expect(logs).toContain('work-1: T1 submitted');
  });

  it('a claimer answer without a verdict ends its loop with a log line, an empty error too', async () => {
    for (const answer of [{ claimed: false }, { claimed: false, error: '' }]) {
      const { logs, perWorker, result } = await runWorkflow({ claims: [answer, launch] });
      expect(logs, JSON.stringify(answer)).toEqual(['work-1: the wait digest holds no work verdict (an older daemon), loop ends']);
      expect(perWorker['work-1']).toBe(1);
      expect(result['digest']).toEqual({});
    }
  });

  it.each([
    ['hold', { status: 200, action: 'hold' }, false, false],
    ['a lost reply', null, false, true],
    ['a 401', { status: 401 }, false, true],
    ['a 503', { status: 503 }, false, true],
    ['a 200 with no action', { status: 200 }, false, true],
    ['a legacy 404', { status: 404 }, true, false],
    ['reconcile: a start already authorized, left to its owner', { status: 200, action: 'reconcile' }, false, false],
    ['observe: a worker already bound, left to its owner', { status: 200, action: 'observe' }, false, false],
  ])('first start: %s', async (_name, begin, works, releases) => {
    const r = await runWorkflow({ claims: [launch], begin });
    expect(r.prompts.some((p) => p.label === 'work work-1 T1')).toBe(works);
    expect(r.prompts.some((p) => p.label === 'release work-1 T1')).toBe(releases);
    expect(r.prompts.find((p) => p.label === 'begin work-1 T1')!.prompt).toContain('"begin"');
  });

  it('5: a claimer that returns nothing is retried once, and two in a row end the loop', async () => {
    const once = await runWorkflow({ claims: [null, launch] });
    expect(once.logs).toContain('work-1: claimer returned nothing, retrying');
    expect(once.prompts.some((p) => p.label === 'work work-1 T1')).toBe(true);
    expect(once.logs).toContain('work-1: T1 submitted');
    const twice = await runWorkflow({ claims: [null, null, launch] });
    expect(twice.logs).toEqual(['work-1: claimer returned nothing, retrying', 'work-1: claimer returned nothing twice, loop ends']);
    expect(twice.perWorker['work-1']).toBe(2);
    expect(twice.prompts.some((p) => p.label.startsWith('work '))).toBe(false);
  });

  it('a claimer error ends the loop with a log line', async () => {
    const { logs, perWorker } = await runWorkflow({ claims: [{ claimed: false, error: 'tool missing' }] });
    expect(logs).toEqual(['work-1: claimer error, loop ends: tool missing']);
    expect(perWorker['work-1']).toBe(1);
  });

  it('6: the last digest is the workflow result, finished and stalled derived from the verdict', async () => {
    const { result } = await runWorkflow({ claims: [{ claimed: false, verdict: 'stalled', claimable: 0, preparing: 0, working: 0, openQuestions: [], awaitingReview: [] }] });
    expect(result['digest']).toEqual({ verdict: 'stalled', finished: false, stalled: true, claimable: 0, preparing: 0, working: 0, openQuestions: [], awaitingReview: [] });
    const bare = await runWorkflow({ claims: [{ claimed: false, verdict: 'human', openQuestions: ['T1'] }] });
    expect(bare.result['digest']).toEqual({ verdict: 'human', finished: false, stalled: false, claimable: 0, preparing: 0, working: 0, openQuestions: ['T1'], awaitingReview: [] });
  });
});

// ORC-140: Claude Code refuses a Workflow scriptPath outside the working directory and added
// directories, so the skills pass work.js inline. See specs/host-integration "Work skill and workflow".
describe('Claude Code skills start the work workflow inline (ORC-140)', () => {
  const root = path.resolve(here, '../..');
  const flat = (f: string) => readFileSync(path.join(root, f), 'utf8').replace(/\s+/g, ' ');
  for (const skill of ['run', 'work']) {
    it(`the ${skill} skill passes work.js as the script input and keeps scriptPath for an added plugin directory`, () => {
      const text = flat(`hosts/claude-code/skills/${skill}/SKILL.md`);
      for (const word of [
        'Read `workflows/work.js` from the plugin directory',
        "pass its whole text inline as the Workflow tool's `script` input",
        'Workflow({ script: "<the whole text of <plugin dir>/workflows/work.js>", args: { workers: 2, runTag: "work-1"',
        'only when the plugin directory has been added with `/add-dir`',
        'After one inline run the Workflow tool returns a saved script path',
        'a re-run with the same run tag may pass that path as `scriptPath`',
      ]) expect(text, `${skill}: ${word}`).toContain(word);
      expect(text).not.toContain('Workflow({ scriptPath:');
    });
  }
  it('the file the skills name, workflows/work.js, is in the plugin directory the package ships', () => {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { files: string[] };
    const marketplace = JSON.parse(readFileSync(path.join(root, '.claude-plugin/marketplace.json'), 'utf8')) as { plugins: Array<{ source: string }> };
    const pluginDir = path.posix.normalize(marketplace.plugins[0]!.source);
    expect(pluginDir).toBe('hosts/claude-code');
    expect(pkg.files.some((f) => pluginDir === f || pluginDir.startsWith(`${f.replace(/\/$/, '')}/`))).toBe(true);
    expect(existsSync(path.join(root, pluginDir, 'workflows/work.js'))).toBe(true);
  });
});

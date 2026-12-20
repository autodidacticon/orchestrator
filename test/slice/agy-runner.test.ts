/**
 * End-to-end offline slice tests for the Google Antigravity (`agy`) runner across the daemon,
 * `orchestrator-work --runner agy`, and `orchestrator-worker` (`ORCH_ACCESS=remote`).
 * Uses a strict fake `agy` CLI that enforces real `agy` 1.5.13 argv and stdin contracts.
 * See specs/worker-runners, specs/agent-protocol, and specs/health-monitoring.
 */
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildMultiRunner } from '../../src/runner/adapter.js';
import type { MultiRunner } from '../../src/runner/multi.js';
import type { ShimSpec } from '../../src/runner/shim-command.js';
import { pidAlive } from '../../src/runner/subprocess.js';
import { clearWithheldStoreUrls, resetEnvPolicy, withholdStoreUrl } from '../../src/runs/childEnv.js';
import { gitIn, makeRepo, makeSlice, type SliceHarness, tsxLoader } from './harness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const workMjs = path.join(root, 'hosts/codex/bin/work.mjs');
const workerLoopTs = path.join(root, 'src/worker/loop.ts');

const STRICT_FAKE_AGY = `import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const mode = process.env.FAKE_AGY_MODE ?? 'submit';

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-p' || a.startsWith('-p=')) {
    process.stderr.write('flags provided but not defined: -p prompt requires argument; stdin stream-json required\\n');
    process.exit(2);
  }
}

function argOf(flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

if (mode === 'unknownFlag') {
  process.stderr.write('flags provided but not defined: -no-such-flag\\n');
  process.exit(2);
}

for (const req of ['--model', '--input-format', '--output-format', '--print-timeout', '--add-dir', '--settings']) {
  if (argOf(req) === undefined) {
    process.stderr.write('missing required flag ' + req + '\\n');
    process.exit(2);
  }
}
if (!argv.includes('--disable-slash-commands')) {
  process.stderr.write('missing --disable-slash-commands worker isolation flag\\n');
  process.exit(2);
}
if (argOf('--input-format') !== 'stream-json' || argOf('--output-format') !== 'stream-json') {
  process.stderr.write('input-format and output-format must be stream-json\\n');
  process.exit(2);
}

const stdinText = readFileSync(0, 'utf8');
if (!stdinText || !stdinText.endsWith('\\n') || stdinText.trim().split('\\n').length !== 1) {
  process.stderr.write('stdin must be a single newline-terminated stream-json line\\n');
  process.exit(1);
}
let briefMsg;
try {
  briefMsg = JSON.parse(stdinText.trim());
} catch {
  process.stderr.write('AGY_ERROR: {"short_error":"invalid stream-json input","reason":"bad_input"}\\n');
  process.exit(1);
}
if (briefMsg?.event !== 'user' || briefMsg?.message?.role !== 'user' || typeof briefMsg?.message?.content !== 'string') {
  process.stderr.write('stdin JSON envelope is not a user message\\n');
  process.exit(1);
}

const cwd = process.cwd();
const addDir = argOf('--add-dir');
if (!(addDir > cwd)) {
  process.stderr.write('addDir ' + addDir + ' does not sort after cwd ' + cwd + '\\n');
  process.exit(1);
}
if (existsSync(path.join(cwd, '.orchestrator', 'mcp.json'))) {
  process.stderr.write('worktree must not hold .orchestrator/mcp.json for agy\\n');
  process.exit(1);
}

const mcpFile = path.join(addDir, '.agents', 'mcp_config.json');
const mcpRaw = readFileSync(mcpFile, 'utf8');
if (mcpRaw.includes('ORCH_TOKEN') || mcpRaw.includes('tok-')) {
  process.stderr.write('mcp_config.json leaked token material\\n');
  process.exit(1);
}
const mcpCfg = JSON.parse(mcpRaw);
const srv = mcpCfg.mcpServers.orchestrator;
const settingsObj = JSON.parse(argOf('--settings'));
if (!settingsObj?.permissions?.allow?.includes('mcp(orchestrator/*)')) {
  process.stderr.write('missing mcp(orchestrator/*) allow rule\\n');
  process.exit(1);
}
if (!settingsObj?.permissions?.deny?.includes('mcp(orchestrator_operator/*)')) {
  process.stderr.write('missing mcp(orchestrator_operator/*) deny rule\\n');
  process.exit(1);
}

if (process.env.FAKE_AGY_ENV_DUMP) {
  const dumpFile = process.env.FAKE_AGY_ENV_DUMP + '.' + (process.env.ORCH_TASK_ID || 'run');
  writeFileSync(dumpFile, Object.entries(process.env).map(([k, v]) => k + '=' + v).join('\\n') + '\\n');
}

if (mode === 'authFailed') {
  process.stderr.write('Please authenticate at: https://accounts.google.com/o/oauth2/v2/auth?client_id=test\\n');
  process.stdout.write(JSON.stringify({ status: 'ERROR', error: 'authentication timed out after 60s', usage: { input_tokens: 0, output_tokens: 0 } }) + '\\n');
  process.exit(1);
}
if (mode === 'unknownModel') {
  process.stderr.write('AGY_ERROR: {"short_error":"invalid model selection: bogus-model","reason":"invalid_argument"}\\n');
  process.exit(1);
}
if (mode === 'printTimeout') {
  process.stderr.write('AGY_ERROR: {"short_error":"print timeout exceeded","reason":"print_timeout"}\\n');
  process.stdout.write(JSON.stringify({ status: 'ERROR', finished_reason: 'print_timeout', usage: { input_tokens: 10, output_tokens: 2 } }) + '\\n');
  process.exit(3);
}
if (mode === 'unlistedDeny') {
  process.stderr.write('jetski: no output produced\\n');
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      status: 'SUCCESS',
      num_turns: 1,
      duration_seconds: 1.2,
      usage: { input_tokens: 120, cache_read_tokens: 80, output_tokens: 30, thinking_tokens: 10 },
      denied_actions: [{ tool: 'run_command', command: 'curl https://example.com' }],
    },
  }) + '\\n');
  process.exit(0);
}
if (mode === 'hangWithGrandchild') {
  const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
  if (process.env.FAKE_AGY_PID_FILE) {
    writeFileSync(process.env.FAKE_AGY_PID_FILE, JSON.stringify({ self: process.pid, grandchild: grand.pid }));
  }
  await new Promise((r) => setTimeout(r, 60000));
  process.exit(0);
}

async function runWithShim() {
  return await new Promise((resolve) => {
    let child;
    try {
      child = spawn(srv.command, srv.args, { env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      resolve({ connected: false });
      return;
    }
    const pending = new Map();
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    child.on('error', () => finish({ connected: false }));
    child.on('close', () => {
      for (const fn of pending.values()) fn(undefined);
      pending.clear();
      finish({ connected: false });
    });
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      try {
        const msg = JSON.parse(line);
        const fn = pending.get(msg.id);
        if (fn) {
          pending.delete(msg.id);
          fn(msg);
        }
      } catch {
        return;
      }
    });
    const rpc = (id, method, params) =>
      new Promise((res) => {
        pending.set(id, res);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
      });

    void (async () => {
      const init = await rpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'agy-fake', version: '1.5.13' },
      });
      if (!init || !init.result) {
        child.kill();
        finish({ connected: false });
        return;
      }
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');

      if (mode === 'explicitDenyBlock') {
        const blk = await rpc(2, 'tools/call', {
          name: 'block',
          arguments: { seq: 1, kind: 'needsAccess', message: 'command(rm -rf /) denied by settings rule' },
        });
        const body = JSON.parse(blk?.result?.content?.[0]?.text ?? '{}');
        if (body.timeout) {
          child.stdin.end();
          child.kill();
          finish({ connected: true, timedOut: true });
          return;
        }
        writeFileSync(path.join(cwd, 'answered.txt'), String(body.answer ?? '') + '\\n');
        const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
        execFileSync('git', ['add', 'answered.txt'], { cwd, env: gitEnv });
        execFileSync('git', ['commit', '-q', '-m', 'after block answer'], { cwd, env: gitEnv });
        await rpc(3, 'tools/call', {
          name: 'report',
          arguments: { seq: 2, kind: 'submit', summary: 'unblocked', acceptance: [{ criterion: 'a', evidence: 'answered' }] },
        });
      } else if (mode === 'submit') {
        const taskId = process.env.ORCH_TASK_ID || 'task';
        writeFileSync(path.join(cwd, taskId + '.txt'), briefMsg.message.content.slice(0, 64) + '\\n');
        const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
        execFileSync('git', ['add', taskId + '.txt'], { cwd, env: gitEnv });
        execFileSync('git', ['commit', '-q', '-m', 'agy work ' + taskId], { cwd, env: gitEnv });
        await rpc(2, 'tools/call', {
          name: 'report',
          arguments: { seq: 1, kind: 'submit', summary: 'done', acceptance: [{ criterion: 'a', evidence: 'ok' }] },
        });
      }

      await new Promise((r) => setTimeout(r, 180));
      child.stdin.end();
      child.kill();
      finish({ connected: true });
    })();
  });
}

await runWithShim();
process.stdout.write(JSON.stringify({ event: 'init', model: argOf('--model') }) + '\\n');
process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE' } }) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    status: 'SUCCESS',
    num_turns: 1,
    duration_seconds: 2.5,
    usage: {
      input_tokens: 1000,
      cache_read_tokens: 500,
      output_tokens: 200,
      thinking_tokens: 80,
      total_tokens: 1200,
    },
  },
}) + '\\n');
`;

let h: SliceHarness | undefined;
let scratch = '';
const children: ChildProcess[] = [];
let savedEnv: Record<string, string | undefined> = {};

const SENTINELS: Record<string, string> = {
  ORCH_UNRELATED_SECRET_SENTINEL: 'unrelated-secret-val-881',
  DATABASE_URL: 'postgres://storeuser:storepw-secret-992@db.internal:5432/orch',
  PGPASSWORD: 'pgpassword-secret-334',
  ORCH_OPERATOR_TOKEN: 'operator-token-secret-445',
  ORCH_WORKER_TOKEN: 'worker-token-secret-556',
  ORCH_METRICS_TOKEN: 'metrics-token-secret-667',
  AGY_UNLISTED_WILDCARD_SECRET: 'agy-wildcard-secret-778',
  ANTIGRAVITY_INTERNAL_SECRET: 'antigravity-wildcard-secret-889',
  AWS_SECRET_ACCESS_KEY: 'aws-provider-secret-112',
  OPENROUTER_API_KEY: 'openrouter-provider-secret-223',
  AGY_ACCOUNT: 'allowed-agy-account-work',
  ANTIGRAVITY_PROJECT_ID: 'allowed-agy-proj-42',
};

beforeEach(() => {
  savedEnv = {};
});

afterEach(async () => {
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  }
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv = {};
  resetEnvPolicy();
  clearWithheldStoreUrls();
  await h?.cleanup();
  h = undefined;
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = '';
});

function installSentinels(): void {
  savedEnv = Object.fromEntries(Object.keys(SENTINELS).map((k) => [k, process.env[k]]));
  Object.assign(process.env, SENTINELS);
  withholdStoreUrl(SENTINELS['DATABASE_URL']);
}

function writeFakeAgyBin(
  dir: string,
  mode: string,
  opts: { readyBehavior?: 'normal' | 'drop' | 'delay' | 'duplicate'; envDump?: string; pidFile?: string } = {},
): { binDir: string; scriptPath: string; agyBin: string } {
  const binDir = path.join(dir, 'fake-agy-bin');
  mkdirSync(binDir, { recursive: true });
  const scriptPath = path.join(binDir, 'fake-agy.mjs');
  writeFileSync(scriptPath, STRICT_FAKE_AGY);

  let nodeOptions = '';
  if (opts.readyBehavior && opts.readyBehavior !== 'normal') {
    const hookFile = path.join(binDir, 'ready-hook.mjs');
    const hookSrc =
      opts.readyBehavior === 'drop'
        ? `const orig = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('/ready')) return new Response('{"error":"dropped"}', { status: 503 });
  return orig(url, init);
};
`
        : opts.readyBehavior === 'delay'
          ? `const orig = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('/ready')) await new Promise((r) => setTimeout(r, 40));
  return orig(url, init);
};
`
          : `const orig = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('/ready')) {
    await orig(url, init);
    return orig(url, init);
  }
  return orig(url, init);
};
`;
    writeFileSync(hookFile, hookSrc);
    nodeOptions = `NODE_OPTIONS="--import ${hookFile}" `;
  }

  const envExtras = [
    `FAKE_AGY_MODE=${mode}`,
    opts.envDump ? `FAKE_AGY_ENV_DUMP="${opts.envDump}"` : '',
    opts.pidFile ? `FAKE_AGY_PID_FILE="${opts.pidFile}"` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const agyBin = path.join(binDir, 'agy');
  writeFileSync(
    agyBin,
    `#!/bin/sh\n${nodeOptions}${envExtras} exec "${process.execPath}" "${scriptPath}" "$@"\n`,
    { mode: 0o755 },
  );
  return { binDir, scriptPath, agyBin };
}

async function makeAgySlice(
  mode: string,
  opts: {
    shim?: ShimSpec;
    readyBehavior?: 'normal' | 'drop' | 'delay' | 'duplicate';
    envDump?: string;
    pidFile?: string;
    clock?: () => number;
    maxWaitMs?: number;
    maxAttempts?: number;
    realVerifier?: boolean;
    graph?: string;
    budgets?: { maxRunCostUsd?: number; prices?: Record<string, { inputPerMTok: number; cachedInputPerMTok?: number; outputPerMTok: number }> };
  } = {},
): Promise<SliceHarness> {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), `orch-agy-slice-${mode}-`)));
  const { binDir } = writeFakeAgyBin(scratch, mode, {
    readyBehavior: opts.readyBehavior,
    envDump: opts.envDump,
    pidFile: opts.pidFile,
  });
  const pathEnv = `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`;
  const slice = await makeSlice({
    dir: scratch,
    ...(opts.realVerifier ? { realVerifier: true } : {}),
    ...(opts.clock ? { clock: opts.clock } : {}),
    graph:
      opts.graph ??
      'nodes:\n  - { id: T1, title: "Unicode café $HOME `id`", description: "line 1\\nline 2", acceptanceCriteria: [a], deps: [] }\n',
    config: {
      maxAttempts: opts.maxAttempts ?? 1,
      ...(opts.maxWaitMs !== undefined ? { maxWaitMs: opts.maxWaitMs } : {}),
      ...(opts.budgets ? { budgets: opts.budgets } : {}),
      runner: { kind: 'agy' },
    },
  });
  const multi = buildMultiRunner({
    effective: () => slice.orch.effective(),
    config: slice.config,
    extraEnv: { PATH: pathEnv },
    ...(opts.shim ? { shim: opts.shim } : {}),
  });
  (slice.orch as unknown as { runner: MultiRunner }).runner = multi;
  return slice;
}

describe('strict fake agy CLI contract', () => {
  it("rejects -p alone, -p '', and plain-text stdin just as real agy 1.5.13 does", () => {
    scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-fake-agy-check-')));
    const { agyBin } = writeFakeAgyBin(scratch, 'submit');

    const pAlone = spawnSync(agyBin, ['--model', 'gemini-4-neon', '-p'], { encoding: 'utf8', input: '' });
    expect(pAlone.status).toBe(2);

    const pEmpty = spawnSync(agyBin, ['--model', 'gemini-4-neon', '-p', ''], { encoding: 'utf8', input: '' });
    expect(pEmpty.status).toBe(2);

    const plainStdin = spawnSync(
      agyBin,
      [
        '--model',
        'gemini-4-neon',
        '--disable-slash-commands',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--print-timeout',
        '0',
        '--add-dir',
        '/tmp/zz',
        '--settings',
        '{}',
      ],
      { encoding: 'utf8', input: 'plain text prompt\n' },
    );
    expect(plainStdin.status).toBe(1);
  });
});

describe('agy daemon runner slices', () => {
  it('spawns agy, commits in worktree, announces readiness, records inclusive usage, and cleans up external scratch directories', async () => {
    h = await makeAgySlice('submit');
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done' && h!.store.listLaunches({ taskId: 'T1' })[0]?.status === 'ended');

    const [launch] = h.store.listLaunches({ taskId: 'T1' });
    expect(launch?.runner).toBe('agy');
    expect(launch?.shimAnnounces).toBe(true);
    expect(launch?.shimReadyAt).toBeDefined();
    expect(launch?.tokens).toEqual({
      input: 1500,
      cachedInput: 500,
      output: 200,
    });
    expect(launch?.costUsd).toBeUndefined();
    expect(existsSync(path.join(h.config.dataDir, 'zz-agy', launch!.launchId))).toBe(false);
    expect(existsSync(path.join(h.config.dataDir, 'agy-state', launch!.launchId))).toBe(false);
  }, 60_000);

  it('handles delayed, duplicate, lost, wrong-launch, and missing readiness announcements with exact mcpStartupFailed precedence', async () => {
    for (const behavior of ['delay', 'duplicate', 'drop'] as const) {
      h = await makeAgySlice('submit', { readyBehavior: behavior });
      if (behavior === 'delay') {
        await h.waitFor(() => h!.store.listLaunches({ taskId: 'T1' }).length === 1);
        const [live] = h.store.listLaunches({ taskId: 'T1' });
        const wrong = await fetch(`${h.orch.apiBaseUrl}/v1/launches/${live!.launchId}/ready`, {
          method: 'POST',
          headers: { authorization: 'Bearer wrong-token', 'content-type': 'application/json' },
          body: '{}',
        });
        expect(wrong.status).toBe(401);
      }
      await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done' && h!.store.listLaunches({ taskId: 'T1' })[0]?.status === 'ended');
      const [launch] = h.store.listLaunches({ taskId: 'T1' });
      if (behavior === 'drop') {
        expect(launch?.shimReadyAt).toBeUndefined();
        expect(launch?.shimContactedAt).toBeDefined();
      } else {
        expect(launch?.shimReadyAt).toBeDefined();
      }
      expect(h.store.listEvents({ kind: 'launch.failed', taskId: 'T1' })).toHaveLength(0);
      await h.cleanup();
      h = undefined;
      rmSync(scratch, { recursive: true, force: true });
      scratch = '';
    }

    const precedenceCases = [
      ['silentNoShim', 'mcpStartupFailed'],
      ['authFailed', 'authFailed'],
      ['unknownModel', 'unknownModel'],
      ['unknownFlag', 'unknownFlag'],
      ['printTimeout', 'printTimeout'],
      ['unlistedDeny', 'permissionDenied'],
    ] as const;

    for (const [mode, expected] of precedenceCases) {
      h = await makeAgySlice(mode === 'silentNoShim' ? 'submit' : mode, {
        shim: { command: '/no/such/orchestrator-shim', args: [] },
      });
      await h.waitFor(() => h!.orch.entry('T1').status.kind === 'blocked');
      const [failed] = h.store.listEvents({ kind: 'launch.failed', taskId: 'T1' });
      expect(failed?.payload?.['reason'], mode).toBe(expected);
      await h.cleanup();
      h = undefined;
      rmSync(scratch, { recursive: true, force: true });
      scratch = '';
    }
  }, 90_000);

  it('supports explicit-deny block(needsAccess) both when answered and when advancing fake time past a short configured maxWaitMs cap', async () => {
    let now = 1_000_000;
    h = await makeAgySlice('explicitDenyBlock', { clock: () => now, maxWaitMs: 5_000, realVerifier: true });
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'waiting');
    const waitingEntry = h.orch.entry('T1');
    expect(waitingEntry.status.kind === 'waiting' && waitingEntry.status.question.kind).toBe('needsAccess');

    now += 3_000;
    h.orch.answer('T1', 'granted-rule');
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done' && h!.store.listLaunches({ taskId: 'T1' })[0]?.status === 'ended');
    expect(readFileSync(path.join(h.repo, 'answered.txt'), 'utf8')).toBe('granted-rule\n');
    expect(gitIn(h.repo, 'log', '-1', '--pretty=%s')).toContain('unblocked');
    await h.cleanup();
    h = undefined;
    rmSync(scratch, { recursive: true, force: true });
    scratch = '';

    now = 2_000_000;
    h = await makeAgySlice('explicitDenyBlock', { clock: () => now, maxWaitMs: 4_000 });
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'waiting');
    now += 6_000;
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'blocked');
    const blocked = h.orch.entry('T1');
    expect(blocked.status.kind).toBe('blocked');
  }, 60_000);

  it('reaps the entire agy process group including spawned grandchildren on SIGTERM', async () => {
    const pidDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-agy-pgid-')));
    try {
      const pidFile = path.join(pidDir, 'pids.json');
      h = await makeAgySlice('hangWithGrandchild', { pidFile });
      await h.waitFor(() => existsSync(pidFile));
      const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { self: number; grandchild: number };
      expect(pidAlive(pids.self)).toBe(true);
      expect(pidAlive(pids.grandchild)).toBe(true);

      await h.orch.stop({ reap: true });
      const deadline = Date.now() + 5_000;
      while ((pidAlive(pids.self) || pidAlive(pids.grandchild)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(pidAlive(pids.self)).toBe(false);
      expect(pidAlive(pids.grandchild)).toBe(false);
    } finally {
      rmSync(pidDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('keeps unpriced agy slugs unpriced without false cost pauses, and pauses priced slugs against maxRunCostUsd without double-charging thinking_tokens', async () => {
    const twoTaskGraph = [
      'nodes:',
      '  - { id: T1, title: First, description: d, acceptanceCriteria: [a], deps: [] }',
      '  - { id: T2, title: Second, description: d, acceptanceCriteria: [a], deps: [T1] }',
    ].join('\n');

    h = await makeAgySlice('submit', {
      graph: twoTaskGraph,
      budgets: { maxRunCostUsd: 0.001 },
    });
    await h.waitFor(() => h!.orch.entry('T2').status.kind === 'done' && h!.store.listLaunches({ taskId: 'T2' })[0]?.status === 'ended');
    expect(h.orch.status().cost.unpricedLaunches).toBe(2);
    expect(h.orch.status().cost.runUsd).toBe(0);
    expect(h.orch.isPaused()).toBe(false);
    await h.cleanup();
    h = undefined;
    rmSync(scratch, { recursive: true, force: true });
    scratch = '';

    h = await makeAgySlice('submit', {
      graph: twoTaskGraph,
      budgets: {
        maxRunCostUsd: 0.004,
        prices: {
          'gemini-4-neon': {
            inputPerMTok: 2,
            cachedInputPerMTok: 0.5,
            outputPerMTok: 10,
          },
        },
      },
    });
    await h.orch.tick();
    const l1 = h.launchOf('T1');
    const exitDeadline = Date.now() + 15_000;
    while ((h.orch.entry('T1').status.kind === 'running' || (await h.orch.runner.alive(l1))) && Date.now() < exitDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await h.waitFor(() => h!.orch.isPaused() && h!.orch.entry('T1').status.kind === 'done' && h!.store.listLaunches({ taskId: 'T1' })[0]?.status === 'ended');
    expect(h.orch.status().pausedReason).toBe('costBudget');
    expect(h.orch.status().cost.unpricedLaunches).toBe(0);
    expect(h.orch.status().cost.runUsd).toBe(0.00425);
    expect(h.store.listLaunches({ taskId: 'T2' })).toHaveLength(0);
    expect(h.orch.entry('T2').status.kind).toBe('unstarted');
  }, 60_000);
});

describe('agy pull executors and environment sentinels across all three executors', () => {
  it('withholds unrelated, store, operator, wildcard AGY_*/ANTIGRAVITY_*, and provider secrets across daemon, orchestrator-work, and orchestrator-worker', async () => {
    installSentinels();
    const dumpRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-agy-envdump-')));
    try {
      const daemonDump = path.join(dumpRoot, 'daemon-env');
      h = await makeAgySlice('submit', { envDump: daemonDump });
      await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done');
      const daemonEnvText = readFileSync(`${daemonDump}.T1`, 'utf8');
      await h.cleanup();
      h = undefined;
      rmSync(scratch, { recursive: true, force: true });
      scratch = '';

      scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-agy-work-')));
      const workDump = path.join(dumpRoot, 'work-env');
      const { binDir: workBin } = writeFakeAgyBin(scratch, 'submit', { envDump: workDump });
      h = await makeSlice({
        dir: scratch,
        graph: 'nodes:\n  - { id: T1, title: Work, description: d, acceptanceCriteria: [a], deps: [] }\n',
        config: { runner: { mode: 'pull', kind: 'agy' } },
        tokens: {
          operator: SENTINELS['ORCH_OPERATOR_TOKEN'],
          worker: SENTINELS['ORCH_WORKER_TOKEN'],
          metrics: SENTINELS['ORCH_METRICS_TOKEN'],
        },
      });
      await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
      const prevPath = process.env['PATH'];
      const workChildEnv: Record<string, string> = {
        PATH: `${workBin}${path.delimiter}${prevPath ?? ''}`,
        HOME: process.env['HOME'] ?? scratch,
        AGY_ACCOUNT: SENTINELS['AGY_ACCOUNT']!,
        ANTIGRAVITY_PROJECT_ID: SENTINELS['ANTIGRAVITY_PROJECT_ID']!,
        DATABASE_URL: SENTINELS['DATABASE_URL']!,
        PGPASSWORD: SENTINELS['PGPASSWORD']!,
        ORCH_OPERATOR_TOKEN: SENTINELS['ORCH_OPERATOR_TOKEN']!,
        ORCH_WORKER_TOKEN: SENTINELS['ORCH_WORKER_TOKEN']!,
        ORCH_METRICS_TOKEN: SENTINELS['ORCH_METRICS_TOKEN']!,
        ORCH_RUN_ID: 'secret-run-id-999',
      };
      const timer = setInterval(() => void h?.orch.tick(), 60);
      try {
        const workProc = spawn(
          process.execPath,
          [
            workMjs,
            '--runner',
            'agy',
            '--workers',
            '1',
            '--run-tag',
            'agywork',
            '--url',
            h.orch.apiBaseUrl,
            '--poll-ms',
            '150',
            '--max-failures',
            '1',
            '--idle-exit-ms',
            '3000',
          ],
          { env: workChildEnv, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        children.push(workProc);
        const exitCode = await new Promise<number | null>((resolve) => workProc.on('close', resolve));
        expect(exitCode).toBe(0);
        await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done');
      } finally {
        clearInterval(timer);
      }
      const workEnvText = readFileSync(`${workDump}.T1`, 'utf8');
      await h.cleanup();
      h = undefined;
      rmSync(scratch, { recursive: true, force: true });
      scratch = '';

      scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-agy-remote-')));
      const remoteDump = path.join(dumpRoot, 'remote-env');
      const repo = makeRepo(scratch);
      const bare = path.join(scratch, 'origin.git');
      gitIn(scratch, 'clone', '-q', '--bare', repo, bare);
      const { binDir: remoteBin } = writeFakeAgyBin(scratch, 'submit', { envDump: remoteDump });
      h = await makeSlice({
        dir: scratch,
        repo,
        graph: 'nodes:\n  - { id: T1, title: Remote, description: d, acceptanceCriteria: [a], deps: [] }\n',
        config: {
          leaseTtlMs: 60_000,
          apiBaseUrl: 'http://orchestrator.example:8080',
          runner: { mode: 'pull', access: 'remote', kind: 'agy', claimWindowMs: 60_000 },
          git: { pushIntegration: true, originUrl: bare, fetchIntervalMs: 0 },
        },
        tokens: { operator: SENTINELS['ORCH_OPERATOR_TOKEN'], worker: SENTINELS['ORCH_WORKER_TOKEN'], metrics: SENTINELS['ORCH_METRICS_TOKEN'] },
      });
      await h.orch.tick();
      process.env['PATH'] = `${remoteBin}${path.delimiter}${prevPath ?? ''}`;
      try {
        const workerMod = (await import(pathToFileURL(workerLoopTs).href)) as {
          runWorkerLoop: (s: Record<string, unknown>, deps: Record<string, unknown>) => Promise<number>;
        };
        const timer = setInterval(() => void h?.orch.tick(), 60);
        try {
          const code = await workerMod.runWorkerLoop(
            {
              api: h.orch.apiBaseUrl,
              workerId: 'agy-rw-1',
              workerToken: SENTINELS['ORCH_WORKER_TOKEN'],
              cache: path.join(scratch, 'cache'),
              agent: 'command',
              command: 'agy',
              runnerKinds: ['agy'],
              idleExitMs: 800,
              retryWindowMs: 2000,
              backoffMs: 50,
              backoffMaxMs: 200,
              maxLaunches: 1,
            },
            { out: () => undefined, err: () => undefined },
          );
          expect(code).toBe(0);
          await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done');
        } finally {
          clearInterval(timer);
        }
      } finally {
        process.env['PATH'] = prevPath;
      }
      const remoteEnvText = readFileSync(`${remoteDump}.T1`, 'utf8');
      const [remoteLaunch] = h.store.listLaunches({ taskId: 'T1' });
      expect(remoteLaunch?.tokens).toEqual({ input: 1500, cachedInput: 500, output: 200 });

      for (const [label, envText] of [
        ['daemon', daemonEnvText],
        ['orchestrator-work', workEnvText],
        ['orchestrator-worker', remoteEnvText],
      ] as const) {
        expect(envText, label).toContain('AGY_ACCOUNT=allowed-agy-account-work');
        expect(envText, label).toContain('ANTIGRAVITY_PROJECT_ID=allowed-agy-proj-42');
        expect(envText, label).toContain('AGY_CLI_DISABLE_AUTO_UPDATE=1');
        for (const forbidden of [
          'ORCH_UNRELATED_SECRET_SENTINEL',
          'unrelated-secret-val-881',
          'DATABASE_URL=',
          'storepw-secret-992',
          'PGPASSWORD=',
          'pgpassword-secret-334',
          'ORCH_OPERATOR_TOKEN=',
          'operator-token-secret-445',
          'ORCH_WORKER_TOKEN=',
          'worker-token-secret-556',
          'ORCH_METRICS_TOKEN=',
          'metrics-token-secret-667',
          'AGY_UNLISTED_WILDCARD_SECRET',
          'agy-wildcard-secret-778',
          'ANTIGRAVITY_INTERNAL_SECRET',
          'antigravity-wildcard-secret-889',
          'AWS_SECRET_ACCESS_KEY',
          'aws-provider-secret-112',
          'OPENROUTER_API_KEY',
          'openrouter-provider-secret-223',
        ]) {
          expect(envText, `${label}: ${forbidden}`).not.toContain(forbidden);
        }
      }

      const checkOut = execFileSync(
        process.execPath,
        [
          '--import',
          tsxLoader,
          '-e',
          `import { childEnv } from './src/runs/childEnv.ts'; console.log(JSON.stringify(childEnv('/tmp/d', { AGY_ACCOUNT: 'x', ANTIGRAVITY_PROJECT_ID: 'y', GEMINI_API_KEY: 'z' })));`,
        ],
        { cwd: root, encoding: 'utf8', env: { ...process.env } },
      );
      const verifierEnv = JSON.parse(checkOut.trim()) as Record<string, string>;
      expect(verifierEnv['AGY_ACCOUNT']).toBeUndefined();
      expect(verifierEnv['ANTIGRAVITY_PROJECT_ID']).toBeUndefined();
      expect(verifierEnv['GEMINI_API_KEY']).toBeUndefined();
    } finally {
      rmSync(dumpRoot, { recursive: true, force: true });
    }
  }, 90_000);
});

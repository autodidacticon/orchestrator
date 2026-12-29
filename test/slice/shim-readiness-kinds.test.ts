/**
 * Per-kind slice tests for shim readiness announcement and `mcpStartupFailed` precedence
 * across `claude-code`, `codex`, and `opencode`, and across the daemon, `orchestrator-work`,
 * and `orchestrator-worker`.
 * See specs/agent-protocol "Shim readiness announcement" and specs/worker-runners "Unannounced shim startup classification".
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeCodeRunner } from '../../src/runner/claude-code.js';
import { CodexRunner } from '../../src/runner/codex.js';
import { MultiRunner } from '../../src/runner/multi.js';
import { OpenCodeRunner } from '../../src/runner/opencode.js';
import { isAnnouncingShim, resolveShimStartupFailure, type ShimSpec } from '../../src/runner/shim-command.js';
import type { RunnerKind } from '../../src/runner/selection.js';
import { gitIn, makeRepo, makeSlice, type SliceHarness, tsxLoader } from './harness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const workMjs = path.join(root, 'hosts/codex/bin/work.mjs');
const workerLoopTs = path.join(root, 'src/worker/loop.ts');

const FAKE_MCP_CLI = `import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const kind = process.env.FAKE_KIND;
const mode = process.env.FAKE_MODE ?? 'submit';
const argv = process.argv.slice(2);

if (mode === 'unknownFlag') {
  process.stderr.write("error: unexpected argument '--bogus-flag' found\\n");
  process.exit(2);
}
if (mode === 'authFailed') {
  process.stderr.write('Error: 401 Unauthorized: invalid api key\\n');
  process.exit(1);
}
if (mode === 'unknownModel') {
  if (kind === 'opencode') {
    process.stderr.write('timestamp=t level=ERROR error="ProviderModelNotFoundError: Model not found: bogus/model"\\n');
  } else {
    process.stderr.write('Error: model bogus-model does not exist\\n');
  }
  process.exit(1);
}
if (mode === 'startupContended') {
  process.stderr.write('Error: database is locked\\n');
  process.exit(1);
}

let cwd = process.cwd();
const cIdx = argv.indexOf('-C');
if (cIdx >= 0 && argv[cIdx + 1]) {
  cwd = argv[cIdx + 1];
  process.chdir(cwd);
}

function emitTurnOutput() {
  if (kind === 'claude-code') {
    process.stdout.write(JSON.stringify({ total_cost_usd: 0.01, duration_ms: 12, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
  } else if (kind === 'codex') {
    process.stdout.write('{"type":"turn.started"}\\n');
    process.stdout.write('{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":0,"output_tokens":5}}\\n');
  } else if (kind === 'opencode') {
    process.stdout.write('{"type":"step_finish","part":{"reason":"stop","cost":0.01,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}}}}\\n');
  }
}

function resolveShimConfig() {
  if (kind === 'claude-code') {
    const mIdx = argv.indexOf('--mcp-config');
    const file = mIdx >= 0 && argv[mIdx + 1] ? argv[mIdx + 1] : path.join(cwd, '.orchestrator', 'mcp.json');
    const cfg = JSON.parse(readFileSync(file, 'utf8'));
    const srv = cfg.mcpServers.orchestrator;
    return { command: srv.command, args: srv.args, env: { ...process.env, ...(srv.env ?? {}) } };
  }
  if (kind === 'codex') {
    let command = '';
    let args = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '-c' && argv[i + 1]) {
        const kv = argv[++i];
        const eq = kv.indexOf('=');
        const k = kv.slice(0, eq);
        const v = kv.slice(eq + 1);
        if (k === 'mcp_servers.orchestrator.command') command = JSON.parse(v);
        if (k === 'mcp_servers.orchestrator.args') args = JSON.parse(v);
      }
    }
    return { command, args, env: { ...process.env } };
  }
  const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
  const cmd = cfg.mcp.orchestrator.command;
  return { command: cmd[0], args: cmd.slice(1), env: { ...process.env } };
}

async function talkToShim(spec) {
  return await new Promise((resolve) => {
    let child;
    try {
      child = spawn(spec.command, spec.args, { env: spec.env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      resolve({ connected: false });
      return;
    }
    const pending = new Map();
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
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
        clientInfo: { name: 'fake-cli', version: '0' },
      });
      if (!init || !init.result) {
        child.kill();
        finish({ connected: false });
        return;
      }
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
      if (mode === 'submit') {
        writeFileSync(path.join(cwd, 'work.txt'), kind + '\\n');
        const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
        execFileSync('git', ['add', 'work.txt'], { cwd, env: gitEnv });
        execFileSync('git', ['commit', '-q', '-m', 'work'], { cwd, env: gitEnv });
        await rpc(2, 'tools/call', {
          name: 'report',
          arguments: { seq: 1, kind: 'submit', summary: 'done', acceptance: [{ criterion: 'a', evidence: 'ok' }] },
        });
      }
      await new Promise((r) => setTimeout(r, 80));
      child.stdin.end();
      child.kill();
      finish({ connected: true });
    })();
  });
}

await talkToShim(resolveShimConfig());
emitTurnOutput();
`;

const LEGACY_SHIM = `import readline from 'node:readline';
/* @modelcontextprotocol legacy shim fixture */
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'orchestrator-agent-api', version: '0.7.0' } } }) + '\\n');
  }
});
`;

let h: SliceHarness | undefined;
let scratch = '';
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  await h?.cleanup();
  h = undefined;
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = '';
});

function writeFakeBin(dir: string, mode: string, blockReady = false): { binDir: string; cliScript: string; legacyShim: string } {
  const binDir = path.join(dir, 'fake-bin');
  mkdirSync(binDir, { recursive: true });
  const cliScript = path.join(binDir, 'fake-mcp-cli.mjs');
  writeFileSync(cliScript, FAKE_MCP_CLI);
  const legacyShim = path.join(binDir, 'legacy-shim.mjs');
  writeFileSync(legacyShim, LEGACY_SHIM);
  const dropReady = blockReady
    ? path.join(binDir, 'drop-ready.mjs')
    : '';
  if (blockReady) {
    writeFileSync(
      dropReady,
      `const orig = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('/ready')) return new Response('{"error":"dropped"}', { status: 503 });
  return orig(url, init);
};
`,
    );
  }
  const nodeOpts = blockReady ? `NODE_OPTIONS="--import ${dropReady}" ` : '';
  for (const [bin, kind] of [
    ['claude', 'claude-code'],
    ['codex', 'codex'],
    ['opencode', 'opencode'],
  ] as const) {
    writeFileSync(
      path.join(binDir, bin),
      `#!/bin/sh\n${nodeOpts}FAKE_KIND=${kind} FAKE_MODE=${mode} exec "${process.execPath}" --import "${tsxLoader}" "${cliScript}" "$@"\n`,
      { mode: 0o755 },
    );
  }
  return { binDir, cliScript, legacyShim };
}

async function makeKindSlice(kind: RunnerKind, mode: string, opts: { shim?: ShimSpec; blockReady?: boolean; maxAttempts?: number } = {}): Promise<SliceHarness> {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), `orch-ready-${kind}-`)));
  const { binDir } = writeFakeBin(scratch, mode, Boolean(opts.blockReady));
  const pathEnv = `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`;
  const slice = await makeSlice({
    dir: scratch,
    graph: 'nodes:\n  - { id: T1, title: One, description: d, acceptanceCriteria: [a], deps: [] }\n',
    config: {
      maxAttempts: opts.maxAttempts ?? 1,
      runnerCommand: `${path.join(binDir, 'claude')} -p --output-format json --mcp-config {mcpConfig} < {brief}`,
      runner: {
        kind,
        codex: { command: `${path.join(binDir, 'codex')} exec --json {ephemeral} {ignoreUserConfig} -C {worktree} -m {model} -c model_reasoning_effort='"{effort}"' -s {sandbox} {codexOverrides} - < {brief}` },
        opencode: { command: `${path.join(binDir, 'opencode')} run --format json {pure} -m {model} {variant} < {brief}` },
      },
    },
  });
  const logDir = path.join(slice.config.dataDir, 'logs');
  const extraEnv = { PATH: pathEnv };
  const multi = new MultiRunner({
    'claude-code': new ClaudeCodeRunner({
      command: () => slice.orch.effective().config.runnerCommand,
      allowedTools: () => slice.orch.effective().allowedTools.value,
      logDir,
      retryWindowMs: 2000,
      graceMs: 500,
      extraEnv,
      ...(opts.shim ? { shim: opts.shim } : {}),
    }),
    codex: new CodexRunner({
      command: () => slice.orch.effective().config.runner.codex.command!,
      settings: () => slice.orch.effective().config.runner.codex,
      maxWaitMs: slice.config.maxWaitMs,
      retryWindowMs: 2000,
      logDir,
      graceMs: 500,
      extraEnv,
      ...(opts.shim ? { shim: opts.shim } : {}),
    }),
    opencode: new OpenCodeRunner({
      command: () => slice.orch.effective().config.runner.opencode.command!,
      settings: () => slice.orch.effective().config.runner.opencode,
      allowedTools: () => slice.orch.openCodeAllowedTools(),
      maxWaitMs: slice.config.maxWaitMs,
      retryWindowMs: 2000,
      logDir,
      graceMs: 500,
      extraEnv,
      ...(opts.shim ? { shim: opts.shim } : {}),
    }),
  });
  (slice.orch as unknown as { runner: MultiRunner }).runner = multi;
  return slice;
}

describe('shim readiness per existing runner kind', () => {
  it.each(['claude-code', 'codex', 'opencode'] as const)('%s: healthy MCP shim announces readiness, completes submission, and records usage', async (kind) => {
    h = await makeKindSlice(kind, 'submit');
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done' && h!.store.listLaunches({ taskId: 'T1' })[0]?.status === 'ended');
    const [launch] = h.store.listLaunches({ taskId: 'T1' });
    expect(launch?.shimAnnounces).toBe(true);
    expect(launch?.shimReadyAt).toBeDefined();
    expect(launch?.tokens?.input).toBe(10);
    expect(launch?.tokens?.output).toBe(5);
  }, 60_000);

  it.each(['claude-code', 'codex', 'opencode'] as const)('%s: broken shim exiting 0 with no MCP log line classifies as mcpStartupFailed', async (kind) => {
    h = await makeKindSlice(kind, 'silentExit', { shim: { command: '/no/such/orchestrator-shim', args: [] } });
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'blocked');
    const failed = h.store.listEvents({ kind: 'launch.failed', taskId: 'T1' });
    expect(failed).toHaveLength(1);
    expect(failed[0]?.payload).toMatchObject({ reason: 'mcpStartupFailed', charged: true });
  }, 60_000);

  it.each(['claude-code', 'codex', 'opencode'] as const)('%s: lost /ready announcement never reclassifies a launch that reported', async (kind) => {
    h = await makeKindSlice(kind, 'submit', { blockReady: true });
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done' && h!.store.listLaunches({ taskId: 'T1' })[0]?.status === 'ended');
    const [launch] = h.store.listLaunches({ taskId: 'T1' });
    expect(launch?.shimReadyAt).toBeUndefined();
    expect(launch?.shimContactedAt).toBeDefined();
    expect(h.store.listEvents({ kind: 'launch.failed', taskId: 'T1' })).toHaveLength(0);
  }, 60_000);

  it.each([
    ['claude-code', 'authFailed', 'authFailed'],
    ['claude-code', 'unknownModel', 'unknownModel'],
    ['claude-code', 'unknownFlag', 'unknownFlag'],
    ['codex', 'authFailed', 'authFailed'],
    ['codex', 'unknownModel', 'unknownModel'],
    ['codex', 'unknownFlag', 'unknownFlag'],
    ['opencode', 'authFailed', 'authFailed'],
    ['opencode', 'unknownModel', 'unknownModel'],
    ['opencode', 'unknownFlag', 'unknownFlag'],
    ['opencode', 'startupContended', 'startupContended'],
  ] as const)('%s: stronger reason %s outranks missing shim announcement', async (kind, mode, expected) => {
    h = await makeKindSlice(kind, mode, {
      shim: { command: '/no/such/orchestrator-shim', args: [] },
      maxAttempts: expected === 'startupContended' ? 1 : 1,
    });
    if (expected === 'startupContended') {
      await h.waitFor(() => h!.store.listEvents({ kind: 'launch.failed', taskId: 'T1' }).length >= 1);
    } else {
      await h.waitFor(() => h!.orch.entry('T1').status.kind === 'blocked');
    }
    const [first] = h.store.listEvents({ kind: 'launch.failed', taskId: 'T1' });
    expect(first?.payload?.['reason']).toBe(expected);
  }, 60_000);

  it('old non-announcing shims and native workers are never misclassified, and printTimeout outranks missing announcement', async () => {
    scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-legacy-shim-')));
    const { legacyShim } = writeFakeBin(scratch, 'silentExit');
    expect(isAnnouncingShim({ command: process.execPath, args: ['--import', tsxLoader, legacyShim] })).toBe(false);
    expect(isAnnouncingShim({ command: '/no/such/shim', args: [] })).toBe(true);

    expect(
      resolveShimStartupFailure({ reason: 'printTimeout', detail: 'timed out' }, {
        reported: false,
        shimAnnounces: true,
        shimReady: false,
        shimContacted: false,
      }),
    ).toEqual({ reason: 'printTimeout', detail: 'timed out' });

    expect(
      resolveShimStartupFailure(undefined, {
        reported: false,
        native: true,
        shimAnnounces: true,
        shimReady: false,
        shimContacted: false,
      }),
    ).toBeUndefined();

    h = await makeKindSlice('claude-code', 'silentExit', {
      shim: { command: process.execPath, args: ['--import', tsxLoader, legacyShim] },
    });
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'blocked');
    const [launch] = h.store.listLaunches({ taskId: 'T1' });
    expect(launch?.shimAnnounces).toBe(false);
    const [failed] = h.store.listEvents({ kind: 'launch.failed', taskId: 'T1' });
    expect(failed?.payload?.['reason']).toBeUndefined();
  }, 60_000);

  it('orchestrator-work and orchestrator-worker classify unannounced bad-shim exits as mcpStartupFailed', async () => {
    scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-pull-ready-')));
    const { binDir } = writeFakeBin(scratch, 'silentExit');
    h = await makeSlice({
      dir: scratch,
      graph: 'nodes:\n  - { id: T1, title: One, description: d, acceptanceCriteria: [a], deps: [] }\n',
      config: { runner: { mode: 'pull', kind: 'opencode' } },
    });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);

    const prevPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}${path.delimiter}${prevPath ?? ''}`;
    try {
      const workMod = (await import(pathToFileURL(workMjs).href)) as {
        runWork: (opts: Record<string, unknown>, mods: unknown) => Promise<{ outcomes: Array<{ result: string }> }>;
      };
      // The modules the work loop runs from a checkout under tsx. Vitest is not tsx, so packageModules gives dist when built and otherwise a reexec marker, which only the CLI handles. See specs/host-integration "Work loop by runner kind: kind adapters".
      const sourceModules = { runner: path.join(root, 'src/runner/opencode.ts'), cli: path.join(root, 'src/operator/cli.ts'), registry: path.join(root, 'src/runner/registry.ts') };
      const timer = setInterval(() => void h?.orch.tick(), 80);
      try {
        const res = await workMod.runWork(
          {
            runner: 'opencode',
            workers: 1,
            runTag: 'badshim',
            url: h.orch.apiBaseUrl,
            pollMs: 200,
            maxFailures: 1,
            idleExitMs: 5000,
            shim: { command: '/no/such/shim', args: [] },
          },
          sourceModules,
        );
        expect(res.outcomes[0]?.result).toBe('noReport');
      } finally {
        clearInterval(timer);
      }
      const releases = h.store.listEvents({ kind: 'operator.release' });
      expect(String(releases[0]?.payload?.['reason'])).toContain('mcpStartupFailed');
    } finally {
      process.env['PATH'] = prevPath;
    }
    await h.cleanup();
    h = undefined;

    const remoteDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-remote-ready-')));
    try {
      const repo = makeRepo(remoteDir);
      const bare = path.join(remoteDir, 'origin.git');
      gitIn(remoteDir, 'clone', '-q', '--bare', repo, bare);
      const { binDir: rBin } = writeFakeBin(remoteDir, 'silentExit');
      h = await makeSlice({
        dir: remoteDir,
        repo,
        graph: 'nodes:\n  - { id: T1, title: One, description: d, acceptanceCriteria: [a], deps: [] }\n',
        config: {
          leaseTtlMs: 60_000,
          apiBaseUrl: 'http://orchestrator.example:8080',
          runner: { mode: 'pull', access: 'remote', claimWindowMs: 60_000 },
          git: { pushIntegration: true, originUrl: bare, fetchIntervalMs: 0 },
        },
      });
      await h.orch.tick();
      const workerMod = (await import(pathToFileURL(workerLoopTs).href)) as {
        runWorkerLoop: (s: Record<string, unknown>, deps: Record<string, unknown>) => Promise<number>;
      };
      const settings = {
        api: h.orch.apiBaseUrl,
        workerId: 'rw-1',
        cache: path.join(remoteDir, 'cache'),
        agent: 'command' as const,
        command: `${path.join(rBin, 'claude')} -p --output-format json --mcp-config {mcpConfig} < {brief}`,
        idleExitMs: 500,
        retryWindowMs: 2000,
        backoffMs: 50,
        backoffMaxMs: 200,
        maxLaunches: 1,
        shim: { command: '/no/such/shim', args: [] },
      };
      const code = await workerMod.runWorkerLoop(settings, { out: () => undefined, err: () => undefined });
      expect(code).toBe(0);
      const remoteReleases = h.store.listEvents({ kind: 'operator.release' });
      expect(String(remoteReleases[0]?.payload?.['reason'])).toBe('the agent exited without a report: mcpStartupFailed');
    } finally {
      await h?.cleanup();
      h = undefined;
      rmSync(remoteDir, { recursive: true, force: true });
    }
  }, 90_000);
});

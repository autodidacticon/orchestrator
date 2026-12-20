import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { commitPolicyOfKind, defaultConfig } from '../../src/config.js';
import {
  AdapterRunner,
  buildMultiRunner,
  classifyFailureByKind,
  derivedAllowedToolsOf,
  type HarnessAdapter,
  parseUsageByKind,
} from '../../src/runner/adapter.js';
import { descriptorOf, RUNNER_DESCRIPTORS, RUNNER_KINDS, WORK_LOOP_RUNNER_KINDS } from '../../src/runner/registry.js';
import { DEFAULT_MODEL_BY_KIND, EFFORT_LEVELS_BY_KIND } from '../../src/runner/selection.js';
import { pidAlive } from '../../src/runner/subprocess.js';
import { killProcessGroup, noteEveryMs, silenceClock, superviseProcess, watchVerdict } from '../../src/runner/supervisor.js';
import { NAMESPACE_OF, OVERRIDE_BLOCKS, resolveLayers } from '../../src/runs/resolve.js';
import type { Launch } from '../../src/state/store.js';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const scratchDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orch-reg-sup-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (scratchDirs.length) {
    const dir = scratchDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('runner descriptor registry', () => {
  it('derives runner kinds, namespaces, override blocks, defaults, and work-loop kinds from RUNNER_DESCRIPTORS', async () => {
    expect(RUNNER_KINDS).toEqual(RUNNER_DESCRIPTORS.map((d) => d.kind));
    for (const d of RUNNER_DESCRIPTORS) {
      expect(descriptorOf(d.kind)).toBe(d);
      expect(NAMESPACE_OF[d.kind]).toBe(d.namespace);
      expect(OVERRIDE_BLOCKS).toContain(d.namespace);
      expect(DEFAULT_MODEL_BY_KIND[d.kind]).toBe(d.defaultModel);
      expect(EFFORT_LEVELS_BY_KIND[d.kind]).toEqual(d.effortLevels);
    }
    const cfg = defaultConfig();
    expect(commitPolicyOfKind(cfg, 'claude-code')).toBe('agent');
    expect(commitPolicyOfKind(cfg, 'codex')).toBe('daemon');
    expect(commitPolicyOfKind(defaultConfig({ runner: { codex: { sandbox: 'danger-full-access' } } }), 'codex')).toBe('agent');
    expect(commitPolicyOfKind(cfg, 'opencode')).toBe('agent');

    const workSupportUrl = pathToFileURL(path.join(repoRoot, 'hosts', 'codex', 'lib', 'work-support.mjs')).href;
    const workSupport = (await import(workSupportUrl)) as { RUNNER_KINDS: string[]; claimHarnessBlock: (c: Record<string, unknown>, k: string) => unknown };
    expect(workSupport.RUNNER_KINDS).toEqual([...WORK_LOOP_RUNNER_KINDS]);
  });

  it('emits the neutral harness claim block alongside legacy per-kind blocks and excludes harness from 202 pending responses', async () => {
    const cfg = defaultConfig();
    const launch: Launch = {
      launchId: 'l-reg-1',
      taskId: 'T1',
      attempt: 1,
      launchNo: 1,
      graphRev: 'rev-1',
      baseSha: 'abc',
      branch: 'orch/T1',
      worktree: '/tmp/wt',
      token: 'tok-secret',
      status: 'live',
      runner: 'opencode',
      model: 'anthropic/claude-opus-5-5',
      effort: 'medium',
      commitPolicy: 'agent',
      createdAt: 1,
    };
    const claimHarnessUrl = pathToFileURL(path.join(repoRoot, 'src', 'loop', 'claim-harness.ts')).href;
    const { claimRunnerBlocks } = (await import(claimHarnessUrl)) as {
      claimRunnerBlocks: (input: Record<string, unknown>) => Record<string, unknown>;
    };
    const blocks = claimRunnerBlocks({
      launch,
      kind: 'opencode',
      runnerConfig: cfg.runner,
      maxWaitMs: 3_600_000,
      retryWindowMs: 120_000,
      env: { ORCH_TOKEN: 'tok-secret', ORCH_COMMIT_POLICY: 'agent' },
      derivedAllowedTools: () => ['Bash(git:*)', 'Bash(npm:*)'],
      checkCommand: 'npm test',
    });
    expect(blocks['harness']).toMatchObject({
      kind: 'opencode',
      allowedTools: ['Bash(git:*)', 'Bash(npm:*)'],
      maxWaitMs: 3_600_000,
      retryWindowMs: 120_000,
    });
    expect(blocks['opencode']).toMatchObject({
      allowedTools: ['Bash(git:*)', 'Bash(npm:*)'],
      maxWaitMs: 3_600_000,
    });

    const workSupportUrl = pathToFileURL(path.join(repoRoot, 'hosts', 'codex', 'lib', 'work-support.mjs')).href;
    const { claimHarnessBlock } = (await import(workSupportUrl)) as { claimHarnessBlock: (c: Record<string, unknown>, k: string) => unknown };
    expect(claimHarnessBlock({ harness: { kind: 'opencode', marker: 'from-harness' }, opencode: { marker: 'legacy' } }, 'opencode')).toEqual({
      kind: 'opencode',
      marker: 'from-harness',
    });
    expect(claimHarnessBlock({ opencode: { marker: 'legacy-only' } }, 'opencode')).toEqual({ marker: 'legacy-only' });

    const negUrl = pathToFileURL(path.join(repoRoot, 'src', 'launch', 'negotiation.ts')).href;
    const { pendingResponseProblems } = (await import(negUrl)) as {
      pendingResponseProblems: (body: Record<string, unknown>, secrets: { token: string }) => string[];
    };
    expect(pendingResponseProblems({ ok: true, pending: true, harness: { kind: 'opencode' } }, { token: 'tok-secret' })).toContain('pending answer carries harness');
  });
});

describe('AdapterRunner, buildMultiRunner, and per-kind usage/failure dispatch', () => {
  it('registers every descriptor kind in buildMultiRunner and cleans up AdapterRunner per-launch state on reap', async () => {
    const dir = await makeTempDir();
    const cfg = defaultConfig({ dataDir: dir });
    const eff = resolveLayers({ base: cfg });
    expect(derivedAllowedToolsOf(eff)).toContain('Bash(git:*)');

    const multi = buildMultiRunner({ effective: () => eff, config: cfg });
    for (const k of RUNNER_KINDS) {
      expect(multi.runners[k]).toBeDefined();
    }

    let cleaned = 0;
    const adapter: HarnessAdapter = {
      kind: 'codex',
      async prepare(_launch, env) {
        return { env: { ...env, HARNESS_MARKER: 'ok' }, shimAnnounces: true };
      },
      compose() {
        return 'printf "%s" "$HARNESS_MARKER"';
      },
      async cleanup() {
        cleaned += 1;
      },
    };
    const runner = new AdapterRunner(adapter, { logDir: path.join(dir, 'logs') });
    const launch: Launch = {
      launchId: 'l-adp-1',
      taskId: 'T1',
      attempt: 1,
      launchNo: 1,
      graphRev: 'g1',
      baseSha: 's1',
      branch: 'b1',
      worktree: dir,
      token: 't1',
      status: 'launching',
      createdAt: 1,
    };
    const spawned = await runner.spawn(launch, {});
    expect(spawned.shimAnnounces).toBe(true);
    launch.pid = spawned.pid;
    for (let i = 0; i < 40 && (await runner.alive(launch)); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await runner.reap(launch);
    expect(cleaned).toBe(1);
    expect(await readFile(path.join(dir, 'logs', `${launch.launchId}.log`), 'utf8')).toBe('ok');
  });

  it('dispatches usagePostBody and classifyFailureByKind by runner kind', async () => {
    const usageUrl = pathToFileURL(path.join(repoRoot, 'src', 'worker', 'usage.ts')).href;
    const { usagePostBody } = (await import(usageUrl)) as {
      usagePostBody: (text: string, o: { workerId: string; runner?: string; model?: string }) => { usage: { tokens: Record<string, number>; costUsd?: number } } | undefined;
    };
    const codexLog = '{"type":"turn.completed","usage":{"input_tokens":120,"cached_input_tokens":20,"output_tokens":30}}\n';
    expect(usagePostBody(codexLog, { workerId: 'w1', runner: 'codex', model: 'gpt-6-astra' })?.usage.tokens).toEqual({
      input: 120,
      cachedInput: 20,
      output: 30,
    });
    expect(parseUsageByKind('codex', codexLog)?.source).toBe('codex');

    const opencodeLog = '{"type":"step_finish","part":{"tokens":{"input":80,"output":15,"reasoning":5,"cache":{"read":10,"write":0}},"cost":0.02}}\n';
    expect(usagePostBody(opencodeLog, { workerId: 'w1', runner: 'opencode', model: 'anthropic/claude-opus-5-5' })?.usage).toMatchObject({
      tokens: { input: 90, cachedInput: 10, output: 15, reasoningOutput: 5 },
      costUsd: 0.02,
    });

    expect(classifyFailureByKind('codex', "error: unexpected argument '--unknown-flag' found")?.reason).toBe('unknownFlag');
    expect(classifyFailureByKind('opencode', 'Error: Unknown option: --bogus')?.reason).toBe('unknownFlag');
    expect(classifyFailureByKind('claude-code', 'error: unknown option --bogus')?.reason).toBe('unknownFlag');
  });
});

describe('shared supervisor clock, watch verdicts, and process-group termination', () => {
  it('excludes host sleep gaps from silenceClock and honors waiting and reportGraceMs in watchVerdict', () => {
    const sc = silenceClock({ now: 1_000, gapAfterMs: 10_000 });
    expect(noteEveryMs(10_000)).toBe(1_000);
    expect(sc.note(5_000)).toBe(0);
    expect(sc.silence(5_000)).toBe(4_000);
    const skipped = sc.note(55_000);
    expect(skipped).toBe(50_000);
    expect(sc.silence(55_000)).toBe(4_000);

    expect(watchVerdict('waiting', { now: 100_000, lastOutputAt: 1_000, maxSilenceMs: 5_000 })).toBeUndefined();
    expect(watchVerdict('running', { now: 10_000, lastOutputAt: 4_000, maxSilenceMs: 5_000 })).toMatchObject({ hung: true });
    expect(watchVerdict('reported', { now: 12_000, lastOutputAt: 10_000, reportedAt: 10_000, maxSilenceMs: 60_000, reportGraceMs: 5_000 })).toBeUndefined();
    expect(watchVerdict('reported', { now: 16_000, lastOutputAt: 10_000, reportedAt: 10_000, maxSilenceMs: 60_000, reportGraceMs: 5_000 })).toMatchObject({
      hung: false,
    });
  });

  it('supervises a live process group with fake time and terminates its grandchild on silence expiry', async () => {
    const dir = await makeTempDir();
    const grandPidFile = path.join(dir, 'grandchild.pid');
    const scriptFile = path.join(dir, 'spawn-grandchild.cjs');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(
      scriptFile,
      "const {spawn}=require('node:child_process'),fs=require('node:fs');const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)']);fs.writeFileSync(process.env.GRAND_PID_FILE,String(g.pid));setInterval(()=>{},1000);\n",
      'utf8',
    );
    let fakeNow = 0;
    const outcome = await superviseProcess({
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptFile)}`,
      cwd: dir,
      env: { ...process.env, GRAND_PID_FILE: grandPidFile },
      pollMs: 1_000,
      maxSilenceMs: () => 3_000,
      gapAfterMs: 0,
      killGraceMs: 500,
      inspect: async () => 'running',
      clock: {
        now: () => fakeNow,
        sleep: async (ms) => {
          fakeNow += ms;
          await new Promise((r) => setTimeout(r, 30));
        },
      },
    });
    expect(outcome.terminated?.hung).toBe(true);
    const rawPid = await readFile(grandPidFile, 'utf8').catch(() => '');
    if (rawPid) {
      const gpid = Number(rawPid.trim());
      for (let i = 0; i < 20 && pidAlive(gpid); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(pidAlive(gpid)).toBe(false);
    }

    const signals: Array<[number, string]> = [];
    let scheduledKill: (() => void) | undefined;
    killProcessGroup(
      4242,
      5000,
      (fn) => {
        scheduledKill = fn;
      },
      (target, sig) => {
        signals.push([target, sig]);
      },
    );
    expect(signals).toEqual([[-4242, 'SIGTERM']]);
    scheduledKill?.();
    expect(signals).toEqual([
      [-4242, 'SIGTERM'],
      [-4242, 'SIGKILL'],
    ]);
  });
});

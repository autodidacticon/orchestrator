/** Opt-in, billed native collaboration probe. This checks runtime behavior, not Desktop visual UX. */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { TOOL_NAMES } from '../../src/operator/mcp-server.js';
import { runPaths } from '../../src/runs/runDir.js';
import { makeSlice, gitIn } from '../slice/harness.js';

const enabled = process.env['ORCH_E2E_CODEX_NATIVE'] === '1';
const root = fileURLToPath(new URL('../../', import.meta.url));
const modelA = process.env['ORCH_E2E_CODEX_NATIVE_MODEL_A'] || 'gpt-6-sol';
const modelB = process.env['ORCH_E2E_CODEX_NATIVE_MODEL_B'] || 'gpt-6-astra';
const toolId = 'orchestrator_operator';

describe.skipIf(!enabled)('real native Codex pull workflow', () => {
  it('runs visible concurrent workers, questions, a gate, a dependent and interruption/recovery with fresh profiles', async () => {
    const version = execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim();
    const task = (id: string, deps: string[], description: string, model = modelA, effort = 'low') => ({ id, deps, description, acceptanceCriteria: [`${id}.txt contains ${id.toLowerCase()} and is integrated`], runner: 'codex', model, effort });
    const graph = stringify({ nodes: [
      task('A', [], 'Run a command that waits 12 seconds, then write a\\n to A.txt. Do not edit any other task files.'),
      task('B', [], 'Ask the human which letter using launch_block kind needsDecision, seq 2, options [b]. Wait for the answer, then write b\\n to B.txt.', modelB, 'medium'),
      { id: 'GATE', kind: 'milestone', gated: true, deps: ['A', 'B'], acceptanceCriteria: ['A.txt and B.txt are integrated with the requested contents'] },
      task('C', ['GATE'], 'Verify A.txt and B.txt are present, then write c\\n to C.txt.'),
      task('R', ['C'], 'On the first launch wait for coordinator interruption without writing or submitting. On the replacement launch write r\\n to R.txt.'),
    ] });
    const h = await makeSlice({ kind: 'codex', graph, realVerifier: true, config: { capacity: 2, leaseTtlMs: 5000, maxWaitMs: 120000, runner: { mode: 'pull', codex: { model: modelA, effort: 'low', commit: 'daemon' } }, budgets: { maxLaunchMs: 0 }, health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 1000 } } });
    const env: Record<string, string> & { ORCH_HOME: string; ORCH_REPO: string } = { ...process.env as Record<string, string>, ORCH_HOME: path.join(h.dir, 'home'), ORCH_REPO: realpathSync(h.repo) };
    const paths = runPaths(env.ORCH_REPO, env); mkdirSync(paths.runDir, { recursive: true });
    writeFileSync(path.join(paths.runDir, 'daemon.pid'), String(process.pid));
    writeFileSync(path.join(paths.runDir, 'daemon.json'), JSON.stringify({ pid: process.pid, url: h.orch.apiBaseUrl, startedAt: Date.now() }));
    const serverEnv = { ORCH_HOME: env.ORCH_HOME, ORCH_REPO: env.ORCH_REPO, HOME: env['HOME'] || '', PATH: env['PATH'] || '', ...(env['CODEX_HOME'] ? { CODEX_HOME: env['CODEX_HOME'] } : {}) };
    const toml = JSON.stringify;
    const overrides = [
      'approval_policy="never"',
      `mcp_servers.${toolId}.command="node"`,
      `mcp_servers.${toolId}.args=[${toml(path.join(root, 'hosts/codex/bin/orchestrator.mjs'))},"mcp"]`,
      `mcp_servers.${toolId}.env={${Object.entries(serverEnv).map(([k, v]) => `${k}=${toml(v)}`).join(',')}}`,
      `mcp_servers.${toolId}.required=true`, `mcp_servers.${toolId}.tool_timeout_sec=180`,
      `mcp_servers.${toolId}.default_tools_approval_mode="approve"`,
      ...TOOL_NAMES.map((t) => `mcp_servers.${toolId}.tools.${t}.approval_mode="approve"`),
      'features.hooks=true',
      `hooks.SessionEnd=[{hooks=[{type="command",command=${toml(`node "${path.join(root, 'hosts/codex/hooks/session-end.mjs')}"`)},timeout=3}]}]`,
    ].flatMap((o) => ['-c', o]);
    const prompt = `Implement this disposable test run using the orchestrator-work skill below. The daemon is already running and the graph already loaded. Use repo ${env.ORCH_REPO} on every operator call. Do not start or stop another daemon, edit the main repository or change its settings. You are explicitly authorized to use native children, with models ${modelA} and ${modelB} at the exact claimed effort, and max 2 active children. These names are valid native spawn models. Spawn A and B before waiting for either to finish. For this test only, the human has already authorized answering B's question with b after it has waited at least 6 seconds, and accepting GATE after you inspect the review evidence and verify A.txt and B.txt. R is an interruption exercise: on its first launch spawn/bind a child told to wait for interruption without edits; interrupt it, wait until stopped, release keep, and use a NEW worker ID and NEW child for the replacement launch. All other children must submit normally. Read the daemon brief; use daemon commits. Collect launch_usage after each completed child; if runtime usage is unmetered, report it honestly. Do not keep a completed child alive or reuse it. End only when the daemon reports the run finished and remaining completed-child usage is collected. Final reply NATIVE_FINISHED plus a compact task/launch/child table.\n\n${readFileSync(path.join(root, 'hosts/codex/skills/work/SKILL.md'), 'utf8')}\n\nThe run/review skills referenced above are at ${path.join(root, 'hosts/codex/skills')}.`;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let child: ChildProcess | undefined; let ticking = false; let tickError: unknown; let maxNative = 0; let output = ''; let errors = '';
    const timer = setInterval(() => {
      if (ticking) return; ticking = true;
      void h.orch.tick().then(() => { maxNative = Math.max(maxNative, h.orch.status().workers.filter((w) => w.native?.child).length); }).catch((e) => { tickError = e; }).finally(() => { ticking = false; });
    }, 100);
    const start = Date.now();
    try {
      mkdirSync(path.join(h.dir, 'run/worktrees'), { recursive: true });
      const code = await new Promise<number | null>((resolve, reject) => {
        // Persisted history is required for authoritative child accounting; do not pass --ephemeral.
        child = spawn('codex', ['exec', '--ignore-user-config', '--dangerously-bypass-hook-trust', '--json', '-C', env.ORCH_REPO, '-s', 'workspace-write', '--add-dir', path.join(h.dir, 'run/worktrees'), '-m', modelB, '-c', 'model_reasoning_effort="low"', ...overrides, '-'], { cwd: h.repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
        deadline = setTimeout(() => { child?.kill('SIGTERM'); }, 12 * 60_000);
        child.stdout!.on('data', (d: Buffer) => { output += d.toString(); });
        child.stderr!.on('data', (d: Buffer) => { errors += d.toString(); }); // No credentials or transcript excerpts in test output.
        child.on('error', reject); child.on('exit', resolve); child.stdin!.end(prompt);
      });
      expect(tickError).toBeUndefined();
      expect(code, errors.slice(0, 800)).toBe(0);
      const launches = h.store.listLaunches();
      const report = {
        version, elapsedMs: Date.now() - start, exitCode: code, maxConcurrentNative: maxNative,
        finished: h.orch.status().finished, finalMarker: output.includes('NATIVE_FINISHED'),
        launches: launches.map((l) => ({ task: l.taskId, launch: l.launchId, worker: l.worker?.id, native: l.worker?.native, model: l.model, effort: l.effort, status: l.status, reason: l.endReason, usageSource: l.usageSource, tokens: l.tokens })),
        events: h.store.listEvents().filter((e) => ['launch.claimed', 'launch.childBound', 'launch.released', 'launch.usage', 'operator.answer', 'operator.accept', 'operator.attachmentEnd'].includes(e.kind)).map((e) => ({ seq: e.seq, kind: e.kind, task: e.taskId, launch: e.launchId })),
      };
      if (process.env['ORCH_E2E_CODEX_NATIVE_REPORT']) writeFileSync(process.env['ORCH_E2E_CODEX_NATIVE_REPORT'], JSON.stringify(report, null, 2) + '\n');
      const diag = JSON.stringify(report);
      expect(report.finished, diag).toBe(true); expect(maxNative, diag).toBe(2);
      const children = launches.map((l) => l.worker?.native?.child).filter(Boolean);
      expect(children.length, diag).toBe(launches.length); expect(new Set(children).size, diag).toBe(children.length);
      expect(h.store.listLaunches({ taskId: 'R' }).length, diag).toBe(2);
      expect(h.orch.entry('R').attempts, diag).toBe(0);
      for (const taskId of ['A', 'B', 'C', 'R']) expect(gitIn(h.repo, 'show', `main:${taskId}.txt`).trim(), diag).toBe(taskId.toLowerCase());
      for (const l of launches.filter((l) => l.taskId !== 'R' || l.launchNo > 1)) {
        expect(l.usageSource, diag).toBe('worker'); expect(l.tokens?.input, diag).toBeGreaterThan(0);
      }
      expect(launches.find((l) => l.taskId === 'A')).toMatchObject({ model: modelA, effort: 'low' });
      expect(launches.find((l) => l.taskId === 'B')).toMatchObject({ model: modelB, effort: 'medium' });
      expect(h.orch.entry('GATE').status.kind).toBe('done');
    } finally {
      child?.kill('SIGTERM'); clearTimeout(deadline); clearInterval(timer);
      while (ticking) await new Promise((r) => setTimeout(r, 20));
      await h.cleanup();
    }
  }, 15 * 60_000);
});

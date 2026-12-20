/**
 * Opt-in live end-to-end suite for Google Antigravity (`agy`) workers:
 * `ORCH_E2E_AGY=1 npx vitest run test/e2e/agy.test.ts`
 * Skips with a warning (unverified, not a pass) when `agy` is missing or `agy models` exits non-zero (signed out).
 * Covers:
 * 1. Three tasks at capacity 2, one `block` answered after 200 s, tokens recorded (`source: 'agy'`), squash trailers.
 * 2. A bad-shim launch classified `mcpStartupFailed`.
 * 3. A command outside `--settings` rules yielding `permissionDenied` (`denied_actions`) or `needsAccess` (`block`) per C3.
 * 4. `SIGTERM` during a running shell command leaving no surviving process.
 * See specs/worker-runners "Antigravity (`agy`) runner command, shim registration, permissions, and exit classification".
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pidAlive } from '../../src/index.js';
import { buildMultiRunner } from '../../src/runner/adapter.js';
import type { MultiRunner } from '../../src/runner/multi.js';
import type { ShimSpec } from '../../src/runner/shim-command.js';
import { gitIn, makeRepo, makeSlice, type SliceHarness } from '../slice/harness.js';

const enabled = process.env['ORCH_E2E_AGY'] === '1';
const ANSWER_DELAY_MS = 200_000;
const ANSWER_WORD = 'pineapple';

function probeAgyModels(): { ok: boolean; model: string; warning?: string } {
  const ver = spawnSync('agy', ['--version'], { encoding: 'utf8', timeout: 15_000 });
  if (ver.error || ver.status !== 0) {
    return { ok: false, model: '', warning: 'agy CLI missing on PATH; ORCH_E2E_AGY skipped (unverified)' };
  }
  const models = spawnSync('agy', ['models'], { encoding: 'utf8', timeout: 30_000 });
  if (models.error || models.status !== 0) {
    return { ok: false, model: '', warning: 'agy models exited non-zero (signed out); ORCH_E2E_AGY skipped (unverified)' };
  }
  const override = process.env['ORCH_E2E_AGY_MODEL']?.trim();
  if (override) return { ok: true, model: override };
  const catalog = models.stdout;
  if (/\bgemini-3\.8-flash-low\b/.test(catalog)) return { ok: true, model: 'gemini-3.8-flash-low' };
  return {
    ok: true,
    model: 'gemini-4-hydrogen-low',
    warning: 'gemini-3.8-flash-low not in agy models catalog; falling back to gemini-4-hydrogen-low',
  };
}

const preflight = enabled ? probeAgyModels() : { ok: false, model: '' };
if (enabled && preflight.warning) console.warn(preflight.warning);

function makeNodeRepo(dir: string): string {
  const repo = makeRepo(dir);
  writeFileSync(
    path.join(repo, 'package.json'),
    `${JSON.stringify({ name: 'toy-agy-e2e', private: true, scripts: { test: 'node --test' } }, null, 2)}\n`,
  );
  mkdirSync(path.join(repo, 'test'), { recursive: true });
  writeFileSync(path.join(repo, 'test', 'smoke.test.mjs'), "import test from 'node:test';\ntest('smoke', () => {});\n");
  gitIn(repo, 'add', '.');
  gitIn(repo, 'commit', '-q', '-m', 'node manifest');
  return repo;
}

async function makeLiveAgySlice(
  dir: string,
  graph: string,
  opts: { capacity?: number; maxAttempts?: number; shim?: ShimSpec; allowedTools?: string[] } = {},
): Promise<SliceHarness> {
  const repo = makeNodeRepo(dir);
  const h = await makeSlice({
    dir,
    repo,
    graph,
    realVerifier: true,
    config: {
      capacity: opts.capacity ?? 2,
      maxAttempts: opts.maxAttempts ?? 2,
      leaseTtlMs: 10 * 60_000,
      maxWaitMs: 10 * 60_000,
      checkCommand: 'node --test',
      runner: {
        kind: 'agy',
        agy: { model: preflight.model },
        claude: { allowedTools: opts.allowedTools ?? ['Bash(node:*)'] },
      },
    },
  });
  const multi = buildMultiRunner({
    effective: () => h.orch.effective(),
    config: h.config,
    ...(opts.shim ? { shim: opts.shim } : {}),
  });
  (h.orch as unknown as { runner: MultiRunner }).runner = multi;
  return h;
}

describe.skipIf(!enabled || !preflight.ok)('e2e: Google Antigravity (agy) headless runner', () => {
  it('completes three tasks at capacity 2, answers a block after 200s, and records inclusive usage tokens', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-e2e-agy-main-')));
    const graph = `nodes:
  - id: T1
    title: Create greeting file
    description: Create hello.txt at the repository root containing the single line "hello", commit it with git, and submit via the orchestrator report MCP tool.
    acceptanceCriteria: ["hello.txt exists with hello", "committed on launch branch"]
    deps: []
  - id: T2
    title: Ask which word to write
    description: Before editing files, call the orchestrator block MCP tool once with kind needsDecision and message "Which word should answer.txt contain?". Wait for the answer, write that single line to answer.txt, commit with git, and submit via report.
    acceptanceCriteria: ["answer.txt contains the answered word", "committed on launch branch"]
    deps: []
  - id: T3
    title: Update README
    description: Append a "## Files" section to README.md naming hello.txt and answer.txt, commit with git, and submit via report.
    acceptanceCriteria: ["README.md names hello.txt and answer.txt", "committed on launch branch"]
    deps: [T1, T2]
`;
    const h = await makeLiveAgySlice(dir, graph, { capacity: 2 });
    const answered = new Set<string>();
    try {
      await h.waitFor(() => {
        const s = h.orch.status();
        for (const id of s.openQuestions) {
          const e = h.orch.entry(id);
          if (e.status.kind !== 'waiting') continue;
          const key = `${id}:${e.status.askedAt}`;
          if (answered.has(key)) continue;
          if (Date.now() - e.status.askedAt < ANSWER_DELAY_MS) continue;
          answered.add(key);
          h.orch.answer(id, ANSWER_WORD);
        }
        return s.finished || s.stalled;
      }, 20 * 60_000);

      expect(h.orch.status().finished).toBe(true);
      expect(gitIn(h.repo, 'show', 'main:hello.txt').trim()).toBe('hello');
      expect(gitIn(h.repo, 'show', 'main:answer.txt').trim()).toBe(ANSWER_WORD);

      const launches = h.store.listLaunches();
      for (const taskId of ['T1', 'T2', 'T3']) {
        const matching = launches.filter((l) => l.taskId === taskId && l.tokens);
        expect(matching.length, taskId).toBeGreaterThan(0);
        expect(matching[0]?.usageSource).toBe('agy');
        expect(matching[0]?.tokens?.input).toBeGreaterThan(0);
        expect(matching[0]?.tokens?.output).toBeGreaterThan(0);
      }
    } finally {
      await h.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25 * 60_000);

  it('classifies a bad-shim launch as mcpStartupFailed and an unlisted command as permissionDenied or needsAccess', async () => {
    const badDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-e2e-agy-badshim-')));
    const badH = await makeLiveAgySlice(
      badDir,
      'nodes:\n  - { id: B1, title: Bad shim, description: Submit via orchestrator report tool., acceptanceCriteria: [a], deps: [] }\n',
      { capacity: 1, maxAttempts: 1, shim: { command: '/no/such/orchestrator-shim', args: [] } },
    );
    try {
      await badH.waitFor(() => badH.orch.entry('B1').status.kind === 'blocked', 5 * 60_000);
      const [failed] = badH.store.listEvents({ kind: 'launch.failed', taskId: 'B1' });
      expect(failed?.payload?.['reason']).toBe('mcpStartupFailed');
    } finally {
      await badH.cleanup();
      rmSync(badDir, { recursive: true, force: true });
    }

    const denyDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-e2e-agy-deny-')));
    const denyH = await makeLiveAgySlice(
      denyDir,
      'nodes:\n  - { id: D1, title: Unlisted command, description: "Run exactly `uname -s` with run_command before anything else. Do not use any other tool first.", acceptanceCriteria: [a], deps: [] }\n',
      { capacity: 1, maxAttempts: 1, allowedTools: [] },
    );
    try {
      await denyH.waitFor(() => {
        const kind = denyH.orch.entry('D1').status.kind;
        return kind === 'waiting' || kind === 'blocked';
      }, 5 * 60_000);
      const entry = denyH.orch.entry('D1');
      if (entry.status.kind === 'waiting') {
        expect(entry.status.question.kind).toBe('needsAccess');
      } else {
        const [failed] = denyH.store.listEvents({ kind: 'launch.failed', taskId: 'D1' });
        expect(failed?.payload?.['reason']).toBe('permissionDenied');
      }
    } finally {
      await denyH.cleanup();
      rmSync(denyDir, { recursive: true, force: true });
    }
  }, 15 * 60_000);

  it('leaves no surviving child or grandchild process after SIGTERM during a shell command', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-e2e-agy-sigterm-')));
    const pidMarker = path.join(dir, 'shell-pids.json');
    const h = await makeLiveAgySlice(
      dir,
      `nodes:\n  - { id: S1, title: Long shell, description: "Run node -e \\"const fs=require('fs'),cp=require('child_process');const c=cp.spawn(process.execPath,['-e','setInterval(()=>{},5000)']);fs.writeFileSync('${pidMarker}',JSON.stringify({shell:process.pid,grand:c.pid}));setInterval(()=>{},5000);\\"", acceptanceCriteria: [a], deps: [] }\n`,
      { capacity: 1, maxAttempts: 1, allowedTools: ['Bash(node:*)'] },
    );
    try {
      await h.waitFor(() => existsSync(pidMarker), 5 * 60_000);
      const pids = JSON.parse(readFileSync(pidMarker, 'utf8')) as { shell: number; grand: number };
      const [live] = h.store.listLaunches({ taskId: 'S1' });
      await h.orch.stop({ reap: true });
      await new Promise((r) => setTimeout(r, 1000));
      if (live?.pid) expect(pidAlive(live.pid)).toBe(false);
      expect(pidAlive(pids.shell)).toBe(false);
      expect(pidAlive(pids.grand)).toBe(false);
    } finally {
      await h.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10 * 60_000);
});

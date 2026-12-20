/**
 * Opt-in live end-to-end suite for `orchestrator-work --runner agy`:
 * `ORCH_E2E_AGY_WORK=1 npx vitest run test/e2e/agy-work.test.ts`
 * Skips with a warning (unverified, not a pass) when `agy` is missing or `agy models` exits non-zero (signed out).
 * Two `orchestrator-work --runner agy` loops drain a three-task pull-mode graph and post worker usage.
 * See specs/host-integration "Antigravity (`agy`) work loop support".
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { gitIn, makeRepo, makeSlice, tsxLoader } from '../slice/harness.js';

const enabled = process.env['ORCH_E2E_AGY_WORK'] === '1';
const workMjs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../hosts/codex/bin/work.mjs');

function probeAgyModels(): { ok: boolean; model: string; warning?: string } {
  const ver = spawnSync('agy', ['--version'], { encoding: 'utf8', timeout: 15_000 });
  if (ver.error || ver.status !== 0) {
    return { ok: false, model: '', warning: 'agy CLI missing on PATH; ORCH_E2E_AGY_WORK skipped (unverified)' };
  }
  const models = spawnSync('agy', ['models'], { encoding: 'utf8', timeout: 30_000 });
  if (models.error || models.status !== 0) {
    return { ok: false, model: '', warning: 'agy models exited non-zero (signed out); ORCH_E2E_AGY_WORK skipped (unverified)' };
  }
  const override = process.env['ORCH_E2E_AGY_MODEL']?.trim();
  if (override) return { ok: true, model: override };
  if (/\bgemini-3\.8-flash-low\b/.test(models.stdout)) return { ok: true, model: 'gemini-3.8-flash-low' };
  return {
    ok: true,
    model: 'gemini-4-hydrogen-low',
    warning: 'gemini-3.8-flash-low not in agy models catalog; falling back to gemini-4-hydrogen-low',
  };
}

const preflight = enabled ? probeAgyModels() : { ok: false, model: '' };
if (enabled && preflight.warning) console.warn(preflight.warning);

const graph = `nodes:
  - id: T1
    title: Create greeting file
    description: Create hello.txt at the repository root containing the single line "hello", commit with git, and submit via report.
    acceptanceCriteria: ["hello.txt exists with hello"]
    deps: []
  - id: T2
    title: Create notes file
    description: Create notes.txt at the repository root containing the single line "notes", commit with git, and submit via report.
    acceptanceCriteria: ["notes.txt exists with notes"]
    deps: []
  - id: T3
    title: Combine summary
    description: Append a "## Summary" section to README.md naming hello.txt and notes.txt, commit with git, and submit via report.
    acceptanceCriteria: ["README.md names hello.txt and notes.txt"]
    deps: [T1, T2]
`;

describe.skipIf(!enabled || !preflight.ok)('e2e: Antigravity (agy) work loop', () => {
  it('drains a three-task pull-mode graph across two orchestrator-work --runner agy loops', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-e2e-agy-work-')));
    const repo = makeRepo(dir);
    const h = await makeSlice({
      dir,
      repo,
      graph,
      realVerifier: true,
      config: {
        capacity: 2,
        leaseTtlMs: 10 * 60_000,
        maxWaitMs: 3 * 60_000,
        checkCommand: 'true',
        runner: { mode: 'pull', kind: 'agy', agy: { model: preflight.model } },
      },
    });
    let stderr = '';
    const child = spawn(
      process.execPath,
      ['--import', tsxLoader, workMjs, '--runner', 'agy', '--url', h.orch.apiBaseUrl, '--workers', '2', '--run-tag', 'agye2e', '--capacity', '2', '--max-failures', '4'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const exited = new Promise<number | null>((r) => child.on('close', r));

    try {
      await h.waitFor(() => {
        const s = h.orch.status();
        return s.finished || s.stalled;
      }, 20 * 60_000);

      const s = h.orch.status();
      expect(s.stalled, stderr.slice(-4000)).toBe(false);
      expect(s.byStatus.done.sort()).toEqual(['T1', 'T2', 'T3']);
      expect(gitIn(repo, 'show', 'main:hello.txt').trim()).toBe('hello');
      expect(gitIn(repo, 'show', 'main:notes.txt').trim()).toBe('notes');

      const timer = setInterval(() => void h.orch.tick(), 200);
      expect(await exited.finally(() => clearInterval(timer)), stderr.slice(-4000)).toBe(0);

      const claimed = h.store.listLaunches().filter((l) => l.worker);
      expect(claimed.length).toBeGreaterThanOrEqual(3);
      for (const l of claimed) {
        expect(l.runner).toBe('agy');
        expect(l.pid).toBeUndefined();
        expect(l.worker?.id).toMatch(/^agye2e-[12]$/);
        expect(l.usageSource).toBe('worker');
        expect(l.tokens?.output).toBeGreaterThan(0);
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await h.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25 * 60_000);
});

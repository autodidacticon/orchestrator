import { execSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { makeSlice, gitIn } from '../slice/harness.js';
import { CHECKOUT_ROOT, loadFixtureModule, runAccept } from './runner.js';

const fixture = path.join(CHECKOUT_ROOT, 'test/fixtures/benchmark/ledger-roundtrip');
const orders = [
  { first: 'A', second: 'B', mismatch: false },
  { first: 'B', second: 'A', mismatch: false },
  { first: 'B', second: 'A', mismatch: true },
];

it.each(orders)('publishes $first then $second against independent briefs (mismatch=$mismatch)', async ({ first, second, mismatch }) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ledger-verify-'));
  const repo = path.join(dir, 'repo');
  const fx = await loadFixtureModule();
  const materialized = fx.materialize({ dest: repo, arm: 'orchestrated' });
  const h = await makeSlice({
    dir, repo, graph: JSON.stringify(materialized.graph), realVerifier: true, listen: false,
    config: {
      checkCommand: 'npm test', taskCheckCommands: materialized.taskCheckCommands,
      runner: { mode: 'pull', claude: { commit: 'daemon' } }, leaseTtlMs: 60_000,
    },
  });
  try {
    await h.orch.tick();
    const order = [first, second];
    for (const id of order) {
      const claim = await h.orch.claim({ workerId: id, taskId: id });
      expect(claim.status).toBe(200);
      const launch = h.launchOf(id);
      expect(launch.baseSha).toBe(materialized.commit);
      const module = id === 'A' ? 'export' : 'import';
      const file = `src/${module}.mjs`;
      const brief = readFileSync(path.join(launch.worktree, '.orchestrator/brief.md'), 'utf8');
      expect(brief).toContain(`## Declared scope\n\n- \`${file}\``);
      expect(brief).toContain(`Run the check command before submitting: \`node --test test/${module}.test.mjs\``);
      expect(brief).toContain('## Milestone integration criteria');
      expect(brief).toContain(`Run \`node --test test/${module}.test.mjs\` in this checkout. When it passes and your criteria are met, submit your scoped change`);
      expect(brief).toContain('without reading its implementation or running that suite');
      expect(brief).toContain('If the component check fails, diagnose it');
      expect(brief).toContain('The first line is exactly `LEDGER 1`');
      const variant = mismatch && id === 'B' ? 'mismatch' : 'reference';
      copyFileSync(path.join(fixture, 'held', variant, file), path.join(launch.worktree, file));
      // Check each worker's own implementation before either component has published.
      const { checkCommand } = JSON.parse(readFileSync(path.join(launch.worktree, '.orchestrator/brief.json'), 'utf8'));
      expect(checkCommand).toBe(`node --test test/${module}.test.mjs`);
      execSync(checkCommand, { cwd: launch.worktree, stdio: 'pipe' });
    }
    for (const id of order) {
      const launch = h.launchOf(id);
      const { acceptanceCriteria } = JSON.parse(readFileSync(path.join(launch.worktree, '.orchestrator/brief.json'), 'utf8'));
      const response = await h.orch.agentCall(launch.launchId, launch.token, 'report', {
        kind: 'submit', seq: 1, summary: `Implemented ${id}`,
        acceptance: acceptanceCriteria.map((criterion: string) => ({ criterion, evidence: 'scripted fixture component' })),
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      await h.waitFor(() => h.orch.entry(id).status.kind === 'done');
      const file = id === 'A' ? 'src/export.mjs' : 'src/import.mjs';
      expect(h.store.listJobs({ taskId: id })).toMatchObject([{ status: 'published', changedFiles: [file] }]);
      expect(h.orch.entry(id).integrationRetries).toBe(0);
      expect(h.store.listLaunches({ taskId: id })).toHaveLength(1);
      if (id === first) {
        const sibling = id === 'A' ? 'src/import.mjs' : 'src/export.mjs';
        expect(gitIn(repo, 'rev-parse', `main:${sibling}`)).toBe(gitIn(repo, 'rev-parse', `${materialized.commit}:${sibling}`));
      }
    }
    await h.waitFor(() => h.orch.entry('IT').status.kind === 'done');
    const result = runAccept(repo, 'main');
    expect(result.publicOk).toBe(true);
    expect(result.hiddenPassed + result.hiddenFailed).toBe(12);
    if (mismatch) {
      expect(result.ok).toBe(false);
      expect(result.failures).toContain('backup and restore: tab in a note');
    } else {
      expect(result).toMatchObject({ ok: true, hiddenPassed: 12, hiddenFailed: 0 });
    }
  } finally {
    await h.cleanup();
  }
}, 60_000);

it('refuses publication when the owned exporter fails its component check', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ledger-red-'));
  const repo = path.join(dir, 'repo');
  const fx = await loadFixtureModule();
  const materialized = fx.materialize({ dest: repo, arm: 'orchestrated' });
  const h = await makeSlice({
    dir, repo, graph: JSON.stringify(materialized.graph), realVerifier: true, listen: false,
    config: {
      checkCommand: 'npm test', taskCheckCommands: materialized.taskCheckCommands,
      runner: { mode: 'pull', claude: { commit: 'daemon' } }, maxAttempts: 1,
    },
  });
  try {
    await h.orch.tick();
    expect((await h.orch.claim({ workerId: 'exporter', taskId: 'A' })).status).toBe(200);
    const launch = h.launchOf('A');
    writeFileSync(path.join(launch.worktree, 'src/export.mjs'), 'export function exportLedger() { return "broken"; }\n');
    const { acceptanceCriteria, checkCommand } = JSON.parse(readFileSync(path.join(launch.worktree, '.orchestrator/brief.json'), 'utf8'));
    expect(checkCommand).toBe('node --test test/export.test.mjs');
    expect(() => execSync(checkCommand, { cwd: launch.worktree, stdio: 'pipe' })).toThrow();
    // Even a worker which submits the broken file cannot publish it.
    const reply = await h.orch.agentCall(launch.launchId, launch.token, 'report', {
      kind: 'submit', seq: 1, summary: 'Intentional exporter regression',
      acceptance: acceptanceCriteria.map((criterion: string) => ({ criterion, evidence: 'negative control' })),
    });
    expect(reply.status).toBe(200);
    await h.waitFor(() => h.orch.entry('A').status.kind === 'blocked');
    expect(h.store.listJobs({ taskId: 'A' })).toMatchObject([{ status: 'failed', failureKind: 'checkFailed' }]);
    expect(gitIn(repo, 'rev-parse', 'main')).toBe(materialized.commit);
  } finally {
    await h.cleanup();
  }
}, 60_000);

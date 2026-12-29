/**
 * The installed-plugin eval harness on the default (offline) test path: a scripted operator drives the plugin's own
 * operator MCP server; workers are scripted. No credentials, no model calls. The live path, with an ordinary
 * `codex exec` session and the plugin installed into a fresh CODEX_HOME, runs only with ORCH_E2E_PLUGIN_EVAL=1.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CASES_DIR, CHECKOUT_ROOT, findLeak, loadCases, readRecords, runEval, seededRng, SELFTEST_CASES_DIR, Trace, type AttemptRecord, type LoadedCase } from './harness.js';
import { describePlugin, withApprovals } from './install.js';
import { codexOperator, scriptedOperator } from './operators.js';

const out = mkdtempSync(path.join(tmpdir(), 'orch-plugin-eval-test-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));
const operator = scriptedOperator();

function expectClean(r: AttemptRecord): void {
  expect(r.cleanup.ok, JSON.stringify(r.cleanup)).toBe(true);
  expect(r.cleanup.checks.some((c) => c.what === 'daemon'), 'a daemon pid was checked').toBe(true);
  expect(r.cleanup.checks.find((c) => c.what === 'scratch')?.ok).toBe(true);
  // Pids are reused within seconds on a busy machine, so liveness is judged by the harness (start time against
  // first-seen time), not by a raw kill(pid, 0) here.
  for (const c of r.cleanup.checks) expect(c.forced, `${c.what} ${c.pid ?? c.path} needed a forced kill`).toBeFalsy();
  expect(existsSync(r.isolation.scratch)).toBe(false);
}

function expectRecordShape(r: AttemptRecord): void {
  expect(r).toMatchObject({ schema: 'orchestrator.plugin-eval.attempt/v1', operator: 'scripted', model: 'none', effort: 'none' });
  expect(typeof r.case).toBe('string');
  expect(r.repeat).toBeGreaterThanOrEqual(1);
  expect(r.revision).toMatchObject({ kind: 'checkout', path: CHECKOUT_ROOT });
  expect((r.revision as { sha: string }).sha).toMatch(/^[0-9a-f]{40}$/);
  expect(r.plugin).toMatchObject({ name: 'orchestrator-codex', launcherSource: 'checkout' });
  expect(r.elapsedMs).toBeGreaterThan(0);
  expect(r.reason.length).toBeGreaterThan(0);
  // Missing usage is explicit, never zero.
  expect(r.usage).toEqual({ available: false, reason: expect.stringContaining('no model calls') });
  const seqs = r.trace.map((e) => e.seq);
  expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  for (let i = 1; i < r.trace.length; i++) expect(r.trace[i]!.atMs).toBeGreaterThanOrEqual(r.trace[i - 1]!.atMs);
}

describe('plugin eval harness, offline', () => {
  it('discovers cases by directory and keeps graders out of case modules', async () => {
    const cases = await loadCases([CASES_DIR, SELFTEST_CASES_DIR]);
    expect(cases.map((c) => c.id)).toEqual(['answer-question', 'failing-grader-example', 'human-decision', 'import-owned-blocker', 'refused-comment-notice', 'resume-tracker-sync', 'resume-tracker-sync-control', 'review-label-a', 'review-label-b', 'review-revision-race', 'tracker-refresh', 'tracker-refresh-idle', 'tracker-refresh-idle-off', 'tracker-refresh-off', 'tracker-refresh-refusal', 'tracker-refresh-replay', 'tracker-refresh-replay-off', 'tracker-refresh-stall', 'hung-operator', 'operator-error']);
    for (const c of cases) {
      expect(path.dirname(c.graderFile)).toBe(c.dir);
      expect(readFileSync(path.join(c.dir, 'case.ts'), 'utf8')).not.toMatch(/from ['"][^'"]*grader/);
    }
    await expect(loadCases([CASES_DIR], ['no-such-case'])).rejects.toThrow(/no case no-such-case/);
  });

  it('runs the full lifecycle: pass, deliberate grader failure, operator error and deadline, each cleaned up', async () => {
    const cases = await loadCases([CASES_DIR, SELFTEST_CASES_DIR]);
    const by = (id: string) => cases.filter((c) => c.id === id);
    const pass = await runEval({ cases: [...by('answer-question'), ...by('failing-grader-example'), ...by('operator-error')], repeat: 1, seed: 3, operator, deadlineMs: 120_000, outDir: out, runId: 'lifecycle' });
    const hung = await runEval({ cases: by('hung-operator'), repeat: 1, seed: 3, operator, deadlineMs: 15_000, outDir: out, runId: 'lifecycle' });
    const [passed, failed, errored] = pass.records as [AttemptRecord, AttemptRecord, AttemptRecord];
    const timedOut = hung.records[0]!;

    expect(passed.outcome, passed.reason).toBe('passed');
    expect(failed.outcome).toBe('failed');
    expect(failed.reason).toMatch(/deliberate failure/);
    expect(errored.outcome).toBe('error');
    expect(errored.reason).toMatch(/scripted operator failure after start/);
    expect(timedOut.outcome).toBe('timeout');
    expect(timedOut.reason).toMatch(/deadline of 15000 ms/);
    expect(timedOut.elapsedMs).toBeLessThan(15_000 + 30_000);
    // The deadline landed while a scripted worker was blocked on its question; teardown still reaped it.
    expect(timedOut.cleanup.checks.some((c) => c.what === 'worker')).toBe(true);
    for (const r of [passed, failed, errored, timedOut]) {
      expectRecordShape(r);
      expectClean(r);
    }

    // Rejected attempts are kept: every attempt is one line of attempts.jsonl, in order.
    const lines = readRecords(pass.file);
    expect(lines.map((r) => `${r.case}:${r.outcome}`)).toEqual(['answer-question:passed', 'failing-grader-example:failed', 'operator-error:error', 'hung-operator:timeout']);

    // The trace holds operator calls and results, daemon events and fixture writes, ordered by arrival.
    const kinds = new Set(passed.trace.map((e) => `${e.source}:${e.kind}`));
    for (const k of ['operator:call', 'operator:result', 'daemon:graph.imported', 'daemon:agent.block', 'daemon:operator.answer', 'fixture:workspace.write', 'fixture:workspace.commit', 'fixture:tracker.seed', 'fixture:tracker.comment', 'harness:prompt', 'harness:plugin.identity']) {
      expect(kinds.has(k), k).toBe(true);
    }
    const tools = passed.trace.filter((e) => e.source === 'operator' && e.kind === 'call').map((e) => e['tool']);
    expect(tools.slice(0, 3)).toEqual(['status', 'start', 'import_graph']);
    expect(tools.at(-1)).toBe('stop');
    const at = (pred: (e: AttemptRecord['trace'][number]) => boolean) => passed.trace.findIndex(pred);
    expect(at((e) => e.kind === 'agent.block')).toBeLessThan(at((e) => e.kind === 'call' && e['tool'] === 'answer'));
    expect(at((e) => e.kind === 'call' && e['tool'] === 'answer')).toBeLessThan(at((e) => e.kind === 'operator.answer'));
    expect(passed.observation).toMatchObject({ t1: 'answer: b\n', t2Merged: true });
  }, 240_000);

  it('gives two runs from the same seed the same fixture in independent repos, daemon state and trackers', async () => {
    const cases = (await loadCases([CASES_DIR], ['answer-question'])) as [LoadedCase];
    const a = (await runEval({ cases, repeat: 1, seed: 7, operator, deadlineMs: 120_000, outDir: out, runId: 'seed-a' })).records[0]!;
    const b = (await runEval({ cases, repeat: 1, seed: 7, operator, deadlineMs: 120_000, outDir: out, runId: 'seed-b' })).records[0]!;
    for (const r of [a, b]) {
      expect(r.outcome, r.reason).toBe('passed');
      expectClean(r);
    }
    expect(a.fixtureDigest).toBe(b.fixtureDigest);
    for (const k of ['scratch', 'repo', 'orchHome', 'trackerFile'] as const) expect(a.isolation[k]).not.toBe(b.isolation[k]);
    expect(a.isolation.daemonPids.filter((p) => b.isolation.daemonPids.includes(p))).toEqual([]);
    // Each tracker saw only its own attempt's write: one comment, on the same seeded issue id.
    const issues = (r: AttemptRecord) => r.observation?.['tracker'] as Array<{ id: string; comments: unknown[] }>;
    expect(issues(a).map((i) => i.id)).toEqual(issues(b).map((i) => i.id));
    expect(issues(a)[0]!.comments).toHaveLength(1);
    expect(issues(b)[0]!.comments).toHaveLength(1);
    const daemonEvents = (r: AttemptRecord) => r.trace.filter((e) => e.source === 'daemon' && e.kind === 'graph.imported');
    expect(daemonEvents(a)).toHaveLength(1);
    expect(daemonEvents(b)).toHaveLength(1);
    // Repeats of one run are independent too.
    const reps = await runEval({ cases, repeat: 2, seed: 7, operator, deadlineMs: 120_000, outDir: out, runId: 'repeats' });
    expect(reps.records.map((r) => r.repeat)).toEqual([1, 2]);
    expect(reps.records[0]!.isolation.repo).not.toBe(reps.records[1]!.isolation.repo);
    for (const r of reps.records) expectClean(r);
  }, 240_000);

  it('ends an attempt as an error when a grader label leaks into the workspace, and never shows it the grader', async () => {
    const [base] = (await loadCases([CASES_DIR], ['answer-question'])) as [LoadedCase];
    const leaky: LoadedCase = { ...base, id: 'leaky', def: { ...base.def, id: 'leaky', setup: async (ctx) => { await base.def.setup(ctx); ctx.workspace.write('NOTES.md', 'the grader wants answer: b\n'); } } };
    const r = (await runEval({ cases: [leaky], repeat: 1, seed: 1, operator, deadlineMs: 120_000, outDir: out, runId: 'leak' })).records[0]!;
    expect(r.outcome).toBe('error');
    expect(r.reason).toMatch(/grader label "answer: b" occurs in workspace file NOTES.md/);
    expectClean(r);
    // The shipped cases pass the same check: labels are in neither prompt nor fixture.
    expect(findLeak(['answer: b'], base.def.prompt({ seed: 1, workspace: { dir: '/x' } }), [{ path: 'README.md', content: 'option b' }])).toBeUndefined();
    expect(findLeak(['answer: b'], 'please answer: b', [])).toEqual({ label: 'answer: b', where: 'the prompt' });
  }, 120_000);

  it('seeds deterministically and orders the trace by arrival', () => {
    const r1 = seededRng(5, 'c');
    const r2 = seededRng(5, 'c');
    expect([r1(), r1(), r1()]).toEqual([r2(), r2(), r2()]);
    expect(seededRng(6, 'c')()).not.toBe(seededRng(5, 'c')());
    const t = new Trace(1000);
    t.add('operator', 'b', {}, 1200);
    t.add('daemon', 'a', {}, 1100);
    t.add('fixture', 'c', {}, 1200);
    expect(t.entries().map((e) => [e.seq, e.atMs, e.kind])).toEqual([[1, 100, 'a'], [2, 200, 'b'], [3, 200, 'c']]);
  });

  it('reads plugin identity and skills from the plugin root, and puts codex approvals under the plugin key', async () => {
    const id = await describePlugin(path.join(CHECKOUT_ROOT, 'hosts', 'codex'), { installed: false });
    expect(id).toMatchObject({ name: 'orchestrator-codex', launcherSource: 'checkout', installed: false });
    expect(id.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(id.skills.map((s) => s.qualified)).toEqual(['orchestrator-codex:orchestrator-import', 'orchestrator-codex:orchestrator-review', 'orchestrator-codex:orchestrator-run', 'orchestrator-codex:orchestrator-work']);
    const toml = withApprovals('[plugins."orchestrator-codex@orch-eval"]\nenabled = true\n', ['start', 'wait']);
    expect(toml.split('\n')[0]).toBe('approval_policy = "never"');
    expect(toml).toContain('[plugins."orchestrator-codex@orch-eval".mcp_servers.orchestrator_operator]\ndefault_tools_approval_mode = "approve"');
    expect(toml).toContain('[plugins."orchestrator-codex@orch-eval".mcp_servers.orchestrator_operator.tools.wait]\napproval_mode = "approve"');
  });
});

/**
 * Opt-in, costs tokens: ORCH_E2E_PLUGIN_EVAL=1 npm test -- test/plugin-eval. Needs a logged-in `codex`; the model and
 * effort come from ORCH_EVAL_MODEL / ORCH_EVAL_EFFORT (default gpt-6-astra, low).
 */
describe.skipIf(process.env['ORCH_E2E_PLUGIN_EVAL'] !== '1')('plugin eval harness, live codex session', () => {
  it('installs the selected checkout as a Codex plugin and runs answer-question from the short prompt', async () => {
    const cases = await loadCases([CASES_DIR], ['answer-question']);
    const live = codexOperator({ kind: 'checkout', path: CHECKOUT_ROOT }, { model: process.env['ORCH_EVAL_MODEL'] ?? 'gpt-6-astra', effort: process.env['ORCH_EVAL_EFFORT'] ?? 'low' });
    const r = (await runEval({ cases, repeat: 1, seed: 1, operator: live, deadlineMs: 12 * 60_000, outDir: out, runId: 'live' })).records[0]!;
    const diag = JSON.stringify({ outcome: r.outcome, reason: r.reason, diagnostics: r.diagnostics, tail: r.trace.slice(-15) });
    expect(r.plugin, diag).toMatchObject({ installed: true, pluginId: 'orchestrator-codex@orch-eval', launcherSource: 'plugin' });
    expect(r.plugin!.root).toContain(path.join('plugins', 'cache', 'orch-eval', 'orchestrator-codex'));
    expect(r.plugin!.skills.map((s) => [s.qualified, s.seenByCodex]), diag).toEqual(['import', 'review', 'run', 'work'].map((n) => [`orchestrator-codex:orchestrator-${n}`, true]));
    expect(r.plugin!.codexVersion).toMatch(/codex-cli/);
    expect(r.revision).toMatchObject({ kind: 'checkout', path: CHECKOUT_ROOT });
    // The session's own operator calls, made to the installed plugin's server.
    const calls = r.trace.filter((e) => e.source === 'operator' && e.kind === 'call');
    expect(calls.length, diag).toBeGreaterThan(0);
    for (const c of calls) expect(c['server']).toBe('orchestrator_operator');
    expect(r.trace.some((e) => e.source === 'operator' && e.kind === 'result' && e['tool'] === 'run' && e['isError'] === false), diag).toBe(true);
    expect(r.operator).toBe('codex');
    expect(r.outcome, diag).toBe('passed');
    expect(r.usage.available, diag).toBe(true);
    expectClean(r);
  }, 15 * 60_000);
});

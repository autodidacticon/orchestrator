/**
 * Task 6.4: the opt-in matrix evaluation recipe (scripts/evaluate-profile-matrix.mjs). Its dry run builds a
 * reproducible plan from the coding-v1 registry without provider calls; results record success, cost, latency, model
 * IDs, and the matrix revision; profile equivalence stays off.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as registry from '../../src/runner/coding-v1.js';
import { defaultProfileEquivalence } from '../../src/runner/equivalence.js';
import { EFFORT_LEVELS_ALL } from '../../src/runner/selection.js';

const ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts/evaluate-profile-matrix.mjs');
const SOURCE_REGISTRY = path.join(ROOT, 'src/runner/coding-v1.ts');
const DIST_REGISTRY = path.join(ROOT, 'dist/src/runner/coding-v1.js');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let ev: any;
let tmp: string;

beforeAll(async () => {
  const url = pathToFileURL(SCRIPT).href;
  ev = await import(url);
  tmp = mkdtempSync(path.join(os.tmpdir(), 'eval-recipe-'));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function resultFor(plan: Any, run: Any, over: Record<string, unknown> = {}): Any {
  return {
    schema: ev.RESULT_SCHEMA,
    planDigest: plan.planDigest,
    matrixRevision: plan.matrix.revision,
    matrixDigest: plan.matrix.digest,
    runId: run.runId,
    cellId: run.cellId,
    taskId: run.taskId,
    repeat: run.repeat,
    runner: run.runner,
    plannedModel: run.model,
    reportedModel: run.model,
    effort: { requested: run.effort.requested, effective: run.effort.effective },
    success: true,
    checkExitCode: 0,
    latencyMs: 1000,
    cost: { usd: 0.5, source: 'reported' },
    ...over,
  };
}

describe('dry-run plan', () => {
  it('is reproducible: the same inputs give the same bytes and plan digest', () => {
    const a = ev.buildPlan(registry);
    const b = ev.buildPlan(registry);
    expect(ev.renderPlan(a)).toBe(ev.renderPlan(b));
    expect(a.planDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(ev.verifyPlan(JSON.parse(ev.renderPlan(a))).planDigest).toBe(a.planDigest);
    // No timestamps, absolute paths, or host names in the plan.
    const text = ev.renderPlan(a);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
    expect(text).not.toContain(ROOT);
    expect(text).not.toContain(os.homedir());
    expect(text).not.toContain(os.hostname());
  });

  it('records the matrix revision and its content digest from the registry', () => {
    const plan = ev.buildPlan(registry);
    expect(plan.matrix.revision).toBe('coding-v1');
    expect(plan.matrix.digest).toBe(registry.codingV1Digest());
    expect(plan.matrix.evidenceDate).toBe(registry.CODING_V1_EVIDENCE_DATE);
    expect(plan.matrix.note).toBe(registry.CODING_V1_POLICY_NOTE);
  });

  it('changes digest when an input changes, and detects an edited plan', () => {
    const base = ev.buildPlan(registry);
    expect(ev.buildPlan(registry, { repeats: 2 }).planDigest).not.toBe(base.planDigest);
    expect(ev.buildPlan(registry, { endpointPolicy: 'openrouter-eval' }).planDigest).not.toBe(base.planDigest);
    const edited = { ...base, runs: base.runs.slice(1) };
    expect(() => ev.verifyPlan(edited)).toThrow(/planDigest does not match/);
  });

  it('covers every reference cell and all twelve open-weight cells with exact model IDs', () => {
    const plan = ev.buildPlan(registry);
    expect(plan.cells).toHaveLength(9 + 12);
    for (const role of ['complex', 'general', 'economical'] as const) {
      const row = registry.CODING_V1_REFERENCE_ROWS.find((r) => r.role === role)!;
      const models = plan.cells.filter((c: Any) => c.role === role && c.kind !== 'open-weight').map((c: Any) => `${c.runner}:${c.model}`);
      expect(models).toEqual([`claude-code:${row.anthropic}`, `codex:${row.openai}`, `opencode:${row.opencodeAnthropic}`]);
    }
    const ow = plan.cells.filter((c: Any) => c.kind === 'open-weight');
    expect(ow.map((c: Any) => c.model)).toEqual(registry.CODING_V1_OPEN_WEIGHT.map((c) => c.selector));
    for (const c of ow) {
      const cand = registry.openWeightCandidate(c.model)!;
      expect(c).toMatchObject({ author: cand.author, apiId: cand.apiId, servingProvider: 'openrouter', effortClass: cand.effortClass, weights: cand.weights });
      expect(c.acceptedReportedModelIds).toEqual([cand.selector, cand.apiId]);
      expect(c.author).not.toBe('openrouter');
    }
  });

  it('accounts for every (cell, task) pair of a role exactly once: planned or excluded with a reason', () => {
    for (const allowLossyEffort of [false, true]) {
      const plan = ev.buildPlan(registry, { allowLossyEffort, repeats: 2 });
      for (const task of plan.tasks) {
        for (const cell of plan.cells.filter((c: Any) => c.role === task.role)) {
          const runs = plan.runs.filter((r: Any) => r.cellId === cell.id && r.taskId === task.id);
          const ex = plan.excluded.filter((e: Any) => e.cellId === cell.id && e.taskId === task.id);
          const planned = runs.length === 2 && ex.length === 0;
          const isExcluded = runs.length === 0 && ex.length === 1;
          expect(planned !== isExcluded, `${cell.id} × ${task.id}`).toBe(true);
        }
      }
      expect(plan.runs.every((r: Any) => plan.cells.find((c: Any) => c.id === r.cellId).role === r.role)).toBe(true);
      expect(new Set(plan.runs.map((r: Any) => r.runId)).size).toBe(plan.runs.length);
    }
  });

  it('by default preserves effort only, excluding class E and unmatched class A pairs with the registry reason', () => {
    const plan = ev.buildPlan(registry);
    expect(plan.runs.every((r: Any) => r.effort.action === 'preserve' && r.effort.loss === null && r.effort.effective === r.effort.requested)).toBe(true);
    const excludedCells = new Set(plan.excluded.map((e: Any) => e.cellId));
    // Every unadjustable (class E) candidate whose role has tasks is excluded, never silently dropped.
    for (const c of registry.CODING_V1_OPEN_WEIGHT.filter((x) => x.effortClass === 'E')) expect(excludedCells.has(c.id)).toBe(true);
    // Class A has no medium: the general DeepSeek Flash cell cannot preserve the general tasks' medium effort.
    expect(plan.excluded.filter((e: Any) => e.cellId === 'deepseek-v4.1-flash-1017').map((e: Any) => e.requestedEffort)).toEqual(['medium', 'medium']);
    for (const e of plan.excluded) {
      expect(e.reason).toBe('unsupported-effort');
      expect(e.detail).toBeTruthy();
    }
  });

  it('with --allow-lossy-effort applies only recorded class remaps or omissions, each with its loss and rule', () => {
    const plan = ev.buildPlan(registry, { allowLossyEffort: true });
    expect(plan.excluded).toEqual([]);
    const lossy = plan.runs.filter((r: Any) => r.effort.action !== 'preserve');
    expect(lossy.length).toBeGreaterThan(0);
    for (const r of lossy) {
      const cell = plan.cells.find((c: Any) => c.id === r.cellId);
      expect(cell.kind).toBe('open-weight');
      expect(r.effort.ruleId).toMatch(new RegExp(`^evaluation\\.${cell.id.replace(/\./g, '\\.')}\\.`));
      expect(r.effort.loss.requested).toBe(r.effort.requested);
      if (cell.effortClass === 'E') {
        expect(r.effort).toMatchObject({ action: 'omit', effective: null, loss: { direction: 'omitted' } });
        expect(r.invocation.effortOmitted).toBe(true);
        expect(r.invocation.argv).not.toContain('--variant');
      } else {
        expect(r.effort.effective).toBe(registry.CODING_V1_EFFORT_CLASSES[cell.effortClass as registry.EffortClass].remapCandidates[r.effort.requested as 'medium']);
        expect(r.invocation.argv.slice(-2)).toEqual(['--variant', r.effort.effective]);
      }
    }
  });

  it('builds the invocation from the exact model and effective effort for each runner', () => {
    const plan = ev.buildPlan(registry, { endpointPolicy: 'openrouter-eval' });
    const by = (id: string): Any => plan.runs.find((r: Any) => r.cellId === id && r.taskId === 'resolve-profile');
    expect(by('coding-v1.complex.claude-code').invocation.argv).toEqual(['claude', '-p', '--output-format', 'json', '--model', 'claude-opus-5-5', '--effort', 'high']);
    expect(by('coding-v1.complex.codex').invocation.argv).toEqual(['codex', 'exec', '--json', '-m', 'gpt-6.2-astra', '-c', 'model_reasoning_effort="high"', '-']);
    expect(by('kimi-k3.1-pro').invocation.argv).toEqual(['opencode', 'run', '--format', 'json', '-m', 'openrouter/moonshotai/kimi-k3.1-pro', '--variant', 'high']);
  });

  it('marks OpenCode runs not ready for live use until an endpoint policy is named', () => {
    const unbound = ev.buildPlan(registry);
    for (const r of unbound.runs) expect(r.readyForLive).toBe(r.runner !== 'opencode');
    expect(unbound.cells.filter((c: Any) => c.runner === 'opencode').every((c: Any) => c.endpointPolicy === null)).toBe(true);
    const bound = ev.buildPlan(registry, { endpointPolicy: 'openrouter-eval' });
    expect(bound.runs.every((r: Any) => r.readyForLive)).toBe(true);
    expect(bound.cells.filter((c: Any) => c.runner === 'opencode').every((c: Any) => c.endpointPolicy === 'openrouter-eval')).toBe(true);
  });

  it('states that no live evaluation was performed and that policy stays off', () => {
    const plan = ev.buildPlan(registry);
    expect(plan.mode).toBe('dry-run');
    expect(plan.liveEvaluation).toEqual({ performed: false, providerCalls: 0, statement: ev.NO_LIVE_STATEMENT });
    expect(plan.liveEvaluation.statement).toMatch(/^No live evaluation was performed/);
    expect(plan.policy.profileEquivalence).toBe('off');
    expect(defaultProfileEquivalence().mode).toBe('off');
  });

  it('records the result schema fields: success, cost, latency, model IDs, matrix revision', () => {
    const plan = ev.buildPlan(registry);
    expect(Object.keys(plan.resultSchema.fields)).toEqual(
      expect.arrayContaining(['success', 'cost', 'latencyMs', 'plannedModel', 'reportedModel', 'matrixRevision', 'matrixDigest', 'planDigest', 'runId']),
    );
  });

  it('filters by role and cell, and refuses unknown filters and bad inputs', () => {
    const plan = ev.buildPlan(registry, { roles: ['economical'], cells: ['gpt-oss-20b'] });
    expect(plan.cells.map((c: Any) => c.id)).toEqual(['gpt-oss-20b']);
    expect(plan.tasks.every((t: Any) => t.role === 'economical')).toBe(true);
    expect(plan.runs.map((r: Any) => r.runId)).toEqual(['gpt-oss-20b--api-timer-cap--r1', 'gpt-oss-20b--brief-path-fallback--r1']);
    expect(() => ev.buildPlan(registry, { cells: ['gpt-oss-999b'] })).toThrow(/unknown gpt-oss-999b/);
    expect(() => ev.buildPlan(registry, { roles: ['huge'] })).toThrow(/unknown huge/);
    expect(() => ev.buildPlan(registry, { repeats: 0 })).toThrow(/repeats/);
    expect(() => ev.buildPlan(registry, { endpointPolicy: 'has space' })).toThrow(/endpoint-policy/);
  });

  it('makes no provider calls in process', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('fetch called');
    });
    try {
      ev.buildPlan(registry, { allowLossyEffort: true, endpointPolicy: 'openrouter-eval' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('imports nothing that could reach a provider', () => {
    const src = readFileSync(SCRIPT, 'utf8');
    const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(['node:crypto', 'node:fs', 'node:path', 'node:url']);
    expect(src).not.toMatch(/child_process|node:net|node:http|node:https|fetch\(/);
  });
});

describe('representative tasks', () => {
  it('cover every role, use the orchestrator effort ladder, and validate', () => {
    expect(ev.EFFORT_LEVELS).toEqual([...EFFORT_LEVELS_ALL]);
    const tasks = ev.REPRESENTATIVE_TASKS;
    expect(ev.validateTasks(tasks)).toBe(tasks);
    expect(new Set(tasks.map((t: Any) => t.role))).toEqual(new Set(['complex', 'general', 'economical']));
    for (const t of tasks) {
      expect(t.replay.base).toMatch(/^[0-9a-f]{40}$/);
      expect(t.replay.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(t.check.restore).toBe(`git checkout ${t.replay.commit} -- ${t.replay.hiddenTests.join(' ')}`);
      expect(t.check.command).toContain(`npx vitest run ${t.replay.hiddenTests.join(' ')}`);
    }
  });

  const shallow = spawnSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: ROOT, encoding: 'utf8' });
  const fullHistory = shallow.status === 0 && shallow.stdout.trim() === 'false';
  it.skipIf(!fullHistory)('replay real commits: base is the parent, and each hidden test exists at the commit', () => {
    for (const t of ev.REPRESENTATIVE_TASKS) {
      const parent = spawnSync('git', ['rev-parse', `${t.replay.commit}^`], { cwd: ROOT, encoding: 'utf8' });
      const base = spawnSync('git', ['rev-parse', t.replay.base], { cwd: ROOT, encoding: 'utf8' });
      expect(parent.stdout.trim(), t.id).toBe(base.stdout.trim());
      for (const f of t.replay.hiddenTests) expect(spawnSync('git', ['cat-file', '-e', `${t.replay.commit}:${f}`], { cwd: ROOT }).status, `${t.id} ${f}`).toBe(0);
    }
  });

  it('rejects invalid task sets with every problem listed', () => {
    const bad = [{ id: 'Bad Id', role: 'huge', effort: 'extreme', title: '', prompt: 'x', replay: { base: 'zz', commit: 'abc1234', hiddenTests: ['/abs.ts'] } }];
    let message = '';
    try {
      ev.validateTasks(bad);
    } catch (e) {
      message = (e as Error).message;
    }
    for (const part of ['.id', '.role', '.effort', '.title', '.replay.base', '.replay.hiddenTests', '.check']) expect(message).toContain(part);
    expect(() => ev.validateTasks([])).toThrow(/non-empty/);
    const dup = [ev.REPRESENTATIVE_TASKS[0], ev.REPRESENTATIVE_TASKS[0]];
    expect(() => ev.validateTasks(dup)).toThrow(/duplicate/);
  });

  it('a custom task set is covered by the plan digest', () => {
    const custom = ev.REPRESENTATIVE_TASKS.map((t: Any) => ({ ...t, prompt: `${t.prompt} ` }));
    const a = ev.buildPlan(registry);
    const b = ev.buildPlan(registry, { tasks: custom });
    expect(b.inputs.tasksDigest).not.toBe(a.inputs.tasksDigest);
    expect(b.planDigest).not.toBe(a.planDigest);
  });
});

describe('results and summary', () => {
  it('reports no live evaluation when no results are recorded', () => {
    const plan = ev.buildPlan(registry);
    const s = ev.summarize(plan, []);
    expect(s.liveEvaluation).toMatchObject({ performed: false, recordedRuns: 0, plannedRuns: plan.runs.length, statement: ev.NO_LIVE_STATEMENT });
    expect(s.cells.every((c: Any) => c.successRate === null && c.latencyMs === null && c.cost.knownUsdTotal === null && c.missing === c.planned)).toBe(true);
    expect(s.matrix.revision).toBe('coding-v1');
  });

  it('aggregates success, latency and cost per cell, keeping unknown cost unknown rather than zero', () => {
    const plan = ev.buildPlan(registry, { repeats: 3, cells: ['coding-v1.economical.claude-code'] });
    const [r1, r2, r3] = plan.runs.filter((r: Any) => r.taskId === 'api-timer-cap');
    const recs = [
      resultFor(plan, r1, { latencyMs: 100, cost: { usd: 0.2, source: 'reported' } }),
      resultFor(plan, r2, { latencyMs: 300, success: false, checkExitCode: 1, cost: { usd: null, source: 'unknown' } }),
      resultFor(plan, r3, { latencyMs: 200, cost: { usd: 0.4, source: 'route-price' }, reportedModel: null }),
    ];
    const s = ev.summarize(plan, recs);
    const cell = s.cells[0];
    expect(cell).toMatchObject({ planned: 6, recorded: 3, missing: 3, counted: 3, successes: 2, failures: 1, reportedModelUnknown: 1 });
    expect(cell.successRate).toBeCloseTo(2 / 3);
    expect(cell.latencyMs).toEqual({ median: 200, mean: 200, max: 300 });
    expect(cell.cost.knownRuns).toBe(2);
    expect(cell.cost.unknownRuns).toBe(1);
    expect(cell.cost.knownUsdTotal).toBeCloseTo(0.6);
    expect(cell.cost.meanKnownUsd).toBeCloseTo(0.3);
    expect(cell.cost.complete).toBe(false);
    expect(s.liveEvaluation.performed).toBe(true);
    expect(s.liveEvaluation.statement).toContain('3 of 6 planned runs');
    expect(s.liveEvaluation.statement).toContain('made no provider calls');
  });

  it('accepts an open-weight usage report under its API ID, and flags a different model as a discrepancy', () => {
    const plan = ev.buildPlan(registry, { cells: ['gpt-oss-120b'], endpointPolicy: 'openrouter-eval' });
    const [a, b] = plan.runs;
    const s = ev.summarize(plan, [
      resultFor(plan, a, { reportedModel: 'openai/gpt-oss-120b' }),
      resultFor(plan, b, { reportedModel: 'gpt-6.2-sol', cost: { usd: 9, source: 'reported' } }),
    ]);
    expect(s.discrepancies).toEqual([
      { runId: b.runId, cellId: 'gpt-oss-120b', plannedModel: 'openrouter/openai/gpt-oss-120b', reportedModel: 'gpt-6.2-sol', acceptedReportedModelIds: ['openrouter/openai/gpt-oss-120b', 'openai/gpt-oss-120b'] },
    ]);
    // The discrepant run is not attributed to the planned model: its cost and outcome stay out of the aggregates.
    expect(s.cells[0]).toMatchObject({ recorded: 2, counted: 1, discrepancies: 1 });
    expect(s.cells[0].cost.knownUsdTotal).toBe(0.5);
  });

  it('rejects records that do not belong to the plan or misstate a field', () => {
    const plan = ev.buildPlan(registry, { cells: ['coding-v1.general.codex'] });
    const run = plan.runs[0];
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ planDigest: 'sha256:00' }, /planDigest/],
      [{ matrixRevision: 'coding-v2' }, /matrixRevision/],
      [{ matrixDigest: 'sha256:00' }, /matrixDigest/],
      [{ runId: 'nope' }, /runId/],
      [{ plannedModel: 'gpt-6.2-astra' }, /plannedModel/],
      [{ effort: { requested: 'medium', effective: 'high' } }, /effort/],
      [{ success: 'yes' }, /success/],
      [{ success: true, checkExitCode: 1 }, /checkExitCode === 0/],
      [{ latencyMs: -1 }, /latencyMs/],
      [{ cost: { usd: 0, source: 'unknown' } }, /unknown is not zero/],
      [{ cost: { usd: null, source: 'reported' } }, /known cost/],
      [{ cost: { usd: 1, source: 'guess' } }, /cost.source/],
      [{ startedAt: 'yesterday' }, /startedAt/],
    ];
    for (const [over, re] of cases) expect(() => ev.summarize(plan, [resultFor(plan, run, over)]), JSON.stringify(over)).toThrow(re);
    expect(() => ev.summarize(plan, [resultFor(plan, run), resultFor(plan, run)])).toThrow(/duplicate/);
    expect(ev.validateResult(plan, resultFor(plan, run, { startedAt: '2026-11-28T10:00:00Z', notes: 'ok' }))).toEqual([]);
  });

  it('parses JSONL and names the bad line', () => {
    expect(ev.parseResults('{"a":1}\n\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
    expect(() => ev.parseResults('{"a":1}\nnot json\n')).toThrow(/line 2/);
  });
});

describe('CLI', () => {
  const GUARD = `
import net from 'node:net';
import cp from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync } from 'node:fs';
const deny = (what) => () => { appendFileSync(process.env.EVAL_GUARD_LOG, what + '\\n'); throw new Error('blocked ' + what); };
globalThis.fetch = deny('fetch');
net.Socket.prototype.connect = deny('net.Socket.connect');
net.connect = net.createConnection = deny('net.connect');
http.request = http.get = deny('http.request');
https.request = https.get = deny('https.request');
for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) cp[k] = deny('child_process.' + k);
syncBuiltinESMExports();
`;

  function cli(args: string[], opts: { registry?: string | null } = {}): { status: number | null; stdout: string; stderr: string; guard: string } {
    const guardFile = path.join(tmp, 'guard.mjs');
    const log = path.join(tmp, `guard-${Math.random().toString(36).slice(2)}.log`);
    writeFileSync(guardFile, GUARD);
    writeFileSync(log, '');
    const registryPath = opts.registry === undefined ? SOURCE_REGISTRY : opts.registry;
    const nodeArgs = registryPath?.endsWith('.ts') ? ['--import', 'tsx'] : [];
    // A minimal environment: only node's own directory on PATH (no claude, codex, or opencode) and no provider keys.
    const env: Record<string, string> = { PATH: path.dirname(process.execPath), HOME: tmp, EVAL_GUARD_LOG: log };
    if (registryPath) env['ORCH_EVAL_REGISTRY'] = registryPath;
    const r = spawnSync(process.execPath, [...nodeArgs, '--import', pathToFileURL(guardFile).href, SCRIPT, ...args], { cwd: ROOT, env, encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, guard: readFileSync(log, 'utf8') };
  }

  it('the no-network guard used below does catch a provider call', () => {
    const guardFile = path.join(tmp, 'guard.mjs');
    const log = path.join(tmp, 'guard-self.log');
    writeFileSync(guardFile, GUARD);
    writeFileSync(log, '');
    const probe = "try { await fetch('http://127.0.0.1:9/') } catch {} try { (await import('node:child_process')).spawnSync('claude') } catch {}";
    spawnSync(process.execPath, ['--import', pathToFileURL(guardFile).href, '--input-type=module', '-e', probe], { env: { PATH: '', EVAL_GUARD_LOG: log }, encoding: 'utf8' });
    expect(readFileSync(log, 'utf8')).toBe('fetch\nchild_process.spawnSync\n');
  });

  it('the default command is a dry-run plan; two runs write identical bytes without any provider call', () => {
    const a = path.join(tmp, 'a.json');
    const b = path.join(tmp, 'b.json');
    const r1 = cli(['--out', a]);
    const r2 = cli(['plan', '--out', b]);
    expect(r1.status, r1.stderr).toBe(0);
    expect(r2.status, r2.stderr).toBe(0);
    expect(r1.guard).toBe('');
    expect(r2.guard).toBe('');
    expect(readFileSync(a, 'utf8')).toBe(readFileSync(b, 'utf8'));
    const plan = JSON.parse(readFileSync(a, 'utf8'));
    expect(plan.planDigest).toBe(ev.buildPlan(registry).planDigest);
    expect(r1.stderr).toContain('No live evaluation was performed');
    expect(r1.stdout).toBe('');
  });

  it('passes options through and prints to stdout by default', () => {
    const r = cli(['--role', 'complex', '--repeats', '2', '--endpoint-policy', 'openrouter-eval', '--allow-lossy-effort']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.guard).toBe('');
    const plan = JSON.parse(r.stdout);
    expect(plan.planDigest).toBe(ev.buildPlan(registry, { roles: ['complex'], repeats: 2, endpointPolicy: 'openrouter-eval', allowLossyEffort: true }).planDigest);
  });

  it('summarizes recorded results against a plan file', () => {
    const planFile = path.join(tmp, 'p.json');
    expect(cli(['--cell', 'coding-v1.complex.claude-code', '--out', planFile]).status).toBe(0);
    const plan = JSON.parse(readFileSync(planFile, 'utf8'));
    const resultsFile = path.join(tmp, 'r.jsonl');
    writeFileSync(resultsFile, `${JSON.stringify(resultFor(plan, plan.runs[0]))}\n`);
    const r = cli(['summarize', '--plan', planFile, '--results', resultsFile]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.guard).toBe('');
    expect(JSON.parse(r.stdout).cells[0]).toMatchObject({ cellId: 'coding-v1.complex.claude-code', recorded: 1, successes: 1 });
  });

  it('has no live mode and refuses unknown commands and options', () => {
    const run = cli(['run', '--live']);
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/never runs a provider/);
    expect(run.guard).toBe('');
    expect(cli(['--live']).stderr).toMatch(/unknown option --live/);
    expect(cli(['--repeats']).stderr).toMatch(/needs a value/);
    expect(cli(['--help']).stdout).toContain('dry run');
  });

  it('names the build step when the registry is missing', () => {
    const r = cli([], { registry: path.join(tmp, 'missing/coding-v1.js') });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/run npm run build first/);
  });

  it.skipIf(!existsSync(DIST_REGISTRY))('the documented build path (dist) gives the same plan as the source registry', () => {
    const r = cli([], { registry: null });
    expect(r.status, r.stderr).toBe(0);
    expect(r.guard).toBe('');
    expect(JSON.parse(r.stdout).planDigest).toBe(ev.buildPlan(registry).planDigest);
  });
});

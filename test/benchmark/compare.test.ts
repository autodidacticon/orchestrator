/**
 * GH-252: the matched-pair comparison, offline. Fake arm drivers write the fixture's held variants into each arm's own
 * repository (as an agent would) and report usage; the real runner materializes, enforces deadline and budget, and
 * grades with the real held acceptance command after execution. No model call, no network.
 * See specs/benchmark-comparison and specs/benchmark-fixture.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteStore } from '../../src/state/sqlite.js';
import type { Launch } from '../../src/state/store.js';
import { orchestratedPrompt, priceTokens, singlePrompt, withCost, workerParts } from './arms.js';
import { aggregateUsage, type Arm, budgetStatus, judgePair, type PairRecord, summarize, type UsagePart } from './compare.js';
import { type ArmContext, type ArmDriver, type ArmRun, loadFixtureModule, readPairs, runComparison } from './runner.js';

const ROOT = path.resolve(__dirname, '../..');
const SLOW = 180_000;
let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'bench-compare-test-'));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const tok = (input: number, output: number): Extract<UsagePart, { known: true }> => ({ role: 'worker', id: `w${input}`, known: true, tokens: { input, output } });

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** What an agent does in the arm's repository: write a variant's src files and commit them to main. */
async function writeVariant(ctx: ArmContext, variant: string | undefined): Promise<void> {
  if (!variant) return;
  const fx = await loadFixtureModule();
  fx.applyVariant('ledger-roundtrip', variant, ctx.workspace);
  git(ctx.workspace, 'add', '-A');
  git(ctx.workspace, '-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', `fake ${ctx.arm} work`);
}

interface FakeSpec {
  variant?: string;
  parts?: (ctx: ArmContext) => UsagePart[];
  /** Usage steps reported one by one; the driver stops when the runner aborts. */
  steps?: number[];
  hang?: 'honor' | 'ignore';
  throws?: string;
  observed?: ArmRun['observed'];
  error?: string;
}

function fake(arm: Arm, spec: FakeSpec): ArmDriver & { seen: ArmContext[] } {
  const seen: ArmContext[] = [];
  return {
    arm,
    seen,
    async run(ctx) {
      seen.push(ctx);
      ctx.agentStarted();
      if (spec.throws) throw new Error(spec.throws);
      await writeVariant(ctx, spec.variant);
      let parts: UsagePart[] = spec.parts ? spec.parts(ctx) : [{ role: arm === 'single' ? 'agent' : 'coordinator', id: arm, known: true, tokens: { input: 1000, output: 200 } }];
      if (spec.steps) {
        let used = 0;
        for (const s of spec.steps) {
          if (ctx.signal.aborted) break;
          used += s;
          parts = [{ role: 'agent', id: arm, known: true, tokens: { input: used, output: 0 } }];
          ctx.reportUsage(parts);
          await new Promise((r) => setTimeout(r, 5));
        }
      }
      if (spec.hang) {
        await new Promise<void>((resolve) => {
          if (spec.hang === 'honor') ctx.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }
      return { parts, interventions: { count: 0, items: [] }, observed: spec.observed ?? [], evidence: { fake: true }, ...(spec.error ? { error: spec.error } : {}) };
    },
  };
}

const BASE = { model: 'm-1', effort: 'low', budget: { tokens: 10_000 }, deadlineMs: 60_000, repeats: 1 };

async function compare(name: string, drivers: Partial<Record<Arm, ArmDriver>>, over: Partial<typeof BASE> & { stopGraceMs?: number } = {}) {
  const outDir = path.join(tmp, name);
  return runComparison({ ...BASE, ...over, drivers, outDir, runId: name });
}

describe('accounting and budget (pure)', () => {
  it('sums coordinator and every worker, and an unknown part makes the arm unknown, never zero', () => {
    const coord: UsagePart = { role: 'coordinator', id: 'c', known: true, tokens: { input: 100, output: 10 }, costUsd: 0.1 };
    const known = aggregateUsage([coord, { ...tok(50, 5), costUsd: 0.05 }]);
    expect(known).toMatchObject({ state: 'known', tokens: 165, unknown: [] });
    expect(known.costUsd).toBeCloseTo(0.15);
    const unknown = aggregateUsage([coord, { role: 'worker', id: 'A/l1', known: false, reason: 'launch ended recorded no usage' }]);
    expect(unknown.state).toBe('unknown');
    expect(unknown.tokens).toBe(110);
    expect(unknown.costUsd).toBeUndefined();
    expect(unknown.unknown[0]).toMatch(/worker A\/l1/);
    expect(aggregateUsage([]).state).toBe('unknown');
    expect(budgetStatus(unknown, { tokens: 1000, costUsd: 0.01 }, false)).toMatchObject({ exhausted: true, overshoot: true, undetermined: true });
  });

  it('marks exhaustion and overshoot separately', () => {
    const at = budgetStatus(aggregateUsage([tok(90, 10)]), { tokens: 100 }, true);
    expect(at).toMatchObject({ exhausted: true, overshoot: false });
    const over = budgetStatus(aggregateUsage([tok(150, 10)]), { tokens: 100 }, true);
    expect(over).toMatchObject({ exhausted: true, overshoot: true, overshootTokens: 60 });
    expect(budgetStatus(aggregateUsage([tok(10, 1)]), { tokens: 100 }, false)).toMatchObject({ exhausted: false, overshoot: false });
    expect(budgetStatus(aggregateUsage([{ ...tok(10, 1), costUsd: 2 }]), { tokens: 100, costUsd: 1 }, false)).toMatchObject({ overshoot: true });
  });

  it('prices every part with one formula', () => {
    expect(priceTokens({ input: 1_000_000, cachedInput: 500_000, output: 100_000 }, { input: 2, cachedInput: 0.5, output: 10 })).toBeCloseTo(1 + 0.25 + 1);
    const [p] = withCost([tok(1_000_000, 0)], { input: 3, output: 0 });
    expect(p).toMatchObject({ costUsd: 3 });
  });

  it('gives both arms the same requirements verbatim', () => {
    const ctx = { workspace: '/w', requirements: 'REQ TEXT\n', model: 'm', effort: 'low' };
    expect(singlePrompt(ctx)).toContain('REQ TEXT\n');
    expect(orchestratedPrompt(ctx, '/g.json')).toContain('REQ TEXT\n');
  });
});

describe('matched pairs (fake drivers, real fixture and held check)', () => {
  it('full success: identical inputs in separate clean repositories, both pass hidden acceptance', async () => {
    const s = fake('single', { variant: 'reference' });
    const o = fake('orchestrated', {
      variant: 'reference',
      parts: () => [
        { role: 'coordinator', id: 'coordinator', known: true, tokens: { input: 2000, output: 300 } },
        { role: 'worker', id: 'A/l1', known: true, tokens: { input: 1500, output: 400 } },
        { role: 'worker', id: 'B/l1', known: true, tokens: { input: 1600, output: 500 } },
      ],
    });
    const { pairs, summary, file } = await compare('full', { single: s, orchestrated: o });
    const p = pairs[0]!;
    expect(p.valid, p.invalidReasons.join('; ')).toBe(true);
    const [sr, or] = [p.arms.single!, p.arms.orchestrated!];
    expect(sr.inputs).toEqual(or.inputs);
    expect(sr.inputs.startCommit).toBe(JSON.parse(readFileSync(path.join(ROOT, 'test/fixtures/benchmark/ledger-roundtrip/fixture.json'), 'utf8')).pinned.commit);
    expect(sr.inputs.hiddenCheck.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(sr.workspace).not.toBe(or.workspace);
    // Each driver saw a clean repository with the same requirements, and only the orchestrated arm got a graph.
    expect(s.seen[0]!.requirements).toBe(o.seen[0]!.requirements);
    expect(s.seen[0]!.graph).toBeUndefined();
    expect(o.seen[0]!.graph).toBeDefined();
    // Coordinator and every worker are charged to the orchestrated arm.
    expect(or.usage).toMatchObject({ state: 'known', tokens: 2300 + 1900 + 2100 });
    expect(sr.usage.tokens).toBe(1200);
    for (const r of [sr, or]) {
      expect(r).toMatchObject({ outcome: 'completed', grade: 'passed', interventions: { count: 0 } });
      expect(r.acceptance).toMatchObject({ code: 0, ok: true, publicOk: true, hiddenFailed: 0 });
      expect(r.acceptance!.source).toMatchObject({ rev: 'main' });
      expect(r.wallMs).toBeGreaterThanOrEqual(0);
    }
    expect(summary.comparison).toMatchObject({ pairs: 1, passed: { single: 1, orchestrated: 1 }, onlySinglePassed: 0, onlyOrchestratedPassed: 0 });
    expect(readPairs(file)).toHaveLength(1);
    expect(existsSync(path.join(tmp, 'full', 'summary.json'))).toBe(true);
  }, SLOW);

  it('component-only success: every public check passes, the held integration check fails', async () => {
    const { pairs, summary } = await compare('component', { single: fake('single', { variant: 'reference' }), orchestrated: fake('orchestrated', { variant: 'mismatch' }) });
    const or = pairs[0]!.arms.orchestrated!;
    expect(or.grade).toBe('componentOnly');
    expect(or.acceptance).toMatchObject({ code: 1, ok: false, publicOk: true });
    expect(or.acceptance!.hiddenFailed).toBeGreaterThan(0);
    expect(pairs[0]!.valid).toBe(true);
    expect(summary.comparison).toMatchObject({ onlySinglePassed: 1, passed: { single: 1, orchestrated: 0 } });
    expect(summary.arms.orchestrated).toMatchObject({ componentOnly: 1, passed: 0 });
  }, SLOW);

  it('a stub left in place fails public checks too (failed, not componentOnly)', async () => {
    const { pairs } = await compare('partial', { single: fake('single', { variant: 'partial' }) });
    expect(pairs[0]!.arms.single!.grade).toBe('failed');
    // A single-arm run is recorded but cannot back a claim.
    expect(pairs[0]!.valid).toBe(false);
    expect(pairs[0]!.invalidReasons).toContain('orchestrated arm missing from the pair');
  }, SLOW);

  it('exhaustion: the runner stops an arm at the budget; exact exhaustion stays valid, overshoot is marked and excluded', async () => {
    const exact = await compare('exhaust-exact', {
      single: fake('single', { variant: 'reference', steps: [4000, 4000, 2000, 5000] }),
      orchestrated: fake('orchestrated', { variant: 'reference' }),
    });
    const ex = exact.pairs[0]!.arms.single!;
    expect(ex).toMatchObject({ outcome: 'exhausted', budget: { exhausted: true, overshoot: false, usedTokens: 10_000 } });
    expect(ex.evidence['abort']).toBe('budget');
    expect(exact.pairs[0]!.valid, exact.pairs[0]!.invalidReasons.join('; ')).toBe(true);
    expect(exact.summary.arms.single).toMatchObject({ exhausted: 1 });

    const over = await compare('exhaust-over', {
      single: fake('single', { steps: [6000, 7000, 9000] }),
      orchestrated: fake('orchestrated', { variant: 'reference' }),
    });
    const ov = over.pairs[0]!.arms.single!;
    expect(ov).toMatchObject({ outcome: 'exhausted', grade: 'failed', budget: { exhausted: true, overshoot: true, overshootTokens: 3000 } });
    expect(over.pairs[0]!.valid).toBe(false);
    expect(over.pairs[0]!.invalidReasons.join('\n')).toMatch(/single: budget overshoot of 3000 tokens/);
    expect(over.summary).toMatchObject({ validPairs: 0, comparison: null, noClaim: expect.stringMatching(/no claim/) });
  }, SLOW);

  it('missing accounting: a worker without usage makes the arm unknown and the pair invalid', async () => {
    const { pairs, summary } = await compare('missing', {
      single: fake('single', { variant: 'reference' }),
      orchestrated: fake('orchestrated', {
        variant: 'reference',
        parts: () => [
          { role: 'coordinator', id: 'coordinator', known: true, tokens: { input: 100, output: 10 } },
          { role: 'worker', id: 'A/l1', known: false, reason: 'launch ended (exitedWithoutReport) recorded no usage' },
        ],
      }),
    });
    const or = pairs[0]!.arms.orchestrated!;
    expect(or.usage).toMatchObject({ state: 'unknown', tokens: 110 });
    expect(or.budget.undetermined).toBe(true);
    expect(or.grade).toBe('passed');
    expect(pairs[0]!.valid).toBe(false);
    expect(pairs[0]!.invalidReasons.join('\n')).toMatch(/orchestrated: usage unknown \(worker A\/l1/);
    expect(summary).toMatchObject({ comparison: null, excluded: [{ repeat: 1 }] });
    expect(summary.arms.orchestrated).toMatchObject({ unknownUsage: 1, passed: 1 });
  }, SLOW);

  it('reads every launch of a real store: one without usage is unknown, and questions are counted', () => {
    const home = path.join(tmp, 'orch-home');
    const dir = path.join(home, 'runs', 'r1');
    mkdirSync(dir, { recursive: true });
    const store = new SqliteStore(path.join(dir, 'store.sqlite'));
    const launch = (id: string, task: string, extra: Partial<Launch>): Launch => ({ launchId: id, taskId: task, attempt: 1, launchNo: 1, status: 'ended', token: `t-${id}`, branch: `b-${id}`, worktree: `/w/${id}`, baseSha: 'x', graphRev: 'g', createdAt: 1, runner: 'codex', model: 'm-1', effort: 'low', ...extra });
    try {
      store.createLaunch(launch('l1', 'A', { tokens: { input: 300, output: 30, cachedInput: 100 }, usageSource: 'codex' }));
      store.createLaunch(launch('l2', 'B', { endReason: 'exitedWithoutReport' }));
      store.createLaunch(launch('l3', 'B', { status: 'live', model: 'm-2' }));
      store.createLaunch(launch('l4', 'A', { endReason: 'superseded', tokens: { input: 50, output: 10, cachedInput: 30 }, usageSource: 'codex' }));
      store.appendEvent({ kind: 'agent.block', taskId: 'B', launchId: 'l3', payload: { seq: 1, question: 'q' } }, 2);
    } finally {
      store.close();
    }
    const w = workerParts(home);
    expect(w.parts).toHaveLength(4);
    expect(workerParts(home)).toEqual(w);
    expect(w.parts.map(p => p.id).sort()).toEqual(['A/l1', 'A/l4', 'B/l2', 'B/l3']);
    expect(w.parts[0]).toMatchObject({ known: true, tokens: { input: 300, output: 30 }, model: 'm-1' });
    expect(w.parts[1]).toMatchObject({ known: false, reason: expect.stringMatching(/ended \(exitedWithoutReport\) recorded no usage/) });
    expect(w.parts[2]).toMatchObject({ known: false, reason: expect.stringMatching(/live/), model: 'm-2' });
    expect(w.questions).toBe(1);
    expect(aggregateUsage(w.parts)).toMatchObject({ state: 'unknown', tokens: 390 });
  });

  it('records errors and timeouts as outcomes with evidence', async () => {
    const { pairs } = await compare('timeout', {
      single: fake('single', { hang: 'honor' }),
      orchestrated: fake('orchestrated', { throws: 'codex plugin add failed: boom' }),
    }, { deadlineMs: 300 });
    const [sr, or] = [pairs[0]!.arms.single!, pairs[0]!.arms.orchestrated!];
    expect(sr).toMatchObject({ outcome: 'timeout', grade: 'failed', evidence: { abort: 'timeout' } });
    expect(or).toMatchObject({ outcome: 'error', reason: 'codex plugin add failed: boom', evidence: { error: 'codex plugin add failed: boom' } });
    expect(or.usage.state).toBe('unknown');
    expect(pairs[0]!.valid).toBe(false);

    const stuck = await compare('stuck', { single: fake('single', { hang: 'ignore' }), orchestrated: fake('orchestrated', { error: 'coordinator codex exec exited 1' }) }, { deadlineMs: 200, stopGraceMs: 200 });
    expect(stuck.pairs[0]!.arms.single).toMatchObject({ outcome: 'error', reason: expect.stringMatching(/did not stop within 200 ms of the timeout abort/) });
    expect(stuck.pairs[0]!.arms.orchestrated).toMatchObject({ outcome: 'error', reason: 'coordinator codex exec exited 1' });
  }, SLOW);

  it('a pair whose arms ran another model or got other inputs is invalid', async () => {
    const { pairs } = await compare('model', {
      single: fake('single', { variant: 'reference' }),
      orchestrated: fake('orchestrated', { variant: 'reference', observed: [{ role: 'worker', id: 'A/l1', model: 'other-model', effort: 'low' }] }),
    });
    expect(pairs[0]!.valid).toBe(false);
    expect(pairs[0]!.invalidReasons.join('\n')).toMatch(/worker A\/l1 ran model other-model, not m-1/);
    const a = pairs[0]!.arms.single!;
    const b: typeof a = { ...pairs[0]!.arms.orchestrated!, inputs: { ...pairs[0]!.arms.orchestrated!.inputs, budget: { tokens: 1 } }, observed: [] };
    expect(judgePair({ single: a, orchestrated: b }).invalidReasons.join('\n')).toMatch(/inputs differ: budget/);
    expect(judgePair({ single: a, orchestrated: { ...b, inputs: a.inputs, workspace: a.workspace } }).invalidReasons).toContain('both arms used the same repository');
  }, SLOW);

  it('summarizes repeats per arm and compares over valid pairs only', () => {
    const mk = (repeat: number, valid: boolean, sPass: boolean, oPass: boolean): PairRecord => {
      const arm = (a: Arm, pass: boolean) => ({ arm: a, grade: pass ? 'passed' : 'failed', outcome: 'completed', usage: aggregateUsage([tok(100 * repeat, 0)]), budget: budgetStatus(aggregateUsage([tok(1, 0)]), { tokens: 10 }, false), wallMs: 10 * repeat, interventions: { count: 0, items: [] } }) as never;
      return { schema: 'orchestrator.benchmark.pair/v1', runId: 'x', repeat, startedAt: '', arms: { single: arm('single', sPass), orchestrated: arm('orchestrated', oPass) }, valid, invalidReasons: valid ? [] : ['usage unknown'] };
    };
    const s = summarize('x', [mk(1, true, true, false), mk(2, true, false, true), mk(3, false, false, true), mk(4, true, true, true)]);
    expect(s).toMatchObject({ pairs: 4, validPairs: 3, excluded: [{ repeat: 3 }] });
    expect(s.comparison).toMatchObject({ pairs: 3, passed: { single: 2, orchestrated: 2 }, onlySinglePassed: 1, onlyOrchestratedPassed: 1, medianTokens: { single: 200, orchestrated: 200 } });
    expect(s.arms.orchestrated).toMatchObject({ runs: 4, passed: 3 });
  });
});

describe('bench:compare command', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', path.join(ROOT, 'test/benchmark/cli.ts'), ...args], { cwd: ROOT, encoding: 'utf8' });
  it('refuses to start real arms without --live', () => {
    const r = run('run', '--model', 'm', '--effort', 'low', '--budget-tokens', '10', '--deadline-ms', '10');
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/pass --live to opt in/);
  }, SLOW);
  it('summarizes a pairs file', () => {
    const file = path.join(tmp, 'full', 'pairs.jsonl');
    if (!existsSync(file)) return;
    const r = run('summarize', file);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ schema: 'orchestrator.benchmark.summary/v1', pairs: 1 });
  }, SLOW);
});

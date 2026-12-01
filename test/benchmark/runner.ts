/**
 * GH-252: run matched pairs of the benchmark fixture (docs/benchmark-compare.md).
 *
 * For each repeat, both arms get their own freshly materialized repository (scripts/benchmark-fixture.mjs materialize,
 * outside this checkout), the same requirements, model, effort, aggregate budget and deadline. An arm driver
 * (arms.ts, or a fake in the offline test) executes the arm and reports usage as it sees it. The runner stops the arm
 * at the deadline (`timeout`) or once its known aggregate usage reaches the budget (`exhausted`), records a driver
 * failure as `error`, and only after the arm has stopped grades it with the held acceptance command
 * (`accept <ws> --rev main`). Every pair is appended to `pairs.jsonl`, whatever happened, and the summary to
 * `summary.json`.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  aggregateUsage,
  type Acceptance,
  type Arm,
  type ArmInputs,
  type ArmRecord,
  budgetStatus,
  type Budget,
  type ExecOutcome,
  gradeOf,
  judgePair,
  PAIR_SCHEMA,
  type PairRecord,
  summarize,
  type Summary,
  type UsagePart,
} from './compare.js';

export const CHECKOUT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FIXTURE_SCRIPT = path.join(CHECKOUT_ROOT, 'scripts', 'benchmark-fixture.mjs');

/** What a driver is given for one arm of one repeat. */
export interface ArmContext {
  arm: Arm;
  repeat: number;
  /** The arm's own repository, materialized from the fixture (clean, one commit on `main`). */
  workspace: string;
  /** A directory private to this arm, outside the workspace, for configuration, homes and logs. */
  scratch: string;
  /** A directory under the comparison's output directory for the arm's session logs; kept after the workspaces go. */
  logDir: string;
  /** The text of REQUIREMENTS.md, identical for both arms. */
  requirements: string;
  /** The orchestrated arm's task graph (verbatim sections of the requirements). */
  graph?: unknown;
  taskCheckCommands?: Record<string, string>;
  model: string;
  effort: string;
  budget: Budget;
  deadlineAt: number;
  /** Aborted at the deadline or when the budget is reached; `signal.reason` is `timeout` or `budget`. */
  signal: AbortSignal;
  /** Report the usage seen so far (all parts, replacing the earlier report); the runner enforces the budget on it. */
  reportUsage(parts: UsagePart[]): void;
  /** Mark when the agent itself started (after installation and setup). */
  agentStarted(): void;
}

/** What a driver returns once its arm has stopped (also after an abort). */
export interface ArmRun {
  parts: UsagePart[];
  observed?: ArmRecord['observed'];
  interventions?: ArmRecord['interventions'];
  questions?: number;
  evidence?: Record<string, unknown>;
  /** The driver's own judgement that execution failed (the agent exited non-zero, the run never finished). */
  error?: string;
}

export interface ArmDriver {
  arm: Arm;
  evaluationImage?: string;
  run(ctx: ArmContext): Promise<ArmRun>;
}

export interface CompareOptions {
  runId?: string;
  model: string;
  effort: string;
  budget: Budget;
  deadlineMs: number;
  repeats: number;
  drivers: Partial<Record<Arm, ArmDriver>>;
  outDir: string;
  /** Where workspaces are materialized; default a fresh directory under the system tmpdir. */
  workRoot?: string;
  /** Keep the workspaces after grading (default: removed). */
  keep?: boolean;
  /** How long a driver may take to stop after an abort before the arm is an error. */
  stopGraceMs?: number;
  fixture?: string;
  log?: (line: string) => void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type FixtureModule = any;
let fixtureModule: Promise<FixtureModule> | undefined;
export function loadFixtureModule(): Promise<FixtureModule> {
  fixtureModule ??= import(pathToFileURL(FIXTURE_SCRIPT).href);
  return fixtureModule;
}

/** The identity of the held check: sha256 of the acceptance module, with the fixture's pinned starting commit. */
export async function hiddenCheckIdentity(fixture?: string): Promise<ArmInputs['hiddenCheck']> {
  const fx = await loadFixtureModule();
  const { dir, manifest } = fx.loadManifest(fixture);
  return { sha256: createHash('sha256').update(readFileSync(path.join(dir, manifest.acceptance))).digest('hex'), pinnedCommit: manifest.pinned.commit };
}

/** Run the held acceptance command on `rev` of the workspace, in a child process, after the arm has stopped. */
export function runAccept(workspace: string, rev = 'main', fixture?: string, image?: string): Acceptance {
  const args = [FIXTURE_SCRIPT, 'accept', workspace, '--rev', rev, ...(fixture ? ['--fixture', fixture] : []), ...(image ? ['--evaluation-image', image] : [])];
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 });
  const code = r.status ?? 2;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let out: any;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    return { code: 2, ok: false, publicOk: false, hiddenPassed: 0, hiddenFailed: 0, error: `accept printed no JSON (exit ${code}${r.signal ? `, ${r.signal}` : ''}): ${(r.stderr || r.error?.message || '').slice(-600)}` };
  }
  if (code === 2 || out.error) return { code: 2, ok: false, publicOk: false, hiddenPassed: 0, hiddenFailed: 0, error: String(out.error ?? 'accept failed') };
  const failures = (out.hidden?.checks ?? []).filter((c: { ok: boolean }) => !c.ok).map((c: { name: string }) => c.name);
  return {
    code,
    ok: Boolean(out.ok),
    publicOk: Boolean(out.public?.ok),
    hiddenPassed: Number(out.hidden?.passed ?? 0),
    hiddenFailed: Number(out.hidden?.failed ?? 0),
    source: out.source,
    missing: out.missing,
    ...(failures.length ? { failures } : {}),
  };
}

/** Run one arm: materialize, execute under deadline and budget, then grade. Never throws. */
export async function runArm(o: CompareOptions, driver: ArmDriver, repeat: number, root: string, hiddenCheck: ArmInputs['hiddenCheck'], variant?: 'single' | 'oneWorker' | 'twoWorkers'): Promise<ArmRecord> {
  const fx = await loadFixtureModule();
  const arm = driver.arm;
  const base = path.join(root, `r${repeat}-${variant ?? arm}`);
  const workspace = path.join(base, 'repo');
  const scratch = path.join(base, 'scratch');
  mkdirSync(scratch, { recursive: true });
  const logDir = path.join(o.outDir, `r${repeat}-${variant ?? arm}`);
  mkdirSync(logDir, { recursive: true });
  const m = fx.materialize({ name: o.fixture, dest: workspace, arm, grouped: variant === 'oneWorker' });
  const inputs: ArmInputs = {
    fixture: m.fixture,
    startCommit: m.commit,
    startTree: m.tree,
    requirementsSha256: m.requirementsSha256,
    model: o.model,
    effort: o.effort,
    budget: o.budget,
    hiddenCheck,
    deadlineMs: o.deadlineMs,
  };
  const ac = new AbortController();
  let parts: UsagePart[] = [];
  let stoppedForBudget = false;
  const t0 = Date.now();
  let agentAt: number | undefined;
  const deadlineAt = t0 + o.deadlineMs;
  const timer = setTimeout(() => ac.abort('timeout'), o.deadlineMs);
  timer.unref?.();
  const ctx: ArmContext = {
    arm, repeat, workspace: m.dest, scratch: realpathSync(scratch), logDir, requirements: m.requirements, ...(m.graph ? { graph: m.graph, taskCheckCommands: m.taskCheckCommands } : {}),
    model: o.model, effort: o.effort, budget: o.budget, deadlineAt, signal: ac.signal,
    reportUsage(p) {
      parts = p;
      const u = aggregateUsage(p);
      const overCost = o.budget.costUsd !== undefined && u.costUsd !== undefined && u.costUsd >= o.budget.costUsd;
      if (!ac.signal.aborted && (u.tokens >= o.budget.tokens || overCost)) {
        stoppedForBudget = true;
        ac.abort('budget');
      }
    },
    agentStarted() {
      agentAt ??= Date.now();
    },
  };
  let run: ArmRun | undefined;
  let thrown: string | undefined;
  const grace = o.stopGraceMs ?? 60_000;
  try {
    const p = driver.run(ctx);
    p.catch(() => undefined);
    // After an abort the driver gets `grace` to stop and hand back what it saw.
    const stall = new Promise<'stall'>((resolve) => {
      const onAbort = () => setTimeout(() => resolve('stall'), grace).unref?.();
      if (ac.signal.aborted) onAbort();
      else ac.signal.addEventListener('abort', onAbort, { once: true });
    });
    const r = await Promise.race([p, stall]);
    if (r === 'stall') thrown = `driver did not stop within ${grace} ms of the ${String(ac.signal.reason)} abort`;
    else run = r;
  } catch (err) {
    thrown = err instanceof Error ? err.message : String(err);
  } finally {
    clearTimeout(timer);
  }
  const end = Date.now();
  if (run) parts = run.parts;
  const usage = aggregateUsage(parts);
  const budget = budgetStatus(usage, o.budget, stoppedForBudget);
  let outcome: ExecOutcome;
  let reason: string;
  if (thrown) [outcome, reason] = ['error', thrown];
  else if (stoppedForBudget) [outcome, reason] = ['exhausted', `stopped at ${usage.tokens} of ${o.budget.tokens} budgeted tokens`];
  else if (ac.signal.reason === 'timeout') [outcome, reason] = ['timeout', `deadline of ${o.deadlineMs} ms passed`];
  else if (run?.error) [outcome, reason] = ['error', run.error];
  else [outcome, reason] = ['completed', 'the arm finished'];
  if (outcome !== 'exhausted' && budget.exhausted && outcome === 'completed') reason += ` (its usage reached the budget: ${usage.tokens} of ${o.budget.tokens} tokens)`;
  // Graded only after execution: the held check never runs while an agent of the arm can still act.
  const acceptance = runAccept(m.dest, 'main', o.fixture, driver.evaluationImage);
  // An arm that never reached its agent spent all its time in setup.
  const start = agentAt ?? end;
  return {
    arm,
    inputs,
    workspace: m.dest,
    outcome,
    reason,
    wallMs: end - start,
    setupMs: start - t0,
    usage,
    budget,
    acceptance,
    grade: gradeOf(acceptance),
    interventions: run?.interventions ?? { count: null, items: ['the driver reported no intervention count'] },
    questions: run?.questions ?? 0,
    observed: run?.observed ?? [],
    evidence: { ...(variant ? { variant, graph: m.graph ?? null, expectedWorkers: Object.keys(m.taskCheckCommands ?? {}).length } : {}), ...(run?.evidence ?? {}), ...(thrown ? { error: thrown } : {}), abort: ac.signal.aborted ? String(ac.signal.reason) : null },
  };
}

/** Run `repeats` matched pairs; append each to `<outDir>/pairs.jsonl` and write `<outDir>/summary.json`. */
export async function runComparison(o: CompareOptions): Promise<{ file: string; pairs: PairRecord[]; summary: Summary }> {
  const runId = o.runId ?? `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
  mkdirSync(o.outDir, { recursive: true });
  const file = path.join(o.outDir, 'pairs.jsonl');
  const root = o.workRoot ?? mkdtempSync(path.join(tmpdir(), 'orch-bench-compare-'));
  const hiddenCheck = await hiddenCheckIdentity(o.fixture);
  const pairs: PairRecord[] = [];
  const log = o.log ?? (() => undefined);
  try {
    for (let repeat = 1; repeat <= o.repeats; repeat++) {
      const startedAt = new Date().toISOString();
      const arms: PairRecord['arms'] = {};
      for (const a of ['single', 'orchestrated'] as const) {
        const d = o.drivers[a];
        if (!d) continue;
        log(`repeat ${repeat}: ${a} arm starting`);
        try {
          arms[a] = await runArm(o, d, repeat, root, hiddenCheck);
        } catch (err) {
          log(`repeat ${repeat}: ${a} arm harness error: ${String(err)}`);
          // A harness failure before the arm could run (materialize): recorded, never dropped.
          arms[a] = harnessErrorRecord(a, o, hiddenCheck, err);
        }
        const r = arms[a]!;
        log(`repeat ${repeat}: ${a} ${r.outcome} grade=${r.grade} tokens=${r.usage.state === 'known' ? r.usage.tokens : `unknown(>=${r.usage.tokens})`} wall=${r.wallMs}ms`);
      }
      const pair: PairRecord = { schema: PAIR_SCHEMA, runId, repeat, startedAt, arms, ...judgePair(arms) };
      appendFileSync(file, `${JSON.stringify(pair)}\n`);
      pairs.push(pair);
    }
  } finally {
    if (!o.keep && !o.workRoot) rmSync(root, { recursive: true, force: true });
  }
  const summary = summarize(runId, pairs);
  writeFileSync(path.join(o.outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  return { file, pairs, summary };
}

export function harnessErrorRecord(arm: Arm, o: CompareOptions, hiddenCheck: ArmInputs['hiddenCheck'], err: unknown): ArmRecord {
  const usage = aggregateUsage([]);
  return {
    arm,
    inputs: { fixture: o.fixture ?? 'ledger-roundtrip', startCommit: '', startTree: '', requirementsSha256: '', model: o.model, effort: o.effort, budget: o.budget, hiddenCheck, deadlineMs: o.deadlineMs },
    workspace: '',
    outcome: 'error',
    reason: `harness error: ${err instanceof Error ? err.message : String(err)}`,
    wallMs: 0,
    setupMs: 0,
    usage,
    budget: budgetStatus(usage, o.budget, false),
    grade: 'ungraded',
    interventions: { count: null, items: [] },
    questions: 0,
    observed: [],
    evidence: { error: String(err) },
  };
}

export function readPairs(file: string): PairRecord[] {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as PairRecord);
}

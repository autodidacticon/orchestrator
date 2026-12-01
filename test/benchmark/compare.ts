/**
 * GH-252: the pure core of the matched-pair comparison of an orchestrated arm and a single-agent arm on the benchmark
 * fixture (docs/benchmark-compare.md). No process, no network: the runner (runner.ts) and the arm drivers (arms.ts)
 * produce the inputs, this module accounts usage, judges the budget, checks that a pair is matched and summarizes.
 *
 * Tokens are counted one way for every arm and every agent: `input + output` as the agent CLI reports them (cached input
 * is part of input, reasoning output part of output). A part whose usage is not known makes its arm's usage unknown,
 * never zero.
 */

export const PAIR_SCHEMA = 'orchestrator.benchmark.pair/v1';
export const SUMMARY_SCHEMA = 'orchestrator.benchmark.summary/v1';
export type Arm = 'single' | 'orchestrated';
export const ARM_NAMES: readonly Arm[] = ['single', 'orchestrated'];

export interface Budget {
  /** The aggregate token budget of one arm: every agent the arm runs, coordinator and workers alike. */
  tokens: number;
  /** An optional aggregate cost budget in USD; judged only when the arm's cost is known. */
  costUsd?: number;
}

export interface Tokens {
  input: number;
  cachedInput?: number;
  output: number;
  reasoningOutput?: number;
}

/** One agent's usage within an arm: the single agent, the coordinator, or one worker launch. */
export type UsagePart = {
  role: 'agent' | 'coordinator' | 'worker';
  /** The launch id of a worker part; the session label otherwise. */
  id: string;
  model?: string;
  effort?: string;
} & ({ known: true; tokens: Tokens; costUsd?: number } | { known: false; reason: string });

export interface ArmUsage {
  /** `known` only when every part is known. */
  state: 'known' | 'unknown';
  /** The sum over the known parts (a lower bound when `state` is unknown). */
  tokens: number;
  /** The sum of the parts' costs; absent when any part has no cost. */
  costUsd?: number;
  parts: UsagePart[];
  /** Why the usage is unknown: one line per unknown part. */
  unknown: string[];
}

export function totalTokens(t: Tokens): number {
  return t.input + t.output;
}

export function aggregateUsage(parts: UsagePart[]): ArmUsage {
  let tokens = 0;
  let cost: number | undefined = 0;
  const unknown: string[] = [];
  for (const p of parts) {
    if (!p.known) {
      unknown.push(`${p.role} ${p.id}: ${p.reason}`);
      cost = undefined;
      continue;
    }
    tokens += totalTokens(p.tokens);
    if (cost !== undefined && p.costUsd !== undefined) cost += p.costUsd;
    else cost = undefined;
  }
  if (parts.length === 0) unknown.push('no usage was recorded for any agent of the arm');
  return { state: unknown.length ? 'unknown' : 'known', tokens, ...(cost !== undefined && parts.length ? { costUsd: cost } : {}), parts, unknown };
}

export interface BudgetStatus {
  limitTokens: number;
  limitCostUsd?: number;
  usedTokens: number;
  usedCostUsd?: number;
  /** The arm reached its budget: it was stopped for it, or its final usage is at or over the limit. */
  exhausted: boolean;
  /** The final usage is over the limit (the stop is observed after the fact, so a stopped arm may overshoot). */
  overshoot: boolean;
  overshootTokens?: number;
  /** The usage is unknown, so neither exhaustion nor overshoot can be ruled out. */
  undetermined: boolean;
}

export function budgetStatus(usage: ArmUsage, budget: Budget, stoppedForBudget: boolean): BudgetStatus {
  const overTokens = usage.tokens - budget.tokens;
  // A partial total can prove that the budget is spent while a worker's cost is still unknown.
  const knownCost = usage.costUsd ?? usage.parts.reduce((sum, p) => sum + (p.known ? p.costUsd ?? 0 : 0), 0);
  const overCost = budget.costUsd === undefined ? undefined : knownCost - budget.costUsd;
  const overshoot = overTokens > 0 || (overCost !== undefined && overCost > 0);
  return {
    limitTokens: budget.tokens,
    ...(budget.costUsd !== undefined ? { limitCostUsd: budget.costUsd } : {}),
    usedTokens: usage.tokens,
    ...(usage.costUsd !== undefined ? { usedCostUsd: usage.costUsd } : {}),
    exhausted: stoppedForBudget || overTokens >= 0 || (overCost !== undefined && overCost >= 0),
    overshoot,
    ...(overTokens > 0 ? { overshootTokens: overTokens } : {}),
    undetermined: usage.state === 'unknown',
  };
}

/** What the held acceptance command said about an arm's result (scripts/benchmark-fixture.mjs accept). */
export interface Acceptance {
  /** The command's exit code: 0 pass, 1 fail, 2 harness error. */
  code: number;
  ok: boolean;
  /** Every public check passed. */
  publicOk: boolean;
  hiddenPassed: number;
  hiddenFailed: number;
  /** The rev judged and the commit it named. */
  source?: unknown;
  missing?: string[];
  /** Failed hidden checks' names, for the evidence. */
  failures?: string[];
  error?: string;
}

/**
 * The grade of an arm: `passed` (hidden acceptance passed), `componentOnly` (every public, per-component check passed
 * but the held integration check failed), `failed`, or `ungraded` (the acceptance command could not run).
 */
export type Grade = 'passed' | 'componentOnly' | 'failed' | 'ungraded';

export function gradeOf(a: Acceptance | undefined): Grade {
  if (!a || a.code === 2) return 'ungraded';
  if (a.ok) return 'passed';
  return a.publicOk ? 'componentOnly' : 'failed';
}

/** How the arm's execution ended, before grading. */
export type ExecOutcome = 'completed' | 'exhausted' | 'timeout' | 'error';

/** Identity of what an arm was given; equal across the arms of a matched pair. */
export interface ArmInputs {
  fixture: string;
  startCommit: string;
  startTree: string;
  requirementsSha256: string;
  model: string;
  effort: string;
  budget: Budget;
  /** sha256 of the held acceptance module, with the fixture pin. */
  hiddenCheck: { sha256: string; pinnedCommit: string };
  deadlineMs: number;
}

export interface ArmRecord {
  arm: Arm;
  inputs: ArmInputs;
  /** The arm's own repository (separate from the other arm's). */
  workspace: string;
  outcome: ExecOutcome;
  reason: string;
  /** From the agent's start to its exit (orchestrated: the coordinator's start to the run's end), in ms. */
  wallMs: number;
  /** Installation and setup before the agent started, in ms (not part of wallMs). */
  setupMs: number;
  usage: ArmUsage;
  budget: BudgetStatus;
  acceptance?: Acceptance;
  grade: Grade;
  /** Human interventions during the arm: a count, or unknown. Answers a coordinator gives are not human. */
  interventions: { count: number | null; items: string[] };
  /** Questions agents asked during the arm (orchestrated: `agent.block` events). */
  questions: number;
  /** The model and effort each agent actually ran with, where observable. */
  observed: Array<{ role: UsagePart['role']; id: string; model?: string; effort?: string }>;
  /** Pointers and excerpts for the outcome: log tails, event counts, the accept output, the error. */
  evidence: Record<string, unknown>;
}

export interface PairRecord {
  schema: typeof PAIR_SCHEMA;
  runId: string;
  repeat: number;
  startedAt: string;
  arms: Partial<Record<Arm, ArmRecord>>;
  /** Whether the pair may support a claim that one arm did better. */
  valid: boolean;
  invalidReasons: string[];
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Why an arm record cannot back a comparison on its own. */
export function armProblems(r: ArmRecord): string[] {
  const out: string[] = [];
  if (r.outcome === 'error') out.push(`${r.arm}: execution error: ${r.reason}`);
  if (r.usage.state === 'unknown') out.push(`${r.arm}: usage unknown (${r.usage.unknown.join('; ')})`);
  if (r.budget.overshoot) out.push(`${r.arm}: budget overshoot ${r.budget.overshootTokens ? `of ${r.budget.overshootTokens} tokens` : 'of the cost limit'}`);
  if (r.grade === 'ungraded') out.push(`${r.arm}: hidden acceptance could not be graded${r.acceptance?.error ? `: ${r.acceptance.error}` : ''}`);
  for (const o of r.observed) {
    if (o.model !== undefined && o.model !== r.inputs.model) out.push(`${r.arm}: ${o.role} ${o.id} ran model ${o.model}, not ${r.inputs.model}`);
    if (o.effort !== undefined && o.effort !== r.inputs.effort) out.push(`${r.arm}: ${o.role} ${o.id} ran effort ${o.effort}, not ${r.inputs.effort}`);
  }
  return out;
}

/** Check a pair: both arms present, identical inputs, separate repositories, and each arm's record sound. */
export function judgePair(arms: Partial<Record<Arm, ArmRecord>>): { valid: boolean; invalidReasons: string[] } {
  const reasons: string[] = [];
  const s = arms.single;
  const o = arms.orchestrated;
  if (!s) reasons.push('single arm missing from the pair');
  if (!o) reasons.push('orchestrated arm missing from the pair');
  if (s && o) {
    for (const k of Object.keys(s.inputs) as Array<keyof ArmInputs>) {
      if (!same(s.inputs[k], o.inputs[k])) reasons.push(`inputs differ: ${k} (${JSON.stringify(s.inputs[k])} vs ${JSON.stringify(o.inputs[k])})`);
    }
    if (s.workspace === o.workspace) reasons.push('both arms used the same repository');
  }
  for (const r of [s, o]) if (r) reasons.push(...armProblems(r));
  return { valid: reasons.length === 0, invalidReasons: reasons };
}

export interface ArmStats {
  arm: Arm;
  runs: number;
  passed: number;
  componentOnly: number;
  failed: number;
  ungraded: number;
  exhausted: number;
  timeouts: number;
  errors: number;
  unknownUsage: number;
  overshoots: number;
  /** Medians over the arm's records with known usage (tokens, cost) or all records (wall time). */
  medianWallMs?: number;
  medianTokens?: number;
  medianCostUsd?: number;
  interventions: number | null;
}

function median(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const v = [...xs].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1]! + v[m]!) / 2;
}

function stats(arm: Arm, records: ArmRecord[]): ArmStats {
  const known = records.filter((r) => r.usage.state === 'known');
  const costs = known.map((r) => r.usage.costUsd).filter((c): c is number => c !== undefined);
  const iv = records.map((r) => r.interventions.count);
  const n = (f: (r: ArmRecord) => boolean) => records.filter(f).length;
  return {
    arm,
    runs: records.length,
    passed: n((r) => r.grade === 'passed'),
    componentOnly: n((r) => r.grade === 'componentOnly'),
    failed: n((r) => r.grade === 'failed'),
    ungraded: n((r) => r.grade === 'ungraded'),
    exhausted: n((r) => r.budget.exhausted),
    timeouts: n((r) => r.outcome === 'timeout'),
    errors: n((r) => r.outcome === 'error'),
    unknownUsage: n((r) => r.usage.state === 'unknown'),
    overshoots: n((r) => r.budget.overshoot),
    ...(records.length ? { medianWallMs: median(records.map((r) => r.wallMs)) } : {}),
    ...(known.length ? { medianTokens: median(known.map((r) => r.usage.tokens)) } : {}),
    ...(costs.length === known.length && costs.length ? { medianCostUsd: median(costs) } : {}),
    interventions: iv.some((c) => c === null) ? null : iv.reduce<number>((a, c) => a + (c ?? 0), 0),
  };
}

export interface Summary {
  schema: typeof SUMMARY_SCHEMA;
  runId: string;
  pairs: number;
  validPairs: number;
  excluded: Array<{ repeat: number; reasons: string[] }>;
  /** Per arm, over every record (valid or not): what happened. */
  arms: Partial<Record<Arm, ArmStats>>;
  /**
   * The comparison, over valid pairs only. `null` with `noClaim` when no valid pair remains: then nothing may be
   * claimed about either arm's advantage.
   */
  comparison: null | {
    pairs: number;
    /** Hidden acceptance passes per arm over the valid pairs. */
    passed: Record<Arm, number>;
    /** Pairs where only one arm passed hidden acceptance. */
    onlySinglePassed: number;
    onlyOrchestratedPassed: number;
    medianTokens: Record<Arm, number | undefined>;
    medianWallMs: Record<Arm, number | undefined>;
  };
  noClaim?: string;
}

export function summarize(runId: string, pairs: PairRecord[]): Summary {
  const arms: Summary['arms'] = {};
  for (const a of ARM_NAMES) {
    const rs = pairs.map((p) => p.arms[a]).filter((r): r is ArmRecord => Boolean(r));
    if (rs.length) arms[a] = stats(a, rs);
  }
  const valid = pairs.filter((p) => p.valid);
  const excluded = pairs.filter((p) => !p.valid).map((p) => ({ repeat: p.repeat, reasons: p.invalidReasons }));
  const base: Summary = { schema: SUMMARY_SCHEMA, runId, pairs: pairs.length, validPairs: valid.length, excluded, arms, comparison: null };
  if (!valid.length) return { ...base, noClaim: 'no valid matched pair: no claim of an advantage can be made' };
  const of = (a: Arm) => valid.map((p) => p.arms[a]!);
  const pass = (r: ArmRecord) => r.grade === 'passed';
  return {
    ...base,
    comparison: {
      pairs: valid.length,
      passed: { single: of('single').filter(pass).length, orchestrated: of('orchestrated').filter(pass).length },
      onlySinglePassed: valid.filter((p) => pass(p.arms.single!) && !pass(p.arms.orchestrated!)).length,
      onlyOrchestratedPassed: valid.filter((p) => !pass(p.arms.single!) && pass(p.arms.orchestrated!)).length,
      medianTokens: { single: median(of('single').map((r) => r.usage.tokens)), orchestrated: median(of('orchestrated').map((r) => r.usage.tokens)) },
      medianWallMs: { single: median(of('single').map((r) => r.wallMs)), orchestrated: median(of('orchestrated').map((r) => r.wallMs)) },
    },
  };
}

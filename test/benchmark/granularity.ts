// Opt-in matched comparison of the two task graphs. The ordinary single arm is run once per repeat as a reference.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { armProblems, type ArmRecord, type UsagePart } from './compare.js';
import { harnessErrorRecord, hiddenCheckIdentity, runArm, type CompareOptions } from './runner.js';

const variants = ['single', 'oneWorker', 'twoWorkers'] as const;
type Variant = typeof variants[number];
type Arms = Record<Variant, ArmRecord>;
type Launch = {
  id: string; taskId: string; status: string; reportKind?: string; verification: Array<{ status: string }>;
  agentMs: number | null; setupMs: number | null; launchNo: number;
};
const launchesOf = (r: ArmRecord): Launch[] => (r.evidence.launches as Launch[] | undefined) ?? [];
const pluginOf = (r: ArmRecord) => r.evidence.plugin as { id: string; revision: unknown } | undefined;

function metered(p: UsagePart) {
  return p.known && [p.tokens.input, p.tokens.cachedInput, p.tokens.output].every((n) => Number.isSafeInteger(n) && n! >= 0)
    && p.tokens.cachedInput! <= p.tokens.input;
}

function tokenCounts(parts: UsagePart[]) {
  if (!parts.length || !parts.every(metered)) return null;
  const counts = { cachedInput: 0, otherInput: 0, output: 0, total: 0 };
  for (const p of parts) if (p.known) {
    counts.cachedInput += p.tokens.cachedInput!;
    counts.otherInput += p.tokens.input - p.tokens.cachedInput!;
    counts.output += p.tokens.output;
    counts.total += p.tokens.input + p.tokens.output;
  }
  return counts;
}

function armMetrics(r: ArmRecord) {
  const workers = r.usage.parts.filter((p) => p.role === 'worker');
  const launches = launchesOf(r);
  return {
    agentMs: r.wallMs, setupMs: r.setupMs, accepted: r.grade === 'passed',
    tokens: tokenCounts(r.usage.parts), workerTokens: tokenCounts(workers),
    coordinatorTokens: tokenCounts(r.usage.parts.filter((p) => p.role === 'coordinator')),
    workerAgentMs: launches.every((l) => l.agentMs != null) ? launches.reduce((sum, l) => sum + l.agentMs!, 0) : null,
    workerSetupMs: launches.every((l) => l.setupMs != null) ? launches.reduce((sum, l) => sum + l.setupMs!, 0) : null,
    retries: launches.filter((l) => l.launchNo > 1).length,
    launches: launches.map((l) => ({
      id: l.id, taskId: l.taskId, agentMs: l.agentMs, setupMs: l.setupMs, retry: l.launchNo > 1,
      published: l.verification.some((v) => v.status === 'published'),
      tokens: tokenCounts(workers.filter((p) => p.id === l.id)),
    })),
  };
}

function workerProblems(r: ArmRecord, expected: string[]) {
  const issues = armProblems(r);
  const launches = launchesOf(r);
  const workers = r.usage.parts.filter((p) => p.role === 'worker');
  const coordinators = r.usage.parts.filter((p) => p.role === 'coordinator');
  if (r.outcome !== 'completed' || r.grade !== 'passed' || !r.acceptance?.ok || !r.acceptance.publicOk || r.acceptance.hiddenPassed < 1 || r.acceptance.hiddenFailed !== 0)
    issues.push('delivery did not complete and pass assembled public and hidden checks');
  if (coordinators.length !== 1 || workers.length + 1 !== r.usage.parts.length || !r.usage.parts.every(metered))
    issues.push('missing or incomplete coordinator and worker token counts');
  if (workers.length !== launches.length || new Set(workers.map((p) => p.id)).size !== workers.length ||
      new Set(launches.map((l) => l.id)).size !== launches.length ||
      launches.some((l) => !workers.some((p) => p.id === l.id) || !expected.includes(l.taskId) || !['ended', 'revoked'].includes(l.status)))
    issues.push('worker usage and terminal launch inventory differ');
  for (const id of expected) {
    if (!launches.some((l) => l.taskId === id && l.reportKind === 'submit' && l.verification.some((v) => v.status === 'published')))
      issues.push('no verified and published submission for ' + id);
  }
  return issues;
}

export function judgeGranularity(arms: Arms) {
  const { oneWorker: one, twoWorkers: two } = arms;
  const reasons = [
    ...workerProblems(one, ['AB']).map((s) => 'oneWorker: ' + s),
    ...workerProblems(two, ['A', 'B']).map((s) => 'twoWorkers: ' + s),
  ];
  if (JSON.stringify(one.inputs) !== JSON.stringify(two.inputs)) reasons.push('orchestrated inputs differ');
  if (!one.workspace || !two.workspace || one.workspace === two.workspace) reasons.push('orchestrated workspaces are missing or shared');
  const a = pluginOf(one);
  const b = pluginOf(two);
  if (!a?.id || !a.revision || a.id !== b?.id || JSON.stringify(a.revision) !== JSON.stringify(b.revision))
    reasons.push('installed plugin identity or revision missing or different');
  const metrics = { single: armMetrics(arms.single), oneWorker: armMetrics(one), twoWorkers: armMetrics(two) };
  const delta = reasons.length ? null : {
    workerTokens: metrics.twoWorkers.workerTokens!.total - metrics.oneWorker.workerTokens!.total,
    agentMs: two.wallMs - one.wallMs,
    setupMs: two.setupMs - one.setupMs,
  };
  return { valid: !reasons.length, reasons, metrics, twoMinusOne: delta };
}

export async function runGranularity(o: CompareOptions) {
  if (!Number.isSafeInteger(o.repeats) || o.repeats < 1) throw new Error('granularity comparison requires a positive integer repeat count');
  if (o.budget.tokens !== 3_000_000 || o.deadlineMs !== 1_500_000)
    throw new Error('granularity comparison requires --budget-tokens 3000000 --deadline-ms 1500000');
  if (!o.drivers.single || !o.drivers.orchestrated) throw new Error('granularity comparison requires both drivers');
  const root = o.workRoot ?? mkdtempSync(path.join(tmpdir(), 'orch-bench-granularity-'));
  const hidden = await hiddenCheckIdentity(o.fixture);
  mkdirSync(o.outDir, { recursive: true });
  const file = path.join(o.outDir, 'triplets.jsonl');
  const comparisons = [];
  try {
    for (let repeat = 1; repeat <= o.repeats; repeat++) {
      const arms = {} as Arms;
      // Alternate worker order across repeats to reduce systematic order effects.
      const order = repeat % 2 ? variants : (['single', 'twoWorkers', 'oneWorker'] as const);
      for (const variant of order) {
        const driver = variant === 'single' ? o.drivers.single : o.drivers.orchestrated;
        o.log?.(`repeat ${repeat} ${variant} starting: ${path.join(root, 'r' + repeat + '-' + variant)}`);
        try {
          arms[variant] = await runArm(o, driver, repeat, root, hidden, variant);
        } catch (err) {
          arms[variant] = harnessErrorRecord(driver.arm, o, hidden, err);
        }
      }
      const comparison = judgeGranularity(arms);
      appendFileSync(file, JSON.stringify({ schema: 'orchestrator.benchmark.granularity/v1', runId: o.runId,
        repeat, repeats: o.repeats, arms, ...comparison }) + '\n');
      comparisons.push({ repeat, ...comparison });
    }
  } finally {
    if (!o.keep && !o.workRoot) rmSync(root, { recursive: true, force: true });
  }
  const valid = comparisons.flatMap((r) => r.twoMinusOne ? [r.twoMinusOne] : []);
  const summary = {
    runId: o.runId, repeats: o.repeats, validRepeats: valid.length, comparisons,
    meanTwoMinusOne: valid.length ? {
      workerTokens: valid.reduce((s, r) => s + r.workerTokens, 0) / valid.length,
      agentMs: valid.reduce((s, r) => s + r.agentMs, 0) / valid.length,
      setupMs: valid.reduce((s, r) => s + r.setupMs, 0) / valid.length,
    } : null,
  };
  writeFileSync(path.join(o.outDir, 'granularity-summary.json'), JSON.stringify(summary, null, 2) + '\n');
  return { file, summary };
}

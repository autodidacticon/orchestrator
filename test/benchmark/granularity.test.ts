import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { makeSlice } from '../slice/harness.js';
import { aggregateUsage, budgetStatus, type ArmRecord, type UsagePart } from './compare.js';
import { judgeGranularity, runGranularity } from './granularity.js';
import { loadFixtureModule, runAccept, type ArmDriver } from './runner.js';

it('verifies both components before publishing the grouped report and grading the milestone', async () => {
  const fx = await loadFixtureModule();
  const dir = mkdtempSync(path.join(tmpdir(), 'grouped-ledger-'));
  const repo = path.join(dir, 'repo');
  const m = fx.materialize({ dest: repo, arm: 'orchestrated', grouped: true });
  expect(m.graph.nodes.map((n: { id: string }) => n.id)).toEqual(['AB', 'IT']);
  expect(m.graph.nodes[1].deps).toEqual(['AB']);
  expect(m.graph.nodes[0].scope).toEqual(['src/export.mjs', 'src/import.mjs']);
  const split = fx.taskGraph().nodes;
  expect(m.graph.nodes[0].acceptanceCriteria).toEqual([...split[0].acceptanceCriteria, ...split[1].acceptanceCriteria]);
  const h = await makeSlice({ dir, repo, graph: JSON.stringify(m.graph), realVerifier: true, listen: false,
    config: { taskCheckCommands: m.taskCheckCommands, runner: { mode: 'pull', claude: { commit: 'daemon' } } } });
  try {
    await h.orch.tick();
    expect((await h.orch.claim({ workerId: 'w', taskId: 'AB' })).status).toBe(200);
    const launch = h.launchOf('AB');
    fx.applyVariant(undefined, 'partial', launch.worktree);
    expect(spawnSync(m.taskCheckCommands.AB, { cwd: launch.worktree, shell: true }).status).toBe(1);
    fx.applyVariant(undefined, 'reference', launch.worktree);
    const { acceptanceCriteria } = JSON.parse(readFileSync(path.join(launch.worktree, '.orchestrator/brief.json'), 'utf8'));
    const response = await h.orch.agentCall(launch.launchId, launch.token, 'report', { kind: 'submit', seq: 1, summary: 'Implemented AB',
      acceptance: acceptanceCriteria.map((criterion: string) => ({ criterion, evidence: 'fixture reference' })) });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    await h.waitFor(() => h.orch.entry('IT').status.kind === 'done');
    expect(h.store.listJobs({ taskId: 'AB' })).toMatchObject([{ status: 'published' }]);
    expect(runAccept(repo, 'main')).toMatchObject({ ok: true, publicOk: true, hiddenFailed: 0, hiddenPassed: 12 });
  } finally {
    await h.cleanup();
  }
}, 60_000);

function record(tasks: string[]): ArmRecord {
  const budget = { tokens: 3_000_000 };
  const parts: UsagePart[] = tasks.length ? [{ role: 'coordinator', id: 'c', known: true, tokens: { input: 8, cachedInput: 3, output: 2 } }] : [];
  const launches = tasks.map((taskId) => {
    const id = taskId + '/l1';
    parts.push({ id, role: 'worker', known: true, tokens: { input: 75, cachedInput: 50, output: 5 } });
    return { id, taskId, launchNo: 1, reportKind: 'submit', status: 'ended', verification: [{ status: 'published' }] };
  });
  const usage = aggregateUsage(parts);
  return { arm: tasks.length ? 'orchestrated' : 'single', inputs: { fixture: 'ledger', startCommit: 'c', startTree: 't',
    requirementsSha256: 'r', model: 'm', effort: 'low', budget, hiddenCheck: { sha256: 'h', pinnedCommit: 'c' }, deadlineMs: 1_500_000 },
    workspace: 'w' + tasks.length, outcome: 'completed', reason: 'finished', grade: 'passed', wallMs: 30 / (tasks.length || 1), setupMs: 2,
    acceptance: { ok: true, code: 0, publicOk: true, hiddenPassed: 12, hiddenFailed: 0 }, usage, budget: budgetStatus(usage, budget, false),
    interventions: { count: 0, items: [] }, questions: 0, observed: [], evidence: { launches, plugin: { id: 'p', revision: 'r' } } };
}

it('compares fully metered deliveries and rejects missing roles, cache counts, publications and mismatched pins', () => {
  const arms = { single: record([]), oneWorker: record(['AB']), twoWorkers: record(['A', 'B']) };
  const r = judgeGranularity(arms);
  expect(r).toMatchObject({ valid: true, twoMinusOne: { workerTokens: 80, agentMs: -15, setupMs: 0 },
    metrics: { twoWorkers: { tokens: { cachedInput: 103, otherInput: 55, output: 12, total: 170 } } } });
  for (const invalidate of [
    (r: ArmRecord) => { r.usage.parts.shift(); },
    (r: ArmRecord) => { r.usage.parts.pop(); },
    (r: ArmRecord) => { const p = r.usage.parts[0]!; if (p.known) delete p.tokens.cachedInput; },
    (r: ArmRecord) => { (r.evidence.launches as { verification: unknown[] }[])[0]!.verification = []; },
    (r: ArmRecord) => { r.evidence.plugin = { id: 'p', revision: 'other' }; },
    (r: ArmRecord) => { r.inputs.startTree = 'other'; },
    (r: ArmRecord) => { r.grade = 'componentOnly'; },
  ]) {
    const bad = structuredClone(arms);
    invalidate(bad.twoWorkers);
    expect(judgeGranularity(bad)).toMatchObject({ valid: false, twoMinusOne: null });
  }
});


it('runs a single reference and both graphs through the same materializer and grader', async () => {
  const outDir = mkdtempSync(path.join(tmpdir(), 'granularity-replay-'));
  const fx = await loadFixtureModule();
  const driver = (arm: ArmDriver['arm']): ArmDriver => ({ arm, async run(ctx) {
    ctx.agentStarted();
    const tasks = Object.keys(ctx.taskCheckCommands ?? {});
    const simulated = record(tasks);
    fx.applyVariant(undefined, 'reference', ctx.workspace);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: ctx.workspace });
    git('add', 'src');
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'Implement both components');
    const parts: UsagePart[] = arm === 'single'
      ? [{ role: 'agent', id: 'single', known: true, tokens: { input: 40, cachedInput: 20, output: 3 } }]
      : simulated.usage.parts;
    return { parts, evidence: simulated.evidence };
  } });
  try {
    const { file, summary } = await runGranularity({ runId: 'scripted', model: 'm', effort: 'low',
      budget: { tokens: 3_000_000 }, deadlineMs: 1_500_000, repeats: 1, outDir,
      drivers: { single: driver('single'), orchestrated: driver('orchestrated') } });
    expect(summary.validRepeats).toBe(1);
    const { arms, twoMinusOne } = JSON.parse(readFileSync(file, 'utf8'));
    expect(twoMinusOne.workerTokens).toBe(80);
    expect(arms.single.usage.tokens).toBe(43);
    expect(arms.oneWorker.evidence.expectedWorkers).toBe(1);
    expect(arms.twoWorkers.evidence.expectedWorkers).toBe(2);
    expect(arms.single.inputs).toEqual(arms.oneWorker.inputs);
    expect(arms.oneWorker.inputs).toEqual(arms.twoWorkers.inputs);
    expect(new Set(Object.values<ArmRecord>(arms).map((r) => r.workspace)).size).toBe(3);
    for (const r of Object.values<ArmRecord>(arms)) expect(r.acceptance).toMatchObject({ publicOk: true, hiddenPassed: 12, hiddenFailed: 0 });
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}, 60_000);

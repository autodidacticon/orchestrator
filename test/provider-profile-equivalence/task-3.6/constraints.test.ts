/**
 * provider-profile-equivalence task 3.6: negotiation preserves the launch's execution constraints and its scheduling
 * accounting (pull-runner delta "Translation preserves execution constraints"; design §"Binding" and §"Constraints").
 *
 * - A remote launch is never bound to a target whose runner commits as the daemon: the remote push/seal contract needs
 *   an agent commit. The named claim, the unnamed claim and the preview all name `remoteNeedsAgentCommit`, nothing is
 *   written, and an exact remote claim still takes the launch. Nothing is weakened to make the target fit.
 * - A target authorized for agent commit binds a remote launch with the agent policy and a remote-shaped answer.
 * - A target whose runner's commit policy changes while the binding is pending is rolled back (`constraintsChanged`),
 *   in the settle pass and, when the change lands mid-promotion, by the bind transaction's recheck.
 * - A successful binding keeps launch id, task, branch, base, attempt, launch number, token and the task's lease; the
 *   task keeps its scope reservation, one capacity slot, and its dependants wait for it as before.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { composeBrief } from '../../../src/brief/compose.js';
import type { ConfigInput } from '../../../src/config.js';
import { executionConstraintRefusal } from '../../../src/launch/negotiation.js';
import type { Launch } from '../../../src/state/store.js';
import { makeHarness, type Harness } from '../../loop/harness.js';

type Json = Record<string, unknown>;

const KEY = 'k'.repeat(24);
const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
const codexEntry = (model: string) => ({ runner: 'codex', author: 'openai', model, effortControl: { kind: 'levels', levels: [...ALL, 'ultra'] } });
const CODEX_PROFILE: Json = { protocol: 1, runner: 'codex', inventory: [codexEntry('gpt-6.2-astra'), codexEntry('gpt-6.2-sol'), codexEntry('gpt-6-luna')] };
const POLICY: Json = {
  mode: 'pull-equivalent',
  allowedTargets: [
    { runner: 'claude-code', provider: 'anthropic' },
    { runner: 'codex', provider: 'openai' },
  ],
  allowLossyEffort: true,
};
const task = (id: string, extra = ''): string => `  - { id: ${id}, deps: [], description: d, acceptanceCriteria: [a], model: claude-opus-5-5, effort: high${extra} }\n`;
const ONE = `nodes:\n${task('T1')}`;
/** A submit's evidence for the one criterion every task here has. */
const EVIDENCE = { acceptance: [{ criterion: 'a', evidence: 'done' }] };
const REMOTE = { apiBaseUrl: 'http://orch.example:7070', runner: { access: 'remote' } } as const;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A run with its first tasks admitted and parked: pull mode with the policy on, plus `config`. */
async function parked(config: ConfigInput = {}, graph = ONE): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-ppe-3-6-'));
  dirs.push(dir);
  const h = makeHarness({
    graph,
    dir,
    config: {
      leaseTtlMs: 60_000,
      ...config,
      runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never, ...(config.runner ?? {}) },
      health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 },
      budgets: { maxLaunchMs: 0, maxRunCostUsd: 0 },
    },
  });
  await h.orch.tick();
  writeBriefs(h);
  return h;
}

/** The source brief a prepared local worktree holds (the fake workspace writes none). */
function writeBriefs(h: Harness): void {
  for (const l of h.store.listLaunches({ status: 'claimable' })) {
    if (!l.worktree) continue;
    const dir = path.join(l.worktree, '.orchestrator');
    mkdirSync(dir, { recursive: true });
    const { markdown, json } = composeBrief(h.orch.briefInput(l), { fallbackPath: path.join(dir, 'report.json') });
    writeFileSync(path.join(dir, 'brief.json'), JSON.stringify(json, null, 2));
    writeFileSync(path.join(dir, 'brief.md'), markdown);
  }
}

const launchesOf = (h: Harness, taskId: string): Launch[] => [...h.store.listLaunches({ taskId })].sort((a, b) => a.launchNo - b.launchNo);
const latest = (h: Harness, taskId = 'T1'): Launch => launchesOf(h, taskId).at(-1)!;
const events = (h: Harness, kind: string, taskId = 'T1') => h.store.listEvents({ taskId, kind });
const negotiate = (h: Harness, opts: { workerId?: string; taskId?: string; access?: 'local' | 'remote' } = {}) =>
  h.orch.claim({ workerId: opts.workerId ?? 'codex-1', ...(opts.taskId ? { taskId: opts.taskId } : {}), ...(opts.access ? { access: opts.access } : {}), negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } });
const preview = (h: Harness, access: 'local' | 'remote' = 'local') => h.orch.previewClaims({ workerId: 'codex-1', access, executionProfile: CODEX_PROFILE });

/** What a binding must keep: everything but the runner, model, effort and commit policy it fixes. */
function kept(h: Harness, l: Launch, taskId = 'T1') {
  const e = h.orch.entry(taskId);
  return { launchId: l.launchId, taskId: l.taskId, branch: l.branch, baseSha: l.baseSha, attempt: l.attempt, launchNo: l.launchNo, token: l.token, worktree: l.worktree, access: l.access, graphRev: l.graphRev, leaseLaunch: e.lease?.launchId, attempts: e.attempts, status: e.status.kind };
}

describe('executionConstraintRefusal', () => {
  const daemon = { runner: 'codex', commitPolicy: 'daemon' } as const;
  const agent = { runner: 'codex', commitPolicy: 'agent' } as const;

  it('refuses a remote launch for a daemon-commit target and names the commit key', () => {
    const r = executionConstraintRefusal({ launchAccess: 'remote', target: daemon });
    expect(r?.reason).toBe('remoteNeedsAgentCommit');
    expect(r?.detail).toContain('runner.codex.commit');
    expect(executionConstraintRefusal({ launchAccess: 'remote', target: { runner: 'claude-code', commitPolicy: 'daemon' } })?.detail).toContain('runner.claude.commit');
  });

  it('accepts an agent-commit target remotely and either policy locally', () => {
    expect(executionConstraintRefusal({ launchAccess: 'remote', workerAccess: 'remote', target: agent })).toBeUndefined();
    expect(executionConstraintRefusal({ launchAccess: 'local', workerAccess: 'local', target: daemon })).toBeUndefined();
    expect(executionConstraintRefusal({ launchAccess: 'local', target: agent })).toBeUndefined();
  });

  it('refuses an access mismatch first, then a commit policy the runner is no longer authorized for', () => {
    expect(executionConstraintRefusal({ launchAccess: 'local', workerAccess: 'remote', target: agent })?.reason).toBe('accessMismatch');
    expect(executionConstraintRefusal({ launchAccess: 'remote', workerAccess: 'local', target: daemon })?.reason).toBe('accessMismatch');
    expect(executionConstraintRefusal({ launchAccess: 'local', target: agent, authorizedCommitPolicy: 'daemon' })?.reason).toBe('commitPolicyChanged');
    expect(executionConstraintRefusal({ launchAccess: 'remote', target: agent, authorizedCommitPolicy: 'agent' })).toBeUndefined();
  });
});

describe('a remote launch and a daemon-commit target', () => {
  it('is refused by the named and unnamed claim and named by the preview, writing nothing', async () => {
    // Codex under its default workspace-write sandbox commits as the daemon.
    const h = await parked(REMOTE as ConfigInput);
    const before = latest(h);
    expect(before).toMatchObject({ access: 'remote', worktree: '', status: 'claimable', portable: true, runner: 'claude-code' });
    expect(h.orch.commitPolicyFor('codex')).toBe('daemon');

    const named = await negotiate(h, { access: 'remote', taskId: 'T1' });
    expect(named.status).toBe(409);
    expect(named.body).toMatchObject({ code: 'ineligible', reason: 'remoteNeedsAgentCommit' });
    expect(String(named.body['detail'])).toContain('runner.codex.commit');

    const unnamed = await negotiate(h, { access: 'remote' });
    expect(unnamed.status).toBe(404);
    expect(unnamed.body).toMatchObject({ code: 'nothingEligible' });
    expect(unnamed.body['incompatible']).toEqual([expect.objectContaining({ taskId: 'T1', reason: 'remoteNeedsAgentCommit' })]);

    const p = preview(h, 'remote');
    expect(p.status).toBe(200);
    expect(p.body['eligible']).toEqual([]);
    expect(p.body['incompatible']).toEqual([expect.objectContaining({ taskId: 'T1', reason: 'remoteNeedsAgentCommit' })]);
    expect(p.body['counts']).toMatchObject({ claimable: 0, preparing: 0 });

    // Nothing was written: no reservation, no event, the row unchanged.
    expect(latest(h)).toEqual(before);
    expect(events(h, 'launch.bindingReserved')).toHaveLength(0);
    await h.orch.tick();
    expect(latest(h)).toEqual(before);

    // The exact remote claim of a worker running the source profile is untouched.
    const exact = await h.orch.claim({ workerId: 'claude-r', access: 'remote' });
    expect(exact.status).toBe(200);
    expect(exact.body).toMatchObject({ access: 'remote', launchId: before.launchId, runner: 'claude-code', commitPolicy: 'agent', branch: before.branch, baseSha: before.baseSha });
    expect(exact.body).not.toHaveProperty('worktree');
    expect(h.orch.config.runner.codex.commit).toBeUndefined();
  });

  it('a task still being prepared counts as work coming only for a worker that could bind it', async () => {
    // A remote launch is prepared synchronously, so the state between its row and its brief is set on the row here:
    // the preview counts it as preparing for a worker the resolver binds it to, and the run's access rules decide.
    const counts = async (config: ConfigInput) => {
      const h = await parked(config);
      const l = latest(h);
      h.store.updateLaunch(l.launchId, { status: 'preparing' });
      return preview(h, 'remote').body['counts'];
    };
    expect(await counts(REMOTE as ConfigInput)).toMatchObject({ claimable: 0, preparing: 0 });
    expect(await counts({ ...REMOTE, runner: { access: 'remote', codex: { commit: 'agent' } } } as ConfigInput)).toMatchObject({ claimable: 0, preparing: 1 });
  });
});

describe('a remote launch and an agent-commit target', () => {
  it('binds with the agent policy, keeps the launch and answers remote-shaped', async () => {
    const h = await parked({ ...REMOTE, runner: { access: 'remote', codex: { commit: 'agent' } } } as ConfigInput);
    const before = latest(h);
    const k = kept(h, before);
    expect(h.orch.commitPolicyFor('codex')).toBe('agent');
    const p = preview(h, 'remote');
    expect(p.body['eligible']).toEqual([expect.objectContaining({ taskId: 'T1', claim: 'negotiated', effective: expect.objectContaining({ runner: 'codex', commitPolicy: 'agent' }) })]);

    expect((await negotiate(h, { access: 'remote', taskId: 'T1' })).status).toBe(202);
    // Reserved: still parked, same launch, same task lease.
    expect(kept(h, latest(h))).toEqual(k);
    await h.orch.tick();
    const bound = latest(h);
    expect(bound).toMatchObject({ status: 'live', runner: 'codex', commitPolicy: 'agent', access: 'remote', worktree: '', binding: { state: 'bound', access: 'remote', target: { runner: 'codex', commitPolicy: 'agent' } } });
    expect(kept(h, bound)).toEqual({ ...k, status: 'running' });
    expect(launchesOf(h, 'T1')).toHaveLength(1);

    const ok = await negotiate(h, { access: 'remote' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ access: 'remote', launchId: before.launchId, taskId: 'T1', token: before.token, branch: before.branch, baseSha: before.baseSha, runner: 'codex', commitPolicy: 'agent' });
    expect(ok.body).not.toHaveProperty('worktree');
    expect(ok.body).not.toHaveProperty('briefPath');
    expect((ok.body['codex'] as { env: Record<string, string> }).env['ORCH_COMMIT_POLICY']).not.toBe('daemon');
    expect(String(ok.body['briefMarkdown'])).toContain('pushes the branch to `origin`');

    // The handover spent no attempt: the attempt is the one the launch was prepared with.
    expect(h.orch.entry('T1').attempts).toBe(k.attempts);
    expect(events(h, 'launch.claimed')).toEqual([expect.objectContaining({ payload: expect.objectContaining({ access: 'remote', workerId: 'codex-1' }) })]);
  });

  it('danger-full-access derives the agent policy for Codex and is eligible remotely', async () => {
    const h = await parked({ ...REMOTE, runner: { access: 'remote', codex: { sandbox: 'danger-full-access' } } } as ConfigInput);
    expect(h.orch.commitPolicyFor('codex')).toBe('agent');
    expect((await negotiate(h, { access: 'remote', taskId: 'T1' })).status).toBe(202);
  });
});

describe('a commit policy changed while the binding is pending', () => {
  it('a remote binding whose target turns daemon-commit is rolled back by the settle pass, uncharged', async () => {
    const h = await parked({ ...REMOTE, runner: { access: 'remote', codex: { commit: 'agent' } } } as ConfigInput);
    const before = latest(h);
    const k = kept(h, before);
    expect((await negotiate(h, { access: 'remote', taskId: 'T1' })).status).toBe(202);
    expect(h.orch.setConfig({ codex: { commit: 'daemon' } })).toMatchObject({ ok: true });
    expect(h.orch.commitPolicyFor('codex')).toBe('daemon');
    await h.orch.tick();
    const after = latest(h);
    expect(after).toMatchObject({ status: 'claimable', runner: 'claude-code', commitPolicy: 'agent' });
    expect(after.pendingBinding).toBeUndefined();
    expect(after.binding).toBeUndefined();
    expect(kept(h, after)).toEqual(k);
    expect(events(h, 'launch.bindingRolledBack').map((e) => e.payload?.['reason'])).toEqual(['constraintsChanged']);
    expect(events(h, 'launch.profileBound')).toHaveLength(0);
    // The worker's next claim is refused by the constraint; the source profile still takes it exactly.
    const again = await negotiate(h, { access: 'remote' });
    expect(again.status).toBe(404);
    expect(again.body['incompatible']).toEqual([expect.objectContaining({ reason: 'remoteNeedsAgentCommit' })]);
    expect((await h.orch.claim({ workerId: 'claude-r', access: 'remote' })).status).toBe(200);
  });

  it('a local binding is rolled back when its runner is authorized for another policy, and binds again afresh', async () => {
    const h = await parked();
    expect(h.orch.commitPolicyFor('codex')).toBe('daemon');
    expect((await negotiate(h, { taskId: 'T1' })).status).toBe(202);
    expect(latest(h).pendingBinding?.target.commitPolicy).toBe('daemon');
    expect(h.orch.setConfig({ codex: { commit: 'agent' } })).toMatchObject({ ok: true });
    await h.orch.tick();
    expect(latest(h).pendingBinding).toBeUndefined();
    expect(events(h, 'launch.bindingRolledBack').map((e) => e.payload?.['reason'])).toEqual(['constraintsChanged']);
    // A new reservation records the policy in force and completes.
    expect((await negotiate(h, { taskId: 'T1' })).status).toBe(202);
    await h.orch.tick();
    expect(latest(h)).toMatchObject({ status: 'live', runner: 'codex', commitPolicy: 'agent', binding: { target: { commitPolicy: 'agent' } } });
  });

  it('a change that lands mid-promotion is refused by the bind transaction, then rolled back with the source brief', async () => {
    const h = await parked({ ...REMOTE, runner: { access: 'remote', codex: { commit: 'agent' } } } as ConfigInput);
    const before = latest(h);
    expect((await negotiate(h, { access: 'remote', taskId: 'T1' })).status).toBe(202);
    h.orch.bindingFault = (p) => {
      if (p === 'binding.afterPromote') h.orch.setConfig({ codex: { commit: 'daemon' } });
      return false;
    };
    await h.orch.tick();
    h.orch.bindingFault = undefined;
    // The bind transaction refused: nothing bound, the reservation reset to reserved.
    expect(latest(h)).toMatchObject({ status: 'claimable', runner: 'claude-code' });
    expect(events(h, 'launch.profileBound')).toHaveLength(0);
    expect(events(h, 'launch.claimed')).toHaveLength(0);
    await h.orch.tick();
    const after = latest(h);
    expect(after.pendingBinding).toBeUndefined();
    expect(after).toMatchObject({ status: 'claimable', runner: 'claude-code', token: before.token, briefJson: before.briefJson, briefMarkdown: before.briefMarkdown });
    expect(events(h, 'launch.bindingRolledBack').map((e) => e.payload?.['reason'])).toEqual(['constraintsChanged']);
  });
});

describe('scheduling accounting across a binding', () => {
  it('keeps the scope reservation, one capacity slot and the dependency order through reserve, bind and submit', async () => {
    const graph = `nodes:
${task('T1', ', scope: ["src/a/**"]')}${task('T2', ', scope: ["src/a/x.ts"]')}  - { id: T3, deps: [T1], description: d, acceptanceCriteria: [a], model: claude-opus-5-5, effort: high }
${task('T4')}`;
    const h = await parked({ capacity: 2 }, graph);
    // T1 and T4 take the two slots; T2 overlaps T1's scope; T3 waits for T1.
    const parkedTasks = () => h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId).sort();
    expect(parkedTasks()).toEqual(['T1', 'T4']);
    const deferred = () => h.orch.status().deferred.map((d) => d.id);
    const quiet = () => {
      expect(h.store.listLaunches({ taskId: 'T2' })).toHaveLength(0);
      expect(h.store.listLaunches({ taskId: 'T3' })).toHaveLength(0);
      expect(h.orch.entry('T3').status.kind).not.toBe('running');
    };
    expect(deferred()).toContain('T2');
    const before = latest(h);
    const k = kept(h, before);

    expect((await negotiate(h, { taskId: 'T1' })).status).toBe(202);
    await h.orch.tick();
    const bound = latest(h);
    expect(bound).toMatchObject({ status: 'live', runner: 'codex', binding: { state: 'bound' } });
    expect(kept(h, bound)).toEqual({ ...k, status: 'running' });
    expect(launchesOf(h, 'T1')).toHaveLength(1);
    quiet();
    expect(deferred()).toContain('T2');
    // Exactly the two slots in use: T1 counted once, under its bound kind, and T4 still parked.
    const s = h.orch.status();
    expect(s.claimableByKind).toMatchObject({ 'claude-code': 1, codex: 0 });
    expect(s.workByKind.codex.working + s.workByKind['claude-code'].working).toBe(1);
    expect(s.workByKind.codex.working).toBe(1);
    await h.orch.tick();
    quiet();

    // Free T4's slot: nothing else may start while T1 holds its scope and T3 its dependency.
    expect((await h.orch.claim({ workerId: 'cc-1', taskId: 'T4' })).status).toBe(200);
    expect((await h.submit('T4', EVIDENCE)).body).toMatchObject({ outcome: 'submitted' });
    await h.orch.settle();
    expect(h.statusOf('T4')).toBe('done');
    expect(h.statusOf('T1')).toBe('running');
    quiet();
    expect(deferred()).toContain('T2');

    // T1 submits under its bound (daemon) policy and integrates; then T2 and T3 start.
    expect((await negotiate(h)).status).toBe(200);
    expect((await h.submit('T1', EVIDENCE)).body).toMatchObject({ outcome: 'submitted' });
    await h.orch.settle();
    expect(h.statusOf('T1')).toBe('done');
    expect(h.orch.entry('T1').attempts).toBe(k.attempts);
    expect(h.store.listLaunches({ taskId: 'T2' })).toHaveLength(1);
    expect(h.store.listLaunches({ taskId: 'T3' })).toHaveLength(1);
  });

  it('a rolled-back reservation keeps the slot and the scope too', async () => {
    const graph = `nodes:\n${task('T1', ', scope: ["src/a/**"]')}${task('T2', ', scope: ["src/a/x.ts"]')}${task('T5')}`;
    const h = await parked({ capacity: 1 }, graph);
    expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId)).toEqual(['T1']);
    const k = kept(h, latest(h));
    expect((await negotiate(h, { taskId: 'T1' })).status).toBe(202);
    h.advance(61_000);
    await h.orch.tick();
    expect(events(h, 'launch.bindingRolledBack').map((e) => e.payload?.['reason'])).toEqual(['expired']);
    expect(kept(h, latest(h))).toEqual(k);
    expect(h.store.listLaunches({ taskId: 'T2' })).toHaveLength(0);
    expect(h.store.listLaunches({ taskId: 'T5' })).toHaveLength(0);
    expect(h.orch.status().deferred.map((d) => d.id)).toContain('T2');
  });
});

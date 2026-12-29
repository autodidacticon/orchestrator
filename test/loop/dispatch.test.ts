import { afterEach, describe, expect, it, vi } from 'vitest';
import { markExhausted } from '../../src/limits/index.js';
import { recover } from '../../src/launch/recovery.js';
import { readyDispatch, type Consumer } from '../../src/launch/dispatch.js';
import { selectDestination, type Destination } from '../../src/runs/destination.js';
import { setRunId } from '../../src/state/store.js';
import { makeSlice } from '../slice/harness.js';
import { makeHarness, type Harness } from './harness.js';
import type { Config, ConfigInput } from '../../src/config.js';

const graph = 'nodes:\n  - { id: A, deps: [], acceptanceCriteria: [a] }\n  - { id: B, deps: [], acceptanceCriteria: [b] }\n  - { id: C, deps: [A, B], acceptanceCriteria: [c] }';
const owner = { id: 'owner', pids: [1], since: 1, session: { host: 'codex' as const, id: '11111111-1111-4111-8111-111111111111' } };
const profile = { protocol: 1, runner: 'codex', inventory: [{ runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effortControl: { kind: 'levels', levels: ['medium'] } }] };
const equivalence = { mode: 'pull-equivalent', allowedTargets: [{ runner: 'codex', provider: 'openai' }] } as const;
type Offer = { offerId: string; launchId: string; taskId: string; claim: string; cursor: number };
let h: Harness;
let cleanup: (() => void) | undefined;
afterEach(() => { cleanup?.(); cleanup = undefined; });

// These dispatch simulations fault-inject local worktree operations. Supply deployment facts
// to the selection step separately; the worker-loop process fixture runs actual remote clones.
function selectionConfig(config: Config, destination: Destination): Config {
  return destination !== 'remote-pool' ? config : { ...config, runner: { ...config.runner, access: 'remote' },
    apiBaseUrl: 'http://pool.test', git: { ...config.git, originUrl: 'https://pool.test/repo.git', pushIntegration: true } };
}
async function setup(destination: Destination, config: ConfigInput = {}, tasks = graph) {
  h = makeHarness({ graph: tasks, config: { capacity: 2, ...config } });
  cleanup = h.cleanup;
  await h.orch.loadGraph();
  setRunId(h.store, 'test');
  h.store.putAttachment(owner);
  expect(selectDestination(h.store, selectionConfig(h.orch.config, destination), { destination, runId: 'test', repo: h.orch.config.repoPath }, owner).status).toBe(200);
}
function poll(consumer: Consumer = {}, capacity = 2, after = 0) {
  const result = readyDispatch(h.orch, consumer, capacity, after);
  expect(result.status).toBe(200);
  return result.body.offers as Offer[];
}
function claim(offer: Offer, workerId: string, receiptKey = 'private-receipt-value') {
  return h.orch.claim({ workerId, offerId: offer.offerId, receiptKey });
}

describe('daemon destination dispatch', () => {
  it('reconciles an uncertain headless spawn before readmission and preserves its interrupted work', async () => {
    await setup('headless', { capacity: 1 });
    await h.orch.tick();
    const first = h.launchOf('A');
    expect(first).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5' });
    expect(first.binding).toBeUndefined();
    // Inject a crash in the interval between OS spawn and writing the pid.
    h.store.updateLaunch(first.launchId, { status: 'launching', pid: undefined });
    h.workspace.markProgress(first.launchId, first.baseSha, true);
    const kill = vi.spyOn(h.runner, 'killByLaunchId').mockRejectedValueOnce(new Error('process inspection unavailable'));
    await expect(recover(h.orch)).rejects.toThrow('process inspection unavailable');
    expect(h.store.getLaunch(first.launchId)?.status).toBe('launching');
    expect(h.runner.spawned).toHaveLength(1);
    kill.mockRestore();
    await recover(h.orch);
    expect(h.orch.entry('A').carry?.interrupted?.wipCommit).toBeDefined();
    expect(h.runner.isAlive(first.launchId)).toBe(false);
    await h.orch.tick();
    const next = h.launchOf('A');
    expect(next.launchId).not.toBe(first.launchId);
    expect(next.worktree).not.toBe(first.worktree);
    expect(next.model).toBe(first.model);
    expect(h.orch.entry('A').attempts).toBe(0);
  });

  it('retains exact execution for launches already parked by mixed mode', async () => {
    h = makeHarness({ graph, config: { capacity: 1, runner: { mode: 'mixed',
      profileEquivalence: { ...equivalence, allowedTargets: [...equivalence.allowedTargets] } } } });
    cleanup = h.cleanup;
    await h.orch.tick();
    const first = h.store.listLaunches({ status: 'claimable' })[0]!;
    expect(first.portable).toBeUndefined();
    h.orch.setMode('pull');
    setRunId(h.store, 'test');
    const resume = { repo: h.orch.config.repoPath, runId: 'test' };
    expect(selectDestination(h.store, h.orch.config, { ...resume, destination: 'remote-pool' }).status).toBe(409);
    expect(selectDestination(h.store, h.orch.config, resume)).toMatchObject({ status: 200, body: { legacyRouting: { mode: 'pull' } } });
    const claimed = await h.orch.claim({ workerId: 'matched', taskId: 'A' });
    expect(claimed.body.launchId).toBe(first.launchId);
    expect(claimed.body.model).toBe(first.model);
    expect(h.launchOf('A').binding).toBeUndefined();
  });

  it('recovers a lost acknowledgement, fences conflicting spawns and keeps offers private across replay and shrink', async () => {
    await setup('remote-pool');
    await h.orch.tick();
    const wave = poll();
    expect(wave.map(t => t.taskId)).toEqual(['A', 'B']);
    expect(poll()).toEqual(wave);
    expect(poll({}, 2, wave[1]!.cursor)).toEqual([]);
    expect(poll({}, 1)).toEqual([wave[0]]);
    const [a, race] = await Promise.all([claim(wave[0]!, 'worker-a'), claim(wave[0]!, 'worker-foreign')]);
    expect(a.status).toBe(200);
    expect(race.status).toBe(409);
    expect((await claim(wave[1]!, 'worker-b')).status).toBe(409);
    expect((await claim(wave[0]!, 'worker-a', 'other-private-receipt')).status).toBe(409);
    const { launchId, token } = h.launchOf('A');
    const receipt = (op: string, ref?: string) => h.orch.dispatchReceipt(launchId, token, op, ref);
    expect(receipt('begin').body.action).toBe('spawn');
    // Worker spawned, but its acknowledgement never reached the coordinator.
    expect((await claim(wave[0]!, 'worker-a')).body.token).toBe(token);
    expect(receipt('begin').body.action).toBe('reconcile');
    expect(receipt('confirm', 'observed-pid-123').body.action).toBe('observe');
    expect(receipt('begin').body.workerRef).toBe('observed-pid-123');
    expect(receipt('confirm', 'different-pid').status).toBe(409);
    const before = h.launchOf('A').progressAt;
    h.advance(100);
    expect(h.orch.renewClaim(launchId, token).status).toBe(200);
    expect((await h.orch.agentCall(launchId, token, 'heartbeat')).status).toBe(200);
    expect(h.launchOf('A').progressAt).toBe(before);
    const publicFacts = JSON.stringify([h.orch.status(), h.store.listEvents()]);
    for (const secret of [wave[0]!.offerId, 'private-receipt-value', token]) expect(publicFacts).not.toContain(secret);
    await h.orch.cancel('A', 'cancelled');
    await h.orch.tick();
    expect((await h.orch.agentCall(launchId, token, 'report', { kind: 'submit', seq: 1 })).status).toBe(401);
    expect((await claim(wave[0]!, 'worker-a')).status).toBe(409);
    expect(h.store.getLaunch(launchId)?.usageUnavailableReason).toBeDefined();
  });

  it('answers hold to a first start on a pool that ran out, repeats it, and offers the task again at the reset with no stale offer left', async () => {
    h = makeHarness({ graph: 'nodes:\n  - { id: A, deps: [], acceptanceCriteria: [a] }', config: { capacity: 1 } });
    cleanup = h.cleanup;
    await h.orch.loadGraph();
    setRunId(h.store, 'test');
    const claudeOwner = { ...owner, id: 'claude-owner', session: { host: 'claude-code' as const, id: '22222222-2222-4222-8222-222222222222' } };
    h.store.putAttachment(claudeOwner);
    expect(selectDestination(h.store, h.orch.config, { destination: 'this-session', runId: 'test', repo: h.orch.config.repoPath }, claudeOwner).status).toBe(200);
    const consumer: Consumer = { runner: 'claude-code', native: true, attachment: 'claude-owner' };
    const nativeClaim = (offer: Offer) => h.orch.claim({ ...consumer, offerId: offer.offerId, receiptKey: 'private-receipt-value', workerId: 'worker-a' });
    await h.orch.tick();
    const [first] = poll(consumer);
    expect((await nativeClaim(first!)).status).toBe(200);
    const { launchId, token } = h.launchOf('A');
    markExhausted(h.store, { name: 'claude-code', resetAt: h.now.value + 30_000, reason: 'usage limit reached' }, h.now.value);
    const receipt = (op: string) => h.orch.dispatchReceipt(launchId, token, op, undefined);
    expect(receipt('begin')).toMatchObject({ status: 200, body: { action: 'hold' } });
    expect(h.orch.pendingRemovals.has(launchId)).toBe(true);
    expect(h.orch.dispatchReceipt(launchId, 'wrong-token', 'begin', undefined).status).toBe(401);
    expect(receipt('begin')).toMatchObject({ status: 200, body: { action: 'hold' } });
    expect(h.orch.entry('A')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    await h.orch.tick();
    expect(poll(consumer)).toEqual([]);
    h.advance(31_000);
    await h.orch.tick();
    const [again] = poll(consumer);
    expect(again).toMatchObject({ taskId: 'A' });
    expect(again!.launchId).not.toBe(launchId);
    expect((await nativeClaim(again!)).status).toBe(200);
    expect(h.orch.dispatchReceipt(h.launchOf('A').launchId, h.launchOf('A').token, 'begin', undefined).body).toMatchObject({ action: 'spawn' });
  });

  it('withdraws a handoff if cancellation lands while the grant is reading the worktree', async () => {
    await setup('remote-pool');
    await h.orch.tick();
    const offer = poll()[0]!;
    let notifyInspected!: () => void;
    let continueReading!: () => void;
    const inspected = new Promise<void>(resolve => { notifyInspected = resolve; });
    const resume = new Promise<void>(resolve => { continueReading = resolve; });
    vi.spyOn(h.workspace, 'fingerprint').mockImplementationOnce(async () => {
      notifyInspected();
      await resume;
      return 'base:clean';
    });
    const inflight = claim(offer, 'worker');
    await inspected;
    h.orch.cancel(offer.taskId, 'cancel during grant');
    continueReading();
    const refused = await inflight;
    expect(refused.status).toBe(409);
    expect(refused.body.token).toBeUndefined();
    expect(refused.body.worktree).toBeUndefined();
  });

  it('finishes B through verification while the budget holds C until one explicit override', async () => {
    await setup('remote-pool', { budgets: { maxRunCostUsd: 1, maxLaunchMs: 0, prices: {} } });
    await h.orch.tick();
    const [a, b] = poll();
    await claim(a!, 'worker-a');
    await claim(b!, 'worker-b');
    const usage = (offer: Offer, workerId: string, costUsd?: number) => h.orch.recordWorkerUsage(offer.launchId,
      { workerId, usage: { tokens: { input: 2, output: 1 }, ...(costUsd === undefined ? {} : { costUsd }) } });
    expect(usage(a!, 'worker-a', 1).body.recorded).toBe(true);
    expect(usage(a!, 'worker-a', 1).body.recorded).toBe(false);
    expect(poll()).toEqual([]);
    expect(h.orch.pausedReason()).toBe('costBudget');
    expect((await h.submit('A', { acceptance: [{ criterion: 'a', evidence: 'done' }], noChanges: { justification: 'verified' } })).status).toBe(200);
    expect((await h.submit('B', { acceptance: [{ criterion: 'b', evidence: 'done' }], noChanges: { justification: 'verified' } })).status).toBe(200);
    expect(usage(b!, 'worker-b').body.recorded).toBe(true);
    await h.orch.settle();
    expect([h.statusOf('A'), h.statusOf('B'), h.statusOf('C')]).toEqual(['done', 'done', 'unstarted']);
    expect(h.orch.status().cost.unpricedLaunches).toBe(1);
    expect(h.orch.resume().ok).toBe(false);
    expect(h.orch.resume({ overrideBudget: true }).ok).toBe(true);
    await h.orch.tick();
    const c = poll()[0]!;
    expect(c.taskId).toBe('C');
    expect((await claim(c, 'worker-c')).status).toBe(200);
    expect(usage(c, 'worker-c', 0).body.costUsd).toBe(0);
    expect(poll()).toEqual([]);
    expect(h.store.listEvents({ kind: 'launch.claimed', taskId: 'C' })).toHaveLength(1);
    expect(h.runner.spawned).toEqual([]);
  });

  it.each(['this-session', 'remote-pool'] as const)('uses authorized equivalence for %s, rejects crossing and holds a task-level exact veto', async destination => {
    const h = await makeSlice({ listen: false, graph: graph.replace('id: A, deps:', 'id: A, profilePolicy: exact, deps:'),
      config: { runner: { profileEquivalence: { ...equivalence, allowedTargets: [...equivalence.allowedTargets] } } } });
    try {
      setRunId(h.store, 'slice');
      h.store.putAttachment(owner);
      expect(selectDestination(h.store, selectionConfig(h.config, destination), { destination, runId: 'slice', repo: h.repo }, owner).status).toBe(200);
      const poll = (consumer: Consumer) => readyDispatch(h.orch, consumer, 2).body.offers as Offer[];
      const consumer = { runner: 'codex', executionProfile: profile, ...(destination === 'this-session' ? { native: true, attachment: owner.id } : {}) };
      expect(poll(consumer)).toEqual([]);
      await h.orch.tick();
      expect(h.store.listLaunches({ taskId: 'A' })).toEqual([]);
      expect(h.orch.entry('A').attempts).toBe(0);
      const wave = poll(consumer);
      expect(wave.map(t => t.taskId)).toEqual(['B']);
      const args = { ...consumer, offerId: wave[0]!.offerId, workerId: 'worker', negotiation: { executionProfile: profile, claimKey: 'private-negotiated-key' } };
      expect((await h.orch.claim({ ...args, native: !consumer.native })).status).toBe(409);
      expect((await h.orch.claim(args)).status).toBe(202);
      await h.orch.tick();
      const result = await h.orch.claim(args);
      expect(result).toMatchObject({ status: 200, body: { runner: 'codex', model: 'gpt-6.2-astra' } });
      expect((await h.orch.claim(args)).body.token).toBe(result.body.token);
      expect(h.orch.status().substitutionWarnings).toHaveLength(1);
      const receipt = (op: string) => h.orch.dispatchReceipt(String(result.body.launchId), String(result.body.token), op, undefined);
      expect(receipt('begin').body.action).toBe('spawn');
      await h.restart();
      expect(receipt('begin').body.action).toBe('reconcile');
      expect((await h.orch.claim(args)).body.token).toBe(result.body.token);
    } finally { await h.cleanup(); }
  });
});

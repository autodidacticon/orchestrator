/**
 * provider-profile-equivalence task 3.4: negotiated bindings recover and expire without duplicating execution or
 * spending a model attempt before handover.
 *
 * - Crash matrix: a fault hook stops the binding at every boundary of `BINDING_FAULT_POINTS` (after the reservation,
 *   the staged write, the artifact record, the promotion intent, the stale-file removal, each rename, the bind
 *   transaction and the first 200), on SQLite, the journal over SQLite and the journal over Postgres. The store is
 *   reopened, a fresh orchestrator runs startup recovery, and the run goes on with the reservation unexpired or
 *   expired at restart.
 * - Reservation expiry: a worker that disappears has its reservation rolled back, and compatible workers claim after.
 * - Bounded preparation retries: `prepareFailureLimit` counted failures roll back and back the target off.
 * - An interrupted promotion never leaves a translated brief beside an exact row, and blocks exact claims until undone.
 * - A bound launch whose token was never handed over is released without spending an attempt; after the first 200,
 *   expiry follows the ordinary rules.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { composeBrief } from '../../../src/brief/compose.js';
import type { ConfigInput } from '../../../src/config.js';
import { recover } from '../../../src/launch/recovery.js';
import { BINDING_FAULT_POINTS, BindingCrash, type BindingFaultPoint, pendingResponseProblems, stagedName } from '../../../src/launch/negotiation.js';
import { Orchestrator } from '../../../src/loop/orchestrator.js';
import { MultiRunner } from '../../../src/runner/multi.js';
import { RUNNER_KINDS } from '../../../src/runner/selection.js';
import type { Launch, Store } from '../../../src/state/store.js';
import { type Backend, backends } from '../../state/backends.js';
import { makeHarness, type Harness } from '../../loop/harness.js';

type Json = Record<string, unknown>;

const KEY = 'k'.repeat(24);
const OTHER_KEY = 'o'.repeat(24);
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
const GRAPH = `nodes:
  - { id: T1, deps: [], description: d, acceptanceCriteria: [a], model: claude-opus-5-5, effort: high }
`;
const TTL = 60_000;

const dirs: string[] = [];
const opened: Store[] = [];
afterEach(async () => {
  for (const s of opened.splice(0)) {
    try {
      s.close();
    } catch {
      /* closed */
    }
  }
  for (const b of backends) await b.release();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
afterAll(async () => {
  for (const b of backends) await b.shutdown();
});

interface Run {
  h: Harness;
  b: Backend;
  dir: string;
  orch: Orchestrator;
  store: Store;
}

/** A pull run with T1 parked for Claude Code, its source brief and a leftover MCP config written as a prepared worktree holds them. */
async function parked(b: Backend, config: ConfigInput = {}): Promise<Run> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-ppe-3-4-'));
  dirs.push(dir);
  const store = await b.open(dir);
  opened.push(store);
  const h = makeHarness({
    graph: GRAPH,
    store,
    dir: path.join(dir, 'data'),
    config: {
      leaseTtlMs: TTL,
      ...config,
      runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never, ...(config.runner ?? {}) },
      health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0, ...(config.health ?? {}) },
      budgets: { maxLaunchMs: 0, maxRunCostUsd: 0, ...(config.budgets ?? {}) },
    },
  });
  await h.orch.tick();
  for (const l of h.store.listLaunches({ status: 'claimable' })) {
    if (!l.worktree) continue;
    const orch = path.join(l.worktree, '.orchestrator');
    mkdirSync(orch, { recursive: true });
    const { markdown, json } = composeBrief(h.orch.briefInput(l), { fallbackPath: path.join(orch, 'report.json') });
    writeFileSync(path.join(orch, 'brief.json'), JSON.stringify(json, null, 2));
    writeFileSync(path.join(orch, 'brief.md'), markdown);
    writeFileSync(path.join(orch, 'mcp.json'), JSON.stringify({ mcpServers: { orchestrator: { env: { ORCH_TOKEN: l.token } } } }));
  }
  return { h, b, dir, orch: h.orch, store };
}

/** A daemon restart: the store closed and opened again, a fresh orchestrator on it, the graph loaded and startup recovery run. */
async function restart(r: Run): Promise<void> {
  const store = await r.b.reopen(r.store, r.dir);
  opened.push(store);
  const o = new Orchestrator({ store, config: r.orch.config, graphSource: r.h.source, runner: new MultiRunner(r.h.runners), workspace: r.h.workspace, verifier: r.h.verifier, clock: () => r.h.now.value });
  r.store = store;
  r.orch = o;
  await o.loadGraph();
  await recover(o);
}

const launchOf = (r: Run): Launch => [...r.store.listLaunches({ taskId: 'T1' })].sort((a, b) => a.launchNo - b.launchNo).at(-1)!;
const firstLaunch = (r: Run): Launch => [...r.store.listLaunches({ taskId: 'T1' })].sort((a, b) => a.launchNo - b.launchNo)[0]!;
const orchDir = (l: Launch): string => path.join(l.worktree, '.orchestrator');
const briefOnDisk = (l: Launch): { json: Json; md: string } => ({
  json: JSON.parse(readFileSync(path.join(orchDir(l), 'brief.json'), 'utf8')) as Json,
  md: readFileSync(path.join(orchDir(l), 'brief.md'), 'utf8'),
});
const scratch = (l: Launch): string[] => readdirSync(orchDir(l)).filter((n) => n.endsWith('.staged') || n.endsWith('.tmp'));
const events = (r: Run, kind: string): number => r.store.listEvents({ taskId: 'T1', kind }).length;
const spawned = (r: Run): number => RUNNER_KINDS.reduce((n, k) => n + r.h.runners[k].spawned.length, 0);
const negotiate = (r: Run, workerId = 'codex-1', key = KEY, taskId?: string) => r.orch.claim({ workerId, ...(taskId ? { taskId } : {}), negotiation: { executionProfile: CODEX_PROFILE, claimKey: key } });

/**
 * Drive one binding from the reservation to the owner's first 200, the way the daemon does (the tick stages and then
 * completes), stopping at the first `BindingCrash`. Returns the point it stopped at, or undefined when it ran through.
 */
async function drive(r: Run): Promise<BindingFaultPoint | undefined> {
  try {
    const first = await negotiate(r, 'codex-1', KEY, 'T1');
    expect(first.status).toBe(202);
    const id = launchOf(r).launchId;
    expect((await r.orch.stageBindingArtifacts(id)).ok).toBe(true);
    expect((await r.orch.completeNegotiatedBinding(id)).ok).toBe(true);
    const ok = await negotiate(r);
    expect(ok.status).toBe(200);
    return undefined;
  } catch (err) {
    if (err instanceof BindingCrash) return err.point;
    throw err;
  }
}

const PRE_BIND: readonly BindingFaultPoint[] = ['binding.afterReserve', 'binding.afterStageWrite', 'binding.afterStageRecord', 'binding.afterIntent', 'binding.afterRemove', 'binding.afterPromoteJson', 'binding.afterPromote'];

describe('crash matrix: every binding boundary, then restart', () => {
  it('covers every fault point', () => {
    expect([...PRE_BIND, 'binding.afterBind', 'binding.afterDeliver']).toEqual([...BINDING_FAULT_POINTS]);
  });

  for (const b of backends) {
    for (const point of BINDING_FAULT_POINTS) {
      for (const expired of [false, true]) {
        it.skipIf(!b.available)(`[${b.name}] crash at ${point}, restart with the ${point === 'binding.afterBind' || point === 'binding.afterDeliver' ? 'lease' : 'reservation'} ${expired ? 'expired' : 'unexpired'}`, async () => {
          const r = await parked(b);
          const before = launchOf(r);
          const source = briefOnDisk(before);
          r.orch.bindingFault = (p) => p === point;
          expect(await drive(r)).toBe(point);
          if (expired) r.h.sleep(TTL + 1_000);
          else r.h.sleep(1_000);
          await restart(r);

          // Never two executions, and nothing spawned.
          expect(events(r, 'launch.claimed')).toBeLessThanOrEqual(1);
          expect(events(r, 'launch.profileBound')).toBeLessThanOrEqual(1);
          expect(spawned(r)).toBe(0);

          if (PRE_BIND.includes(point)) {
            // Before the bind transaction no token was ever handed over: no attempt, still parked, source row and brief,
            // and no staged or temporary file left behind.
            const l = launchOf(r);
            expect(l.launchId).toBe(before.launchId);
            expect(l).toMatchObject({ status: 'claimable', runner: 'claude-code', model: 'claude-opus-5-5', commitPolicy: 'agent', token: before.token });
            expect(l.binding).toBeUndefined();
            expect(r.orch.entry('T1')).toMatchObject({ status: { kind: 'running' }, attempts: 0 });
            expect(events(r, 'launch.claimed')).toBe(0);
            expect(briefOnDisk(l)).toEqual(source);
            expect(scratch(l)).toEqual([]);
            if (expired) {
              // Rolled back: claimable again for any compatible worker; the exact claimant reads the source brief.
              expect(l.pendingBinding).toBeUndefined();
              expect(r.store.listEvents({ taskId: 'T1', kind: 'launch.bindingRolledBack' }).map((e) => e.payload?.['reason'])).toEqual(['expired']);
              const exact = await r.orch.claim({ workerId: 'claude-legacy', taskId: 'T1' });
              expect(exact.status).toBe(200);
              expect(exact.body).toMatchObject({ token: before.token, runner: 'claude-code', commitPolicy: 'agent' });
              expect((exact.body['brief'] as Json)['binding']).toBeUndefined();
              expect(exact.body['codex']).toBeUndefined();
            } else {
              // Kept for its owner, reset to reserved: nobody else takes it; the owner's retry gets the same receipt.
              expect(l.pendingBinding).toMatchObject({ state: 'pending', workerId: 'codex-1' });
              expect(l.pendingBinding!.artifacts).toBeUndefined();
              expect(l.pendingBinding!.promotion).toBeUndefined();
              const bindingId = l.pendingBinding!.bindingId;
              const repeat = await negotiate(r);
              expect(repeat.status).toBe(202);
              expect(repeat.body).toMatchObject({ bindingId });
              expect(repeat.body).not.toHaveProperty('token');
              const rival = await negotiate(r, 'codex-2', OTHER_KEY, 'T1');
              expect(rival.status).toBe(409);
              expect(rival.body).not.toHaveProperty('token');
              const exact = await r.orch.claim({ workerId: 'claude-legacy', taskId: 'T1' });
              expect(exact.status).toBe(409);
              expect(exact.body).not.toHaveProperty('token');
              // The tick completes it afresh, once: the owner gets the token, the Codex brief and one claim.
              await r.orch.tick();
              const bound = launchOf(r);
              expect(bound).toMatchObject({ launchId: before.launchId, status: 'live', runner: 'codex', binding: { bindingId }, worker: { id: 'codex-1' } });
              const ok = await negotiate(r);
              expect(ok.status).toBe(200);
              expect(ok.body).toMatchObject({ token: before.token, runner: 'codex', commitPolicy: 'daemon' });
              expect((briefOnDisk(bound).json['runner'] as Json)['kind']).toBe('codex');
              expect(scratch(bound)).toEqual([]);
              expect(events(r, 'launch.claimed')).toBe(1);
              expect(events(r, 'launch.profileBound')).toBe(1);
              expect(r.orch.entry('T1').attempts).toBe(0);
            }
          } else {
            // The bind transaction committed: one claim, one binding.
            expect(events(r, 'launch.claimed')).toBe(1);
            expect(events(r, 'launch.profileBound')).toBe(1);
            const bound = firstLaunch(r);
            expect(bound.binding).toMatchObject({ state: 'bound', workerId: 'codex-1' });
            expect(scratch(bound)).toEqual([]);
            if (!expired) {
              // Still live for its owner, who gets the same token; nobody else gets anything.
              expect(bound).toMatchObject({ status: 'live', runner: 'codex' });
              const ok = await negotiate(r);
              expect(ok.status).toBe(200);
              expect(ok.body).toMatchObject({ launchId: before.launchId, token: before.token, runner: 'codex' });
              expect(launchOf(r).binding!.deliveredAt).toBeDefined();
              const rival = await negotiate(r, 'codex-2', OTHER_KEY);
              expect(rival.body).not.toHaveProperty('token');
              const exact = await r.orch.claim({ workerId: 'claude-legacy' });
              expect(exact.status).toBe(404);
              expect(r.orch.entry('T1').attempts).toBe(0);
            } else if (point === 'binding.afterBind') {
              // The lease lapsed before the token was handed over: released, no attempt spent, prepared afresh.
              expect(bound).toMatchObject({ status: 'ended', endReason: 'bindingUndelivered' });
              expect(r.orch.entry('T1').attempts).toBe(0);
              expect(r.store.listEvents({ taskId: 'T1', kind: 'launch.released' }).map((e) => e.payload?.['reasonCode'])).toEqual(['bindingUndelivered']);
              const failed = r.store.listEvents({ taskId: 'T1', kind: 'transition' }).filter((e) => e.payload?.['to'] === 'failed');
              expect(failed).toEqual([]);
            } else {
              // Delivery is recorded before the 200 is written, so a crash in between counts as handed over: the lapse is an
              // ordinary expiry without progress, which spends the attempt. The other order could release a launch whose
              // worker already holds the token, and a second launch would then run beside it.
              expect(bound.binding!.deliveredAt).toBeDefined();
              expect(bound).toMatchObject({ status: 'ended', endReason: 'leaseExpired' });
              expect(r.orch.entry('T1').attempts).toBe(1);
            }
          }
          await b.check(r.store);
        });
      }
    }
  }
});

describe('reservation expiry', () => {
  it('a worker that disappears during preparation loses its reservation; a compatible worker claims afterwards', async () => {
    const r = await parked(backends[0]!);
    // Paused: the tick prepares nothing, so the reservation simply lapses with its artifacts staged.
    const first = await negotiate(r, 'codex-1', KEY, 'T1');
    expect(first.status).toBe(202);
    const l = launchOf(r);
    expect((await r.orch.stageBindingArtifacts(l.launchId)).ok).toBe(true);
    expect(scratch(l)).toHaveLength(2);
    r.orch.pause();
    r.h.advance(TTL + 1_000);
    await r.orch.tick();
    const after = launchOf(r);
    expect(after.pendingBinding).toBeUndefined();
    expect(after).toMatchObject({ status: 'claimable', runner: 'claude-code', token: l.token });
    expect(scratch(after)).toEqual([]);
    expect(r.store.listEvents({ taskId: 'T1', kind: 'launch.bindingRolledBack' })[0]!.payload).toMatchObject({ reason: 'expired', workerId: 'codex-1', staged: true, promoted: false });
    expect(r.orch.entry('T1').attempts).toBe(0);
    // The vanished worker's key now gets nothing special; another compatible worker reserves and completes.
    r.orch.resume();
    const other = await negotiate(r, 'codex-2', OTHER_KEY);
    expect(other.status).toBe(202);
    await r.orch.tick();
    expect(launchOf(r)).toMatchObject({ launchId: l.launchId, status: 'live', runner: 'codex', worker: { id: 'codex-2' } });
    expect(events(r, 'launch.claimed')).toBe(1);
  });

  it('an exact claim after the lapse records the rollback and removes the staged files that hold the token', async () => {
    const r = await parked(backends[0]!);
    await negotiate(r, 'codex-1', KEY, 'T1');
    const l = launchOf(r);
    expect((await r.orch.stageBindingArtifacts(l.launchId)).ok).toBe(true);
    r.h.advance(TTL + 1_000);
    const exact = await r.orch.claim({ workerId: 'claude-legacy', taskId: 'T1' });
    expect(exact.status).toBe(200);
    expect(exact.body).toMatchObject({ runner: 'claude-code' });
    expect(r.store.listEvents({ taskId: 'T1', kind: 'launch.bindingRolledBack' }).map((e) => e.payload?.['reason'])).toEqual(['exactClaim']);
    expect(scratch(l)).toEqual([]);
    expect(launchOf(r).pendingBinding).toBeUndefined();
  });

});

describe('an interrupted promotion', () => {
  it('keeps the launch reserved past its expiry until it is undone; the rollback restores the source brief first', async () => {
    const r = await parked(backends[0]!);
    const source = briefOnDisk(launchOf(r));
    r.orch.bindingFault = (p) => p === 'binding.afterPromoteJson';
    expect(await drive(r)).toBe('binding.afterPromoteJson');
    r.orch.bindingFault = undefined;
    const l = launchOf(r);
    // Half promoted: brief.json is the target's, the row is exact, and the intent is durable.
    expect((briefOnDisk(l).json['runner'] as Json)['kind']).toBe('codex');
    expect(l.pendingBinding!.promotion).toBeDefined();
    r.h.advance(TTL + 1_000);
    // Past its expiry the intent still excludes the exact claim and the spawn pass.
    const exact = await r.orch.claim({ workerId: 'claude-legacy', taskId: 'T1' });
    expect(exact.status).toBe(409);
    expect(exact.body).toMatchObject({ code: 'reserved' });
    await r.orch.settleNegotiatedBindings();
    const after = launchOf(r);
    expect(after.pendingBinding).toBeUndefined();
    expect(briefOnDisk(after)).toEqual(source);
    expect(scratch(after)).toEqual([]);
    expect(r.store.listEvents({ taskId: 'T1', kind: 'launch.bindingRolledBack' })[0]!.payload).toMatchObject({ reason: 'expired', promoted: true, restored: true });
    const again = await r.orch.claim({ workerId: 'claude-legacy', taskId: 'T1' });
    expect(again.status).toBe(200);
    expect((again.body['brief'] as Json)['binding']).toBeUndefined();
  });

  it('a promotion that fails part-way (a staged file gone) restores the source brief, counts a failure, and the next tick completes', async () => {
    const r = await parked(backends[0]!);
    const source = briefOnDisk(launchOf(r));
    await negotiate(r, 'codex-1', KEY, 'T1');
    const l = launchOf(r);
    expect((await r.orch.stageBindingArtifacts(l.launchId)).ok).toBe(true);
    const bindingId = launchOf(r).pendingBinding!.bindingId;
    r.orch.bindingFault = (p) => {
      if (p === 'binding.afterPromoteJson') rmSync(path.join(orchDir(l), stagedName('brief.md', bindingId)));
    };
    const c = await r.orch.completeNegotiatedBinding(l.launchId);
    expect(c).toMatchObject({ ok: false, counted: true });
    r.orch.bindingFault = undefined;
    const after = launchOf(r);
    expect(after).toMatchObject({ status: 'claimable', runner: 'claude-code' });
    expect(after.pendingBinding).toMatchObject({ bindingId, failures: { count: 1 } });
    expect(after.pendingBinding!.promotion).toBeUndefined();
    expect(after.pendingBinding!.artifacts).toBeUndefined();
    expect(briefOnDisk(after)).toEqual(source);
    expect(scratch(after)).toEqual([]);
    await r.orch.tick();
    expect(launchOf(r)).toMatchObject({ status: 'live', runner: 'codex', binding: { bindingId } });
    expect(events(r, 'launch.claimed')).toBe(1);
  });
});

describe('bounded preparation retries', () => {
  it('prepareFailureLimit counted failures roll the reservation back with no attempt spent and back the target off', async () => {
    const r = await parked(backends[0]!, { prepareFailureLimit: 3 });
    await negotiate(r, 'codex-1', KEY, 'T1');
    const l = launchOf(r);
    const agentEnv = r.orch.agentEnv.bind(r.orch);
    r.orch.agentEnv = (x: Launch) => ({ ...agentEnv(x), ANTHROPIC_API_KEY: 'sk-ant-leak' });
    for (let i = 1; i <= 2; i++) {
      await r.orch.tick();
      expect(launchOf(r).pendingBinding).toMatchObject({ failures: { count: i } });
    }
    await r.orch.tick();
    const after = launchOf(r);
    expect(after.pendingBinding).toBeUndefined();
    expect(after).toMatchObject({ status: 'claimable', runner: 'claude-code', token: l.token });
    expect(after.bindingBackoff).toEqual([expect.objectContaining({ target: 'codex|gpt-6.2-astra||', until: r.h.now.value + TTL })]);
    expect(r.store.listEvents({ taskId: 'T1', kind: 'launch.bindingFailed' })).toHaveLength(3);
    expect(r.store.listEvents({ taskId: 'T1', kind: 'launch.bindingRolledBack' })[0]!.payload).toMatchObject({ reason: 'preparationFailed', failures: 3 });
    expect(r.orch.entry('T1')).toMatchObject({ status: { kind: 'running' }, attempts: 0 });
    expect(scratch(after)).toEqual([]);
    expect(events(r, 'launch.profileBound')).toBe(0);
    // The backoff is durable: it survives a restart.
    await restart(r);
    expect(launchOf(r).bindingBackoff).toHaveLength(1);
    // No tight loop: the same target is not reserved again while backed off, in the claim and the preview alike.
    const named = await negotiate(r, 'codex-1', KEY, 'T1');
    expect(named.status).toBe(409);
    expect(named.body).toMatchObject({ code: 'ineligible', reason: 'bindingBackoff' });
    const any = await negotiate(r, 'codex-1', KEY);
    expect(any.status).toBe(404);
    expect(any.body['incompatible']).toEqual([expect.objectContaining({ taskId: 'T1', reason: 'bindingBackoff' })]);
    const preview = r.orch.previewClaims({ workerId: 'codex-1', executionProfile: CODEX_PROFILE });
    expect(JSON.stringify(preview.body)).toContain('bindingBackoff');
    // An exact worker is unaffected.
    const exact = await r.orch.claim({ workerId: 'claude-legacy', taskId: 'T1' });
    expect(exact.status).toBe(200);
  });

  it('the backoff lapses after one reservation lifetime', async () => {
    const r = await parked(backends[0]!, { prepareFailureLimit: 1 });
    await negotiate(r, 'codex-1', KEY, 'T1');
    const agentEnv = r.orch.agentEnv.bind(r.orch);
    r.orch.agentEnv = (x: Launch) => ({ ...agentEnv(x), ANTHROPIC_API_KEY: 'sk-ant-leak' });
    await r.orch.tick();
    expect(launchOf(r).pendingBinding).toBeUndefined();
    r.orch.agentEnv = agentEnv;
    expect((await negotiate(r, 'codex-1', KEY, 'T1')).status).toBe(409);
    r.h.advance(TTL + 1);
    expect((await negotiate(r, 'codex-1', KEY, 'T1')).status).toBe(202);
    await r.orch.tick();
    expect(launchOf(r)).toMatchObject({ status: 'live', runner: 'codex' });
  });

  it('a missing worktree counts too, and the pending answer after a counted failure still carries no path or secret', async () => {
    const r = await parked(backends[0]!, { prepareFailureLimit: 2 });
    await negotiate(r, 'codex-1', KEY, 'T1');
    const l = launchOf(r);
    rmSync(l.worktree, { recursive: true, force: true });
    await r.orch.tick();
    const pb = launchOf(r).pendingBinding!;
    expect(pb).toMatchObject({ failures: { count: 1, last: 'worktreeMissing' } });
    const repeat = await negotiate(r);
    expect(repeat.status).toBe(202);
    expect(pendingResponseProblems(repeat.body, { token: l.token, keyHash: pb.keyHash, credentialHash: pb.credentialHash })).toEqual([]);
    expect(JSON.stringify(repeat.body)).not.toContain(l.worktree);
    expect(repeat.body['binding']).toMatchObject({ failures: { count: 1, last: 'worktreeMissing' } });
    const preview = r.orch.previewClaims({ workerId: 'codex-1', executionProfile: CODEX_PROFILE });
    expect(JSON.stringify(preview.body)).not.toContain(l.worktree);
    expect(JSON.stringify(preview.body)).not.toContain(l.token);
    await r.orch.tick();
    expect(launchOf(r).pendingBinding).toBeUndefined();
    expect(r.orch.entry('T1').attempts).toBe(0);
    expect(existsSync(l.worktree)).toBe(false);
  });

  it('startup recovery of a reservation whose worktree was lost clears its staged record, so the source brief is prepared again', async () => {
    const r = await parked(backends[0]!);
    await negotiate(r, 'codex-1', KEY, 'T1');
    const l = launchOf(r);
    expect((await r.orch.stageBindingArtifacts(l.launchId)).ok).toBe(true);
    rmSync(l.worktree, { recursive: true, force: true });
    await restart(r);
    const after = launchOf(r);
    expect(after.pendingBinding).toMatchObject({ bindingId: l.pendingBinding?.bindingId ?? after.pendingBinding!.bindingId, workerId: 'codex-1' });
    expect(after.pendingBinding!.artifacts).toBeUndefined();
    expect(r.store.listEvents({ taskId: 'T1', kind: 'launch.bindingReset' })[0]!.payload).toMatchObject({ reason: 'recovered at startup', counted: false });
    expect(r.orch.entry('T1').attempts).toBe(0);
  });
});

describe('handover', () => {
  it('a bound launch never claimed back is released without an attempt; the task is prepared again and can bind afresh', async () => {
    const r = await parked(backends[0]!);
    await negotiate(r, 'codex-1', KEY, 'T1');
    await r.orch.tick();
    const bound = launchOf(r);
    expect(bound).toMatchObject({ status: 'live', runner: 'codex' });
    expect(bound.binding!.deliveredAt).toBeUndefined();
    r.h.advance(TTL + 1_000);
    await r.orch.tick();
    expect(r.store.getLaunch(bound.launchId)).toMatchObject({ status: 'ended', endReason: 'bindingUndelivered' });
    expect(r.orch.entry('T1').attempts).toBe(0);
    expect(spawned(r)).toBe(0);
    const next = launchOf(r);
    expect(next.launchId).not.toBe(bound.launchId);
    expect(next).toMatchObject({ status: 'claimable', runner: 'claude-code' });
    expect(next.binding).toBeUndefined();
  });

  it('an undelivered launch is not failed by the time budget or the stuck check; only its lease ends it, uncharged', async () => {
    const r = await parked(backends[0]!, { budgets: { maxLaunchMs: 20_000 } as never, health: { stuckAfterMs: 10_000, stuckFailAfterMs: 30_000 } as never });
    await negotiate(r, 'codex-1', KEY, 'T1');
    await r.orch.tick();
    const bound = launchOf(r);
    expect(bound).toMatchObject({ status: 'live', runner: 'codex' });
    r.h.advance(40_000);
    await r.orch.tick();
    expect(r.store.getLaunch(bound.launchId)!.status).toBe('live');
    expect(r.orch.entry('T1').attempts).toBe(0);
    r.h.advance(TTL);
    await r.orch.tick();
    expect(r.store.getLaunch(bound.launchId)).toMatchObject({ status: 'ended', endReason: 'bindingUndelivered' });
    expect(r.orch.entry('T1').attempts).toBe(0);
  });

  it('an agent call with the token is a handover too: the lapse then follows the ordinary expiry', async () => {
    const r = await parked(backends[0]!);
    await negotiate(r, 'codex-1', KEY, 'T1');
    await r.orch.tick();
    const bound = launchOf(r);
    // The token was read from somewhere other than the 200 (it is in the promoted brief): a heartbeat uses it.
    expect((await r.orch.agentCall(bound.launchId, bound.token, 'heartbeat')).status).toBe(200);
    r.h.advance(TTL + 1_000);
    await r.orch.tick();
    expect(r.store.getLaunch(bound.launchId)).toMatchObject({ status: 'ended', endReason: 'leaseExpired' });
    expect(r.orch.entry('T1').attempts).toBe(1);
  });

  it('a remote launch interrupted after its intent keeps the source brief on the row and completes after restart', async () => {
    const r = await parked(backends[0]!, { apiBaseUrl: 'http://orch.example:7070', runner: { access: 'remote', codex: { commit: 'agent' } } as never });
    const before = launchOf(r);
    r.orch.bindingFault = (p) => p === 'binding.afterIntent';
    const first = await r.orch.claim({ workerId: 'codex-r', access: 'remote', taskId: 'T1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } });
    expect(first.status).toBe(202);
    expect((await r.orch.stageBindingArtifacts(before.launchId)).ok).toBe(true);
    await expect(r.orch.completeNegotiatedBinding(before.launchId)).rejects.toBeInstanceOf(BindingCrash);
    await restart(r);
    const l = launchOf(r);
    expect(l).toMatchObject({ status: 'claimable', runner: 'claude-code' });
    expect((l.briefJson!['runner'] as Json)['kind']).toBe('claude-code');
    expect(l.pendingBinding!.promotion).toBeUndefined();
    await r.orch.tick();
    expect(launchOf(r)).toMatchObject({ status: 'live', runner: 'codex' });
    expect(((launchOf(r).briefJson!['runner'] as Json)['kind'])).toBe('codex');
  });
});

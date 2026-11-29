/**
 * PPE repair 7.2, the daemon: a negotiated claim's original owner recovers its held or pending binding across policy
 * changes, while new claims honor the policy in force. On a real SQLite store and Orchestrator, no provider call:
 *
 * - for each change (equivalence turned off, the worker's target removed from allowedTargets) and each state (a
 *   pending reservation, a completed binding not yet handed over, a binding whose 200 was lost), the owner's preview
 *   answers 200 with `recovery` and the worker plans (local claimPlan, remote planFromPreview) the negotiated claim;
 *   the owner's matching repeat gets the same reservation, launch, token and binding, and nothing new is allocated;
 * - a different worker id, a wrong claim key, a wrong credential or an exact (legacy-shaped) request from the owner gets
 *   no token; a new unbound negotiated request is refused by the policy in force, and the other task stays unreserved;
 * - a mode change on a live binding keeps its recovery; a held exact launch goes back to its worker by the exact claim
 *   after its target was narrowed away.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error a plain .mjs host script without type declarations
import { claimPlan } from '../../../hosts/codex/bin/work.mjs';
import { composeBrief } from '../../../src/brief/compose.js';
import type { Launch } from '../../../src/state/store.js';
import { planFromPreview } from '../../../src/worker/loop.js';
import { makeHarness, type Harness } from '../../loop/harness.js';

type Json = Record<string, unknown>;

const KEY = 'k'.repeat(24);
const OTHER_KEY = 'z'.repeat(24);
const TOKEN = 'worker-credential-aaaaaaaaaaaa';
const OTHER_TOKEN = 'worker-credential-bbbbbbbbbbbb';
const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
const codexEntry = (model: string) => ({ runner: 'codex', author: 'openai', model, effortControl: { kind: 'levels', levels: [...ALL, 'ultra'] } });
const claudeEntry = (model: string) => ({ runner: 'claude-code', author: 'anthropic', model, effortControl: { kind: 'levels', levels: ALL } });
const CODEX_PROFILE: Json = { protocol: 1, runner: 'codex', inventory: [codexEntry('gpt-6.2-astra'), codexEntry('gpt-6.2-sol'), codexEntry('gpt-6-luna')] };
const CLAUDE_PROFILE: Json = { protocol: 1, runner: 'claude-code', inventory: [claudeEntry('claude-opus-5-5')] };
const BOTH = [
  { runner: 'claude-code', provider: 'anthropic' },
  { runner: 'codex', provider: 'openai' },
];
const POLICY: Json = { mode: 'pull-equivalent', allowedTargets: BOTH };
const GRAPH = `nodes:
  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }
  - { id: T2, deps: [], description: d, acceptanceCriteria: [a] }
`;

/** The operator changes: equivalence off, or the Codex target narrowed out of allowedTargets. */
const CHANGES = {
  'policy off': { ...POLICY, mode: 'off' },
  'codex target removed': { ...POLICY, allowedTargets: [BOTH[0]] },
} as const;
const REFUSAL: Record<keyof typeof CHANGES, string> = { 'policy off': 'negotiationUnavailable', 'codex target removed': 'disallowedTarget' };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function parked(): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-ppe-7-2-'));
  dirs.push(dir);
  const h = makeHarness({
    graph: GRAPH,
    dir,
    config: {
      leaseTtlMs: 60_000,
      runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never },
      health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 },
      budgets: { maxLaunchMs: 0, maxRunCostUsd: 0 },
    },
  });
  await h.orch.tick();
  // The prepared worktree's source brief and leftover runner config, as preparation writes them.
  for (const l of h.store.listLaunches({ status: 'claimable' })) {
    const orch = path.join(l.worktree, '.orchestrator');
    mkdirSync(orch, { recursive: true });
    const { markdown, json } = composeBrief(h.orch.briefInput(l), { fallbackPath: path.join(orch, 'report.json') });
    writeFileSync(path.join(orch, 'brief.json'), JSON.stringify(json, null, 2));
    writeFileSync(path.join(orch, 'brief.md'), markdown);
  }
  expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId).sort()).toEqual(['T1', 'T2']);
  return h;
}

const negotiate = (h: Harness, over: { workerId?: string; key?: string; credential?: string; profile?: Json; taskId?: string } = {}) =>
  h.orch.claim({
    workerId: over.workerId ?? 'codex-1',
    runner: 'codex',
    credential: over.credential ?? TOKEN,
    ...(over.taskId ? { taskId: over.taskId } : {}),
    negotiation: { executionProfile: over.profile ?? CODEX_PROFILE, claimKey: over.key ?? KEY },
  });
const preview = (h: Harness, workerId = 'codex-1', profile: Json = CODEX_PROFILE) => h.orch.previewClaims({ workerId, runner: profile['runner'], executionProfile: profile });
const launchOf = (h: Harness, taskId = 'T1'): Launch => [...h.store.listLaunches({ taskId })].sort((a, b) => a.launchNo - b.launchNo).at(-1)!;
const count = (h: Harness, kind: string) => h.store.listEvents({ kind }).length;

/** What recovery must never allocate again: launches, reservations, bindings, claims and attempts. */
function allocation(h: Harness) {
  return {
    launches: h.store.listLaunches().length,
    reserved: count(h, 'launch.bindingReserved'),
    bound: count(h, 'launch.profileBound'),
    claimed: count(h, 'launch.claimed'),
    attempts: h.store.listLaunches().map((l) => `${l.taskId}:${l.attempt}:${l.launchNo}`).sort(),
  };
}

type State = 'pending' | 'held' | 'lost 200';

/** Bring T1 to `state` for codex-1: reserved (202), bound and live but not handed over, or handed over with the 200 lost. */
async function reach(h: Harness, state: State): Promise<{ bindingId: string; token?: string }> {
  const first = await negotiate(h, { taskId: 'T1' });
  expect(first.status, JSON.stringify(first.body)).toBe(202);
  const bindingId = String(first.body['bindingId']);
  if (state === 'pending') return { bindingId };
  await h.orch.settleNegotiatedBindings();
  expect(launchOf(h)).toMatchObject({ status: 'live', worker: { id: 'codex-1' } });
  expect(launchOf(h).binding?.bindingId).toBe(bindingId);
  if (state === 'held') return { bindingId };
  // The handover happened; its answer never reached the worker.
  const lost = await negotiate(h);
  expect(lost.status).toBe(200);
  expect(launchOf(h).binding?.deliveredAt).toBeDefined();
  return { bindingId, token: String(lost.body['token']) };
}

describe('PPE 7.2: the original owner recovers its negotiated claim across policy changes; new claims honor the policy', () => {
  for (const [change, policy] of Object.entries(CHANGES) as Array<[keyof typeof CHANGES, Json]>) {
    for (const state of ['pending', 'held', 'lost 200'] as State[]) {
      it(`${change}, ${state}: preview offers recovery, the owner's repeat continues, nothing new is allocated, nobody else gets it`, async () => {
        const h = await parked();
        const { bindingId, token } = await reach(h, state);
        expect(h.orch.setConfig({ profileEquivalence: policy })).toMatchObject({ ok: true });
        expect(h.orch.effective().profileEquivalence.value).toMatchObject({ mode: policy['mode'] });
        const before = allocation(h);

        // Discovery: the owner's preview answers 200 with its record, new work is refused for the policy in force.
        const pv = preview(h);
        expect(pv.status, JSON.stringify(pv.body)).toBe(200);
        expect(pv.body['negotiation']).toMatchObject({ requested: true, available: false, code: REFUSAL[change] });
        expect(pv.body['recovery']).toEqual({ claim: 'negotiated', state: state === 'pending' ? 'pending' : 'held', launchId: launchOf(h).launchId, taskId: 'T1', bindingId });
        expect(pv.body['verdict']).toBe('claim');
        expect((pv.body['counts'] as Json)['claimable']).toBe(1);
        // T2 is new, unbound work: a narrowed profile is offered nothing; with equivalence off it is exact Claude work,
        // which a Codex worker does not take.
        expect((pv.body['eligible'] as Json[]).map((e) => e['taskId'])).toEqual([]);
        expect(pv.body['reserved']).toEqual([]);
        // The preview carries no secret: no launch token, worktree, brief or claim key.
        const text = JSON.stringify(pv.body);
        for (const secret of [launchOf(h).token, KEY, TOKEN, launchOf(h).worktree]) expect(text).not.toContain(secret);
        // Planning: local and remote both send the negotiated claim, not an exact one.
        expect(claimPlan(pv.body)).toEqual({ claim: 'negotiated' });
        expect(planFromPreview(pv.body)).toEqual({ kind: 'negotiated' });
        expect(planFromPreview(pv.body, 'T1')).toEqual({ kind: 'negotiated' });

        // Unauthorized: another worker id, a wrong key, a wrong credential, and the owner's exact request get no token.
        const other = preview(h, 'codex-2');
        if (change === 'codex target removed') expect(other.body['code']).toBe('disallowedTarget');
        else expect(other.body).not.toHaveProperty('recovery');
        for (const r of [
          await negotiate(h, { workerId: 'codex-2' }),
          await negotiate(h, { key: OTHER_KEY }),
          await negotiate(h, { credential: OTHER_TOKEN }),
          await h.orch.claim({ workerId: 'codex-1', runner: 'codex', credential: TOKEN }),
          await h.orch.claim({ workerId: 'codex-2', runner: 'codex', taskId: 'T1' }),
        ]) {
          expect(r.status).not.toBe(200);
          expect(r.status).not.toBe(202);
          expect(JSON.stringify(r.body)).not.toContain(launchOf(h).token);
        }
        expect((await negotiate(h, { key: OTHER_KEY })).body['code']).toBe('claimNotOwned');
        expect((await h.orch.claim({ workerId: 'codex-1', runner: 'codex', credential: TOKEN })).body['code']).toBe('claimNotOwned');
        // New unbound work honors the policy in force: a fresh worker's negotiated claim is refused, T2 stays unreserved.
        const fresh = await negotiate(h, { workerId: 'codex-3', taskId: 'T2' });
        expect(fresh.status).toBe(409);
        expect(fresh.body['code']).toBe(REFUSAL[change]);
        expect(launchOf(h, 'T2').pendingBinding).toBeUndefined();
        expect(allocation(h)).toEqual(before);

        // The owner continues: the same reservation, then the same launch and token.
        let r = await negotiate(h);
        if (state === 'pending') {
          expect(r.status).toBe(202);
          expect(r.body).toMatchObject({ repeated: true, bindingId });
          await h.orch.settleNegotiatedBindings();
          r = await negotiate(h);
        }
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.body).toMatchObject({ repeated: true, launchId: launchOf(h).launchId, taskId: 'T1', runner: 'codex', binding: { bindingId } });
        expect(r.body['token']).toBe(launchOf(h).token);
        if (token) expect(r.body['token']).toBe(token);
        // Once bound, the preview still names the held record, and still says negotiated.
        const after = preview(h);
        expect(after.status).toBe(200);
        expect(after.body['recovery']).toMatchObject({ state: 'held', bindingId });
        expect(claimPlan(after.body)).toEqual({ claim: 'negotiated' });

        // Nothing was allocated by recovery: no other launch, reservation, binding, claim or attempt.
        const done = allocation(h);
        expect(done.launches).toBe(before.launches);
        expect(done.reserved).toBe(1);
        expect(done.bound).toBe(1);
        expect(done.attempts).toEqual(before.attempts);
        expect(h.store.listLaunches({ taskId: 'T1' })).toHaveLength(1);
        expect(launchOf(h, 'T2')).toMatchObject({ status: 'claimable' });
        expect(launchOf(h, 'T2').pendingBinding).toBeUndefined();
      });
    }
  }

  it('a changed execution profile recovers nothing: the narrowed preview refuses it, and the claim answers profileChanged', async () => {
    const h = await parked();
    await reach(h, 'held');
    h.orch.setConfig({ profileEquivalence: CHANGES['codex target removed'] });
    const narrower: Json = { protocol: 1, runner: 'codex', inventory: [codexEntry('gpt-6.2-astra')] };
    expect(preview(h, 'codex-1', narrower).body['code']).toBe('disallowedTarget');
    expect((await negotiate(h, { profile: narrower })).body['code']).toBe('profileChanged');
  });

  it('a mode change on a live binding keeps its recovery; a pending one cannot be stranded by a mode change', async () => {
    const h = await parked();
    const { bindingId } = await reach(h, 'pending');
    // A spawn path while a binding is pending is refused (task 3.5), so the reservation is never stranded by a mode change.
    expect(h.orch.setMode('mixed').ok).toBe(false);
    await h.orch.settleNegotiatedBindings();
    expect(h.orch.setMode('mixed')).toEqual({ ok: true });
    const pv = preview(h);
    expect(pv.status).toBe(200);
    expect(pv.body['negotiation']).toMatchObject({ available: false, code: 'negotiationUnavailable' });
    expect(pv.body['recovery']).toMatchObject({ state: 'held', bindingId });
    expect(claimPlan(pv.body)).toEqual({ claim: 'negotiated' });
    expect(planFromPreview(pv.body)).toEqual({ kind: 'negotiated' });
    const r = await negotiate(h);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ launchId: launchOf(h).launchId, binding: { bindingId } });
    expect((await negotiate(h, { workerId: 'codex-3', taskId: 'T2' })).body['code']).toBe('negotiationUnavailable');
  });

  it('a held exact launch: after its target is narrowed away the preview still answers, and the exact claim hands it back to its worker id only', async () => {
    const h = await parked();
    const exact = await h.orch.claim({ workerId: 'cl-1', runner: 'claude-code', taskId: 'T1' });
    expect(exact.status).toBe(200);
    expect(launchOf(h).binding).toBeUndefined();
    h.orch.setConfig({ profileEquivalence: { ...POLICY, allowedTargets: [BOTH[1]] } });
    const pv = preview(h, 'cl-1', CLAUDE_PROFILE);
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body['held']).toMatchObject({ taskId: 'T1' });
    expect(pv.body).not.toHaveProperty('recovery');
    expect(pv.body['eligible']).toEqual([]);
    expect(claimPlan(pv.body)).toEqual({ claim: 'exact' });
    expect(planFromPreview(pv.body)).toEqual({ kind: 'negotiated', then: 'exact' });
    // The negotiated request is refused by the narrowed policy (the remote loop then claims exactly), and the exact claim
    // returns the held launch to its own worker id.
    expect((await h.orch.claim({ workerId: 'cl-1', runner: 'claude-code', negotiation: { executionProfile: CLAUDE_PROFILE, claimKey: KEY } })).body['code']).toBe('disallowedTarget');
    const again = await h.orch.claim({ workerId: 'cl-1', runner: 'claude-code' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ repeated: true, launchId: launchOf(h).launchId, token: launchOf(h).token });
    // A worker without a held launch and a disallowed profile is refused, as before.
    expect(preview(h, 'cl-2', CLAUDE_PROFILE).body['code']).toBe('disallowedTarget');
  });
});

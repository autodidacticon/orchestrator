/**
 * provider-profile-equivalence task 3.2: exclusive reservation and negotiated-claim idempotency bound to the
 * credential, the claim key and the execution-profile digest. On the SQLite store, the journaled store over a SQLite
 * sink, and the journaled store over Postgres (skipped without one):
 * - two providers racing for one parked launch yield one reservation, one ownership grant and one effective profile,
 *   both when the claims serialize and when the competitor lands between the loser's choice and its transaction;
 * - a repeat with a changed execution profile gets 409 `profileChanged` and replaces nothing;
 * - a legacy-shaped request (workerId alone), a wrong key or a wrong credential never gets a negotiated token;
 * - a matching repeat gets the same binding and token even after the matrix policy changed;
 * - exact idempotency per worker id is unchanged for exact launches (M6 GH-34-p3 is not taken on here).
 *
 * Completion of a binding (artifacts, then live with the lease) is task 3.4. Until it lands no production path writes
 * `Launch.binding`, so `complete()` below writes exactly what 3.4 must: in one transaction, `binding:
 * completeBinding(pending, now)`, `pendingBinding` cleared, the launch live with its worker, and the task's lease.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { ConfigInput } from '../../../src/config.js';
import { completeBinding, credentialHashOf, ownershipRefusal, parseNegotiation, sameCredential } from '../../../src/launch/negotiation.js';
import type { Launch, Store } from '../../../src/state/store.js';
import { type Backend, backends } from '../../state/backends.js';
import { makeHarness, type Harness } from '../../loop/harness.js';

type Json = Record<string, unknown>;

const KEY = 'k'.repeat(24);
const OTHER_KEY = 'z'.repeat(24);
const TOKEN = 'worker-credential-aaaaaaaaaaaa';
const OTHER_TOKEN = 'worker-credential-bbbbbbbbbbbb';
const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
const claudeEntry = (model: string) => ({ runner: 'claude-code', author: 'anthropic', model, effortControl: { kind: 'levels', levels: ALL } });
const codexEntry = (model: string) => ({ runner: 'codex', author: 'openai', model, effortControl: { kind: 'levels', levels: [...ALL, 'ultra'] } });
const CODEX_PROFILE: Json = { protocol: 1, runner: 'codex', inventory: [codexEntry('gpt-6.2-astra'), codexEntry('gpt-6.2-sol'), codexEntry('gpt-6-luna')] };
/** The same worker with a narrower inventory: another execution-profile digest. */
const CODEX_CHANGED: Json = { protocol: 1, runner: 'codex', inventory: [codexEntry('gpt-6.2-astra')] };
const CLAUDE_PROFILE: Json = { protocol: 1, runner: 'claude-code', inventory: [claudeEntry('claude-opus-5-5'), claudeEntry('claude-sonnet-5-5')] };
const ALLOWED = [
  { runner: 'claude-code', provider: 'anthropic' },
  { runner: 'codex', provider: 'openai' },
];
const POLICY: Json = { mode: 'pull-equivalent', allowedTargets: ALLOWED };

const neg = (extra: Json = {}): Json => ({ executionProfile: CODEX_PROFILE, claimKey: KEY, ...extra });

const GRAPH = `nodes:
  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }
  - { id: T2, deps: [], description: d, acceptanceCriteria: [a] }
`;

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

async function parked(b: Backend, config: ConfigInput = {}): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-ppe-3-2-'));
  dirs.push(dir);
  const store = await b.open(dir);
  opened.push(store);
  const h = makeHarness({
    graph: GRAPH,
    store,
    dir: path.join(dir, 'data'),
    config: {
      leaseTtlMs: 60_000,
      ...config,
      runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never, ...(config.runner ?? {}) },
      health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 },
      budgets: { maxLaunchMs: 0, maxRunCostUsd: 0 },
    },
  });
  await h.orch.tick();
  expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId).sort()).toEqual(['T1', 'T2']);
  return h;
}

function snapshot(h: Harness): { launches: Launch[]; entries: unknown; events: number } {
  return { launches: h.store.listLaunches(), entries: [...h.store.allEntries()].sort(), events: h.store.latestEventSeq() };
}

/** What task 3.4's completion must write: the frozen binding, live with its worker, and the task's lease. */
function complete(h: Harness, launchId: string): Launch {
  const l = h.store.getLaunch(launchId)!;
  const pb = l.pendingBinding!;
  const now = h.orch.now();
  const entry = h.store.getEntry(l.taskId)!;
  h.store.transaction(() => {
    h.store.updateLaunch(launchId, { status: 'live', pendingBinding: undefined, binding: completeBinding(pb, now), worker: { id: pb.workerId, claimedAt: now }, progressAt: now, lastSignal: 'claimed' });
    h.store.setEntry(l.taskId, { ...entry, lease: { ...entry.lease!, claimedAt: now, expiresAt: now + 60_000 }, updatedAt: now });
  });
  return h.store.getLaunch(launchId)!;
}

/** Arm a hook that runs once, just before the next store transaction: a competitor landing between choice and write. */
function beforeNextTransaction(store: Store, hook: () => void): () => void {
  const orig = store.transaction.bind(store);
  let armed = true;
  store.transaction = (<T>(fn: () => T): T => {
    if (armed) {
      armed = false;
      hook();
    }
    return orig(fn);
  }) as Store['transaction'];
  return () => {
    store.transaction = orig;
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Pure ownership rule

describe('ownership of a negotiated binding (pure)', () => {
  const req = (p: Json) => {
    const r = parseNegotiation(p);
    if (!r.ok || !r.value) throw new Error('fixture');
    return r.value;
  };
  const base = req(neg());
  const record = { keyHash: base.keyHash, credentialHash: credentialHashOf(TOKEN), executionProfileDigest: base.executionProfile.digest, workerId: 'w' } as never;
  const at = { launchId: 'L1', taskId: 'T1' };

  it('requires the same credential and key (one answer for either), then the same profile digest', () => {
    expect(ownershipRefusal(record, base, credentialHashOf(TOKEN), at)).toBeUndefined();
    expect(ownershipRefusal(record, req(neg({ claimKey: OTHER_KEY })), credentialHashOf(TOKEN), at)?.body.code).toBe('claimNotOwned');
    expect(ownershipRefusal(record, base, credentialHashOf(OTHER_TOKEN), at)?.body.code).toBe('claimNotOwned');
    expect(ownershipRefusal(record, base, undefined, at)?.body.code).toBe('claimNotOwned');
    // Both mismatches read the same, so a caller cannot tell which secret it got wrong.
    expect(ownershipRefusal(record, base, undefined, at)?.body.error).toBe(ownershipRefusal(record, req(neg({ claimKey: OTHER_KEY })), credentialHashOf(TOKEN), at)?.body.error);
    expect(ownershipRefusal(record, req(neg({ executionProfile: CODEX_CHANGED })), credentialHashOf(TOKEN), at)).toMatchObject({ status: 409, body: { code: 'profileChanged' } });
  });

  it('an empty credential records no hash; both absent match, one absent refuses', () => {
    expect(credentialHashOf('')).toBeUndefined();
    expect(credentialHashOf(undefined)).toBeUndefined();
    expect(sameCredential({}, undefined)).toBe(true);
    expect(sameCredential({}, credentialHashOf(TOKEN))).toBe(false);
    expect(sameCredential({ credentialHash: credentialHashOf(TOKEN) }, undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// On every backend

for (const b of backends) {
  describe.skipIf(!b.available)(`task 3.2 on ${b.name}`, () => {
    it('two providers racing for one parked launch: one reservation, one grant, one effective profile', async () => {
      const h = await parked(b);
      const t1 = h.store.listLaunches({ taskId: 'T1' })[0]!;
      const [claude, codex] = await Promise.all([
        h.orch.claim({ workerId: 'claude-1', taskId: 'T1', credential: TOKEN, negotiation: neg({ executionProfile: CLAUDE_PROFILE }) }),
        h.orch.claim({ workerId: 'codex-1', taskId: 'T1', credential: TOKEN, negotiation: neg({ claimKey: OTHER_KEY }) }),
      ]);
      expect([claude.status, codex.status].sort()).toEqual([202, 409]);
      const winner = claude.status === 202 ? 'claude-1' : 'codex-1';
      const loser = claude.status === 202 ? codex : claude;
      expect(loser.body).toMatchObject({ code: 'reserved' });
      expect(loser.body['token']).toBeUndefined();
      expect(h.store.listEvents({ kind: 'launch.bindingReserved' })).toHaveLength(1);
      const reserved = h.store.getLaunch(t1.launchId)!;
      expect(reserved.pendingBinding!.workerId).toBe(winner);
      // The grant: once the winner's binding completes, the launch is live with one effective profile and the loser can
      // neither reserve nor take it.
      const live = complete(h, t1.launchId);
      expect(live.worker!.id).toBe(winner);
      const late = await h.orch.claim({ workerId: winner === 'claude-1' ? 'codex-1' : 'claude-1', taskId: 'T1', credential: TOKEN, negotiation: winner === 'claude-1' ? neg({ claimKey: OTHER_KEY }) : neg({ executionProfile: CLAUDE_PROFILE }) });
      expect(late).toMatchObject({ status: 409, body: { code: 'notClaimable' } });
      expect(h.store.listLaunches({ status: 'live' }).map((l) => l.launchId)).toEqual([t1.launchId]);
      expect(h.store.getLaunch(t1.launchId)!.binding!.target).toEqual(reserved.pendingBinding!.target);
      await b.check(h.store);
    });

    it('a competitor that lands between the choice and the transaction wins; the recheck refuses the other and writes nothing', async () => {
      const h = await parked(b);
      const t1 = h.store.listLaunches({ taskId: 'T1' })[0]!;
      let competitor: Promise<unknown> | undefined;
      const restore = beforeNextTransaction(h.store, () => {
        // The Codex worker's whole claim runs here, synchronously up to its own reservation.
        competitor = h.orch.claim({ workerId: 'codex-1', taskId: 'T1', credential: TOKEN, negotiation: neg({ claimKey: OTHER_KEY }) });
      });
      const claude = await h.orch.claim({ workerId: 'claude-1', taskId: 'T1', credential: TOKEN, negotiation: neg({ executionProfile: CLAUDE_PROFILE }) });
      restore();
      expect(await competitor).toMatchObject({ status: 202, body: { workerId: 'codex-1', launchId: t1.launchId } });
      expect(claude).toMatchObject({ status: 409, body: { code: 'reserved', launchId: t1.launchId } });
      expect(h.store.listEvents({ kind: 'launch.bindingReserved' })).toHaveLength(1);
      expect(h.store.getLaunch(t1.launchId)!.pendingBinding).toMatchObject({ workerId: 'codex-1', target: { runner: 'codex' } });
      // An exact claimant racing a negotiated reservation the same way is refused by the exact grant's recheck.
      const t2 = h.store.listLaunches({ taskId: 'T2' })[0]!;
      let neg2: Promise<{ status: number }> | undefined;
      const restore2 = beforeNextTransaction(h.store, () => {
        neg2 = h.orch.claim({ workerId: 'codex-2', taskId: 'T2', credential: TOKEN, negotiation: neg() });
      });
      const exact = await h.orch.claim({ workerId: 'claude-2', taskId: 'T2' });
      restore2();
      expect((await neg2!).status).toBe(202);
      expect(exact).toMatchObject({ status: 409, body: { code: 'reserved', launchId: t2.launchId } });
      expect(exact.body['token']).toBeUndefined();
      expect(h.store.getLaunch(t2.launchId)).toMatchObject({ status: 'claimable', pendingBinding: { workerId: 'codex-2' } });
      await b.check(h.store);
    });

    it('the reservation transaction rechecks the policy mode, the policy revision and the run mode; a change in between writes nothing', async () => {
      const h = await parked(b);
      const changes: Array<[string, () => void, string]> = [
        ['policy off', () => h.store.setKv('config.overrides', JSON.stringify({ profileEquivalence: { mode: 'off' } })), 'negotiationUnavailable'],
        ['policy replaced', () => h.store.setKv('config.overrides', JSON.stringify({ profileEquivalence: { mode: 'pull-equivalent', allowedTargets: [ALLOWED[1]] } })), 'stalePolicy'],
        ['mode mixed', () => h.orch.setMode('mixed'), 'negotiationUnavailable'],
      ];
      for (const [name, change, code] of changes) {
        h.store.setKv('config.overrides', JSON.stringify({}));
        h.orch.setMode('pull');
        const before = snapshot(h);
        const restore = beforeNextTransaction(h.store, change);
        const r = await h.orch.claim({ workerId: 'codex-1', taskId: 'T1', credential: TOKEN, negotiation: neg() });
        restore();
        expect(r.status, name).toBe(409);
        expect(r.body['code'], name).toBe(code);
        expect(h.store.listLaunches(), name).toEqual(before.launches);
        expect(h.store.listEvents({ kind: 'launch.bindingReserved' }), name).toEqual([]);
      }
      await b.check(h.store);
    });

    it('a changed execution profile gets 409 profileChanged, pending or bound, and replaces nothing', async () => {
      const h = await parked(b);
      const r = await h.orch.claim({ workerId: 'codex-1', credential: TOKEN, negotiation: neg() });
      expect(r.status).toBe(202);
      const launchId = String(r.body['launchId']);
      let before = snapshot(h);
      const pending = await h.orch.claim({ workerId: 'codex-1', credential: TOKEN, negotiation: neg({ executionProfile: CODEX_CHANGED }) });
      expect(pending).toMatchObject({ status: 409, body: { code: 'profileChanged', launchId } });
      expect(snapshot(h)).toEqual(before);
      complete(h, launchId);
      before = snapshot(h);
      const bound = await h.orch.claim({ workerId: 'codex-1', credential: TOKEN, negotiation: neg({ executionProfile: CODEX_CHANGED }) });
      expect(bound).toMatchObject({ status: 409, body: { code: 'profileChanged', launchId } });
      expect(bound.body['token']).toBeUndefined();
      expect(snapshot(h)).toEqual(before);
      await b.check(h.store);
    });

    it('a legacy-shaped request, a wrong key or a wrong credential never retrieves a negotiated token', async () => {
      const h = await parked(b);
      const r = await h.orch.claim({ workerId: 'codex-1', credential: TOKEN, negotiation: neg() });
      const launchId = String(r.body['launchId']);
      const token = h.store.getLaunch(launchId)!.token;
      const attempts: Array<[string, Parameters<Harness['orch']['claim']>[0]]> = [
        ['workerId alone', { workerId: 'codex-1' }],
        ['workerId and task', { workerId: 'codex-1', taskId: h.store.getLaunch(launchId)!.taskId }],
        ['workerId and runner', { workerId: 'codex-1', runner: 'claude-code' }],
        ['wrong key', { workerId: 'codex-1', credential: TOKEN, negotiation: neg({ claimKey: OTHER_KEY }) }],
        ['wrong credential', { workerId: 'codex-1', credential: OTHER_TOKEN, negotiation: neg() }],
        ['no credential', { workerId: 'codex-1', negotiation: neg() }],
      ];
      const probe = async (phase: string): Promise<void> => {
        const before = snapshot(h);
        for (const [name, args] of attempts) {
          const a = await h.orch.claim(args);
          expect(a.status, `${phase}: ${name}`).toBe(409);
          expect(a.body['code'], `${phase}: ${name}`).toBe('claimNotOwned');
          expect(JSON.stringify(a.body), `${phase}: ${name}`).not.toContain(token);
          expect(snapshot(h), `${phase}: ${name}`).toEqual(before);
        }
      };
      await probe('pending');
      complete(h, launchId);
      await probe('bound');
      // The owner presenting all three gets its launch and token back, repeated, with the public binding.
      const own = await h.orch.claim({ workerId: 'codex-1', credential: TOKEN, negotiation: neg() });
      expect(own).toMatchObject({ status: 200, body: { repeated: true, launchId, token, workerId: 'codex-1' } });
      expect(own.body['binding']).toMatchObject({ state: 'bound', workerId: 'codex-1', target: { runner: 'codex', model: 'gpt-6.2-astra' } });
      expect(own.body['binding']).not.toHaveProperty('keyHash');
      expect(own.body['binding']).not.toHaveProperty('credentialHash');
      await b.check(h.store);
    });

    it('a matching repeat gets the same binding after the matrix policy changed, without resolving again', async () => {
      const h = await parked(b);
      const r = await h.orch.claim({ workerId: 'codex-1', credential: TOKEN, negotiation: neg({ graphRev: h.orch.graphRev(), policyDigest: h.orch.effective().profileEquivalence.digest }) });
      const launchId = String(r.body['launchId']);
      const pb = h.store.getLaunch(launchId)!.pendingBinding!;
      const sent = neg({ graphRev: h.orch.graphRev(), policyDigest: pb.policyDigest });
      // The policy changes: Codex is no longer an allowed target, so a fresh negotiation for this profile is refused.
      h.store.setKv('config.overrides', JSON.stringify({ profileEquivalence: { mode: 'pull-equivalent', allowedTargets: [ALLOWED[0]] } }));
      expect(h.orch.effective().profileEquivalence.digest).not.toBe(pb.policyDigest);
      const fresh = await h.orch.claim({ workerId: 'codex-9', credential: TOKEN, negotiation: neg({ claimKey: OTHER_KEY }) });
      expect(fresh.body['code']).toBe('disallowedTarget');
      // Pending: the same receipt.
      const again = await h.orch.claim({ workerId: 'codex-1', credential: TOKEN, negotiation: sent });
      expect(again).toMatchObject({ status: 202, body: { repeated: true, bindingId: pb.bindingId } });
      // Bound: the original effective profile and warning identity, and the token.
      complete(h, launchId);
      const events = h.store.latestEventSeq();
      const bound = await h.orch.claim({ workerId: 'codex-1', credential: TOKEN, negotiation: sent });
      expect(bound).toMatchObject({ status: 200, body: { repeated: true, launchId, token: h.store.getLaunch(launchId)!.token } });
      expect(bound.body['binding']).toMatchObject({ bindingId: pb.bindingId, target: pb.target, warning: { id: pb.warning!.id }, policyDigest: pb.policyDigest });
      expect(h.store.latestEventSeq()).toBe(events);
      // Even with the policy switched off entirely the owner still gets its live launch back.
      h.store.setKv('config.overrides', JSON.stringify({ profileEquivalence: { mode: 'off' } }));
      expect((await h.orch.claim({ workerId: 'codex-1', credential: TOKEN, negotiation: sent })).status).toBe(200);
      await b.check(h.store);
    });

    it('exact launches keep per-worker-id idempotency; a worker holding one still learns first that negotiation is off', async () => {
      const h = await parked(b);
      const exact = await h.orch.claim({ workerId: 'claude-1' });
      expect(exact.status).toBe(200);
      const again = await h.orch.claim({ workerId: 'claude-1' });
      expect(again).toMatchObject({ status: 200, body: { repeated: true, launchId: exact.body['launchId'], token: exact.body['token'] } });
      // Negotiating while holding an exact launch: workerHoldsLaunch under an enabled policy, negotiationUnavailable first when off.
      expect((await h.orch.claim({ workerId: 'claude-1', credential: TOKEN, negotiation: neg({ executionProfile: CLAUDE_PROFILE }) })).body['code']).toBe('workerHoldsLaunch');
      h.store.setKv('config.overrides', JSON.stringify({ profileEquivalence: { mode: 'off' } }));
      expect((await h.orch.claim({ workerId: 'claude-1', credential: TOKEN, negotiation: neg({ executionProfile: CLAUDE_PROFILE }) })).body['code']).toBe('negotiationUnavailable');
      await b.check(h.store);
    });

    it('one worker reserves at most one launch, and the bound record survives a restart', async () => {
      const h = await parked(b);
      const r = await h.orch.claim({ workerId: 'codex-1', credential: TOKEN, negotiation: neg() });
      expect((await h.orch.claim({ workerId: 'codex-1', taskId: 'T2', credential: TOKEN, negotiation: neg() })).body['code']).toBe('workerHoldsLaunch');
      expect(h.store.listLaunches().filter((l) => l.pendingBinding)).toHaveLength(1);
      const live = complete(h, String(r.body['launchId']));
      expect(live.binding).toMatchObject({ state: 'bound', credentialHash: credentialHashOf(TOKEN) });
      expect(live.binding).not.toHaveProperty('expiresAt');
      expect(live).not.toHaveProperty('pendingBinding');
      await b.check(h.store);
      const dir = dirs.at(-1)!;
      const reopened = await b.reopen(h.store, dir);
      opened.push(reopened);
      expect(reopened.getLaunch(live.launchId)!.binding).toEqual(live.binding);
      await b.check(reopened);
    });
  });
}

/**
 * Negotiated claims, task 3.1 of provider-profile-equivalence: executionProfile/claimKey validation and the durable
 * pending-binding record on the launch document. Every refusal (invalid identities, wrong access, a runner filter the
 * profile contradicts, equivalence off or not pull, stale graph or policy revisions, disallowed targets) is answered
 * before any reservation and leaves launches, entries and events as they were, on the SQLite store, the journaled
 * store over a SQLite sink, and the journaled store over Postgres (skipped without one). A reservation is kept on the
 * launch document through a restart on each backend, excludes the launch from exact claims and the spawn pass while it
 * stands, and its answer carries no token. See openspec/changes/provider-profile-equivalence/specs/pull-runner.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { ConfigInput } from '../../src/config.js';
import { activeBinding, checkNegotiation, parseNegotiation, type PendingBinding, publicBinding } from '../../src/launch/negotiation.js';
import { spawnDueLaunches } from '../../src/loop/tick.js';
import { endpointPolicySchema } from '../../src/runner/equivalence.js';
import { contentDigest, parseExecutionProfile, parseProfileEquivalencePolicy } from '../../src/runner/equivalence.js';
import { endpointPolicyDigestOf } from '../../src/runner/endpoint-policy.js';
import { policyDigestOf } from '../../src/runner/equivalence-config.js';
import type { Launch, Store } from '../../src/state/store.js';
import { type Backend, backends } from '../state/backends.js';
import { makeHarness, type Harness } from './harness.js';

type Json = Record<string, unknown>;

const KEY = 'k'.repeat(24);
const OTHER_KEY = 'z'.repeat(24);
const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
const claudeEntry = (model: string) => ({ runner: 'claude-code', author: 'anthropic', model, effortControl: { kind: 'levels', levels: ALL } });
const codexEntry = (model: string) => ({ runner: 'codex', author: 'openai', model, effortControl: { kind: 'levels', levels: [...ALL, 'ultra'] } });
const CODEX_PROFILE: Json = { protocol: 1, runner: 'codex', inventory: [codexEntry('gpt-6.2-astra'), codexEntry('gpt-6.2-sol'), codexEntry('gpt-6-luna')] };
const CLAUDE_PROFILE: Json = { protocol: 1, runner: 'claude-code', inventory: [claudeEntry('claude-opus-5-5'), claudeEntry('claude-sonnet-5-5')] };
const OR = 'team-openrouter';
const OR_POLICY = { id: OR, route: 'gateway', servingProvider: 'openrouter', endpoints: ['deepseek', 'moonshotai'] };
const orEntry = (author: string, id: string) => ({
  runner: 'opencode',
  author,
  servingProvider: 'openrouter',
  endpointPolicy: OR,
  endpointPolicyDigest: endpointPolicyDigestOf(endpointPolicySchema.parse(OR_POLICY)),
  routeEnforcement: ['model-pin', 'provider-only', 'require-parameters', 'fallback-control'],
  model: `openrouter/${author}/${id}`,
  effortControl: { kind: 'levels', levels: ['low', 'high', 'max'] },
});
const ALLOWED = [
  { runner: 'claude-code', provider: 'anthropic' },
  { runner: 'codex', provider: 'openai' },
  { runner: 'opencode', provider: 'deepseek', servingProvider: 'openrouter', endpointPolicy: OR },
];
const POLICY: Json = { mode: 'pull-equivalent', allowedTargets: ALLOWED, endpointPolicies: [OR_POLICY] };

const policyOf = (p: Json) => {
  const r = parseProfileEquivalencePolicy(p);
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
};

const negotiation = (extra: Json = {}): Json => ({ executionProfile: CODEX_PROFILE, claimKey: KEY, ...extra });

// ---------------------------------------------------------------------------------------------------------------
// The pure protocol

describe('negotiation fields are validated together', () => {
  it('no negotiation field keeps the exact path; a revision alone is refused', () => {
    expect(parseNegotiation({})).toEqual({ ok: true, value: undefined });
    for (const k of ['graphRev', 'policyDigest']) {
      const r = parseNegotiation({ [k]: 'rev' });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.refusal).toMatchObject({ status: 400, body: { code: 'invalidNegotiation', field: k } });
    }
  });

  it('executionProfile and claimKey travel together', () => {
    const a = parseNegotiation({ executionProfile: CODEX_PROFILE });
    const b = parseNegotiation({ claimKey: KEY });
    expect(!a.ok && a.refusal.body.field).toBe('claimKey');
    expect(!b.ok && b.refusal.body.field).toBe('executionProfile');
  });

  it('refuses malformed claim keys, protocols, identities and digests, naming the field; the key itself is never kept', () => {
    const cases: Array<[Json, string]> = [
      [{ claimKey: 'short' }, 'claimKey'],
      [{ claimKey: 42 }, 'claimKey'],
      [{ claimKey: ` ${KEY} ` }, 'claimKey'],
      [{ executionProfile: 'codex' }, 'executionProfile'],
      [{ executionProfile: { ...CODEX_PROFILE, protocol: 2 } }, 'executionProfile.protocol'],
      [{ executionProfile: { ...CODEX_PROFILE, protocol: undefined } }, 'executionProfile.protocol'],
      // Invalid identities: an entry of another runner, an unsafe model id, a gateway entry without its policy digest.
      [{ executionProfile: { ...CODEX_PROFILE, inventory: [claudeEntry('claude-opus-5-5')] } }, 'executionProfile.inventory.0.runner'],
      [{ executionProfile: { ...CODEX_PROFILE, inventory: [codexEntry('gpt 6;rm -rf')] } }, 'executionProfile.inventory.0.model'],
      [{ executionProfile: { protocol: 1, runner: 'opencode', inventory: [{ ...orEntry('deepseek', 'deepseek-v4-pro-0813'), endpointPolicyDigest: undefined }] } }, 'executionProfile.inventory.0.endpointPolicyDigest'],
      [{ executionProfile: { ...CODEX_PROFILE, inventory: [] } }, 'executionProfile.inventory'],
      [{ executionProfile: { ...CODEX_PROFILE, digest: `sha256:${'0'.repeat(64)}` } }, 'executionProfile.digest'],
      [{ executionProfile: { ...CODEX_PROFILE, extra: true } }, 'executionProfile'],
      [{ graphRev: 'not a revision' }, 'graphRev'],
    ];
    for (const [patch, field] of cases) {
      const r = parseNegotiation(negotiation(patch));
      expect(r.ok, JSON.stringify(patch)).toBe(false);
      if (!r.ok) {
        expect(r.refusal.status).toBe(400);
        expect(r.refusal.body.code).toBe('invalidNegotiation');
        expect(r.refusal.body.field, JSON.stringify(patch)).toBe(field);
      }
    }
    const ok = parseNegotiation(negotiation({ graphRev: 'abc', policyDigest: `sha256:${'a'.repeat(64)}` }));
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(JSON.stringify(ok.value)).not.toContain(KEY);
      expect(ok.value!.keyHash).toMatch(/^[0-9a-f]{64}$/);
      expect(ok.value!.expected).toEqual({ graphRev: 'abc', policyDigest: `sha256:${'a'.repeat(64)}` });
      const { digest: _d, ...rest } = ok.value!.executionProfile;
      expect(ok.value!.executionProfile.digest).toBe(contentDigest(rest));
    }
  });

  it('a sent digest that matches the profile is accepted', () => {
    const p = parseExecutionProfile(CODEX_PROFILE);
    if (!p.ok) throw new Error('fixture');
    expect(parseNegotiation(negotiation({ executionProfile: { ...CODEX_PROFILE, digest: p.value.digest } })).ok).toBe(true);
  });
});

describe('a valid request is checked against the run', () => {
  const p = policyOf(POLICY);
  const ctx = { kinds: undefined, mode: 'pull' as const, policy: p.policy, policyDigest: p.digest, graphRev: 'g1' };
  const req = (patch: Json = {}) => {
    const r = parseNegotiation(negotiation(patch));
    if (!r.ok || !r.value) throw new Error('fixture');
    return r.value;
  };

  it('accepts an allowed profile under the revisions in force', () => {
    expect(checkNegotiation(req({ graphRev: 'g1', policyDigest: p.digest }), ctx)).toBeUndefined();
  });

  it('refuses a profile runner outside the request filter, then the mode gate, then stale revisions, then disallowed targets', () => {
    expect(checkNegotiation(req(), { ...ctx, kinds: ['claude-code'] })?.body).toMatchObject({ code: 'invalidNegotiation', field: 'executionProfile.runner' });
    expect(checkNegotiation(req(), { ...ctx, mode: 'mixed' })).toMatchObject({ status: 409, body: { code: 'negotiationUnavailable', mode: 'mixed' } });
    expect(checkNegotiation(req(), { ...ctx, mode: 'spawn' })?.body.code).toBe('negotiationUnavailable');
    const off = policyOf({});
    expect(checkNegotiation(req(), { ...ctx, policy: off.policy, policyDigest: off.digest })).toMatchObject({ status: 409, body: { code: 'negotiationUnavailable', policyMode: 'off' } });
    expect(checkNegotiation(req({ graphRev: 'g0' }), ctx)).toMatchObject({ status: 409, body: { code: 'staleGraph', graphRev: 'g1' } });
    expect(checkNegotiation(req({ policyDigest: `sha256:${'b'.repeat(64)}` }), ctx)).toMatchObject({ status: 409, body: { code: 'stalePolicy', policyDigest: p.digest } });
  });

  it('one allowed author behind a gateway does not authorize another, and a direct provider outside the policy is refused', () => {
    const kimi = req({ executionProfile: { protocol: 1, runner: 'opencode', inventory: [orEntry('deepseek', 'deepseek-v4-pro-0813'), orEntry('moonshotai', 'kimi-k3.1-pro')] } });
    expect(checkNegotiation(kimi, ctx)).toMatchObject({ status: 409, body: { code: 'disallowedTarget', field: 'executionProfile.inventory.1' } });
    const deepseek = req({ executionProfile: { protocol: 1, runner: 'opencode', inventory: [orEntry('deepseek', 'deepseek-v4-pro-0813')] } });
    expect(checkNegotiation(deepseek, ctx)).toBeUndefined();
    const narrow = policyOf({ ...POLICY, allowedTargets: [ALLOWED[0]] });
    expect(checkNegotiation(req(), { ...ctx, policy: narrow.policy, policyDigest: narrow.digest })).toMatchObject({ status: 409, body: { code: 'disallowedTarget', field: 'executionProfile.inventory.0' } });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The orchestrator, on each store backend

const dirs: string[] = [];
const opened: Array<{ b: Backend; store: Store }> = [];
afterEach(async () => {
  for (const { store } of opened.splice(0)) {
    try {
      store.close();
    } catch {
      /* closed by a reopen */
    }
  }
  for (const b of backends) await b.release();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
afterAll(async () => {
  for (const b of backends) await b.shutdown();
});

const GRAPH = `nodes:
  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }
  - { id: T2, deps: [], description: d, acceptanceCriteria: [a] }
`;

async function parked(b: Backend, config: ConfigInput = {}): Promise<{ h: Harness; dir: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-negotiation-'));
  dirs.push(dir);
  const store = await b.open(dir);
  opened.push({ b, store });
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
  return { h, dir };
}

/** What a refusal must leave unchanged: every launch row, every entry, and the event log. */
function snapshot(h: Harness): { launches: Launch[]; entries: unknown; events: number } {
  return { launches: h.store.listLaunches(), entries: [...h.store.allEntries()].sort(), events: h.store.latestEventSeq() };
}

for (const b of backends) {
  describe.skipIf(!b.available)(`negotiated claims on ${b.name}`, () => {
    it('refuses invalid identities, wrong access, stale revisions, disallowed targets and an off policy before any reservation', async () => {
      const { h } = await parked(b);
      const before = snapshot(h);
      const graphRev = h.orch.graphRev();
      const policyDigest = h.orch.effective().profileEquivalence.digest;
      const refusals: Array<[string, Parameters<Harness['orch']['claim']>[0], number, string]> = [
        ['invalid identity', { workerId: 'w1', negotiation: negotiation({ executionProfile: { ...CODEX_PROFILE, inventory: [claudeEntry('claude-opus-5-5')] } }) }, 400, 'invalidNegotiation'],
        ['bad digest', { workerId: 'w1', negotiation: negotiation({ executionProfile: { ...CODEX_PROFILE, digest: `sha256:${'0'.repeat(64)}` } }) }, 400, 'invalidNegotiation'],
        ['no claim key', { workerId: 'w1', negotiation: { executionProfile: CODEX_PROFILE } }, 400, 'invalidNegotiation'],
        ['runner filter', { workerId: 'w1', runner: 'claude-code', negotiation: negotiation() }, 400, 'invalidNegotiation'],
        ['stale graph', { workerId: 'w1', negotiation: negotiation({ graphRev: 'stale', policyDigest }) }, 409, 'staleGraph'],
        ['stale policy', { workerId: 'w1', negotiation: negotiation({ graphRev, policyDigest: `sha256:${'b'.repeat(64)}` }) }, 409, 'stalePolicy'],
        ['disallowed target', { workerId: 'w1', negotiation: negotiation({ executionProfile: { protocol: 1, runner: 'opencode', inventory: [orEntry('deepseek', 'deepseek-v4-pro-0813'), orEntry('moonshotai', 'kimi-k3.1-pro')] } }) }, 409, 'disallowedTarget'],
      ];
      for (const [name, args, status, code] of refusals) {
        const r = await h.orch.claim(args);
        expect(r.status, name).toBe(status);
        expect(r.body['code'], name).toBe(code);
        expect(r.body['token'], name).toBeUndefined();
        expect(snapshot(h), name).toEqual(before);
      }
      // Wrong access: a remote worker on a local run is refused by the existing access check, before negotiation.
      const remote = await h.orch.claim({ workerId: 'w1', access: 'remote', negotiation: negotiation() });
      expect(remote.status).toBe(409);
      expect(remote.body).toMatchObject({ access: 'remote', runAccess: 'local' });
      expect(snapshot(h)).toEqual(before);
      // Equivalence off (the default): a negotiated claim is refused; the exact path is unchanged.
      h.orch.store.setKv('config.overrides', JSON.stringify({ profileEquivalence: { mode: 'off' } }));
      const off = await h.orch.claim({ workerId: 'w1', negotiation: negotiation() });
      expect(off).toMatchObject({ status: 409, body: { code: 'negotiationUnavailable', policyMode: 'off' } });
      // Mixed mode: negotiation is pull only.
      h.orch.store.setKv('config.overrides', JSON.stringify({}));
      h.orch.setMode('mixed');
      expect((await h.orch.claim({ workerId: 'w1', negotiation: negotiation() })).body['code']).toBe('negotiationUnavailable');
      h.orch.setMode('pull');
      expect(h.store.listLaunches()).toEqual(before.launches);
      expect([...h.store.allEntries()].sort()).toEqual(before.entries);
      await b.check(h.store);
    });

    it('reserves a parked launch with a durable pending binding that survives a restart and carries no secret', async () => {
      const { h, dir } = await parked(b);
      const entriesBefore = [...h.store.allEntries()].sort();
      const graphRev = h.orch.graphRev();
      const policyDigest = h.orch.effective().profileEquivalence.digest;
      expect(policyDigest).toBe(policyDigestOf(policyOf(POLICY).policy));
      const r = await h.orch.claim({ workerId: 'codex-1', negotiation: negotiation({ graphRev, policyDigest }) });
      expect(r.status).toBe(202);
      const [t1] = h.store.listLaunches({ taskId: 'T1' });
      expect(r.body).toMatchObject({ ok: true, pending: true, repeated: false, launchId: t1!.launchId, taskId: 'T1', workerId: 'codex-1' });
      const text = JSON.stringify(r.body);
      expect(text).not.toContain(t1!.token);
      expect(text).not.toContain(KEY);
      expect(r.body['token']).toBeUndefined();
      expect(r.body['binding']).not.toHaveProperty('keyHash');
      // The launch stays parked and its task, lease and attempt are untouched; only the document gained the reservation.
      expect(t1).toMatchObject({ status: 'claimable', runner: 'claude-code', model: 'claude-opus-5-5' });
      expect(t1!.worker).toBeUndefined();
      expect([...h.store.allEntries()].sort()).toEqual(entriesBefore);
      const binding = t1!.pendingBinding!;
      expect(binding).toMatchObject({
        state: 'pending',
        bindingId: r.body['bindingId'],
        workerId: 'codex-1',
        access: 'local',
        protocol: 1,
        outcome: 'translated',
        source: { runner: 'claude-code', author: 'anthropic', model: 'claude-opus-5-5' },
        target: { runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', commitPolicy: 'daemon' },
        matrix: 'coding-v1',
        policyDigest,
        graphRev,
        expiresAt: binding.reservedAt + 60_000,
      });
      expect(binding.keyHash).toMatch(/^[0-9a-f]{64}$/);
      expect(binding.matrixDigest).toBe(h.orch.effective().profileEquivalence.matrixDigest);
      expect(binding.warning?.id).toMatch(/^pw-/);
      const ev = h.store.listEvents({ kind: 'launch.bindingReserved' });
      expect(ev).toHaveLength(1);
      expect(JSON.stringify(ev[0]!.payload)).not.toContain(binding.keyHash);
      expect(ev[0]!.payload).toEqual(JSON.parse(JSON.stringify(publicBinding(binding))));

      // Restart: the record reloads unchanged from the backend.
      await b.check(h.store);
      const reopened = await b.reopen(h.store, dir);
      opened.push({ b, store: reopened });
      expect(reopened.getLaunch(t1!.launchId)!.pendingBinding).toEqual(binding);
      await b.check(reopened);
    });

    it('a reservation excludes exact claims and the spawn pass until it expires; its worker gets the same receipt only with its key and profile', async () => {
      const { h } = await parked(b);
      const r = await h.orch.claim({ workerId: 'codex-1', taskId: 'T1', negotiation: negotiation() });
      expect(r.status).toBe(202);
      const t1 = h.store.listLaunches({ taskId: 'T1' })[0]!;

      // Repeats: same key and profile, the same receipt; another key, or the same key with another profile, nothing.
      const again = await h.orch.claim({ workerId: 'codex-1', negotiation: negotiation() });
      expect(again).toMatchObject({ status: 202, body: { repeated: true, bindingId: r.body['bindingId'], launchId: t1.launchId } });
      const before = snapshot(h);
      expect((await h.orch.claim({ workerId: 'codex-1', negotiation: negotiation({ claimKey: OTHER_KEY }) })).body['code']).toBe('claimNotOwned');
      expect((await h.orch.claim({ workerId: 'codex-1', negotiation: negotiation({ executionProfile: { ...CODEX_PROFILE, inventory: [codexEntry('gpt-6.2-astra')] } }) })).body['code']).toBe('profileChanged');
      // A legacy request naming the worker gets no token and nothing changes (3.2: the worker id of a negotiated
      // binding is refused as not owned, named task or not).
      const legacySame = await h.orch.claim({ workerId: 'codex-1', taskId: 'T1' });
      expect(legacySame).toMatchObject({ status: 409, body: { code: 'claimNotOwned' } });
      expect(snapshot(h)).toEqual(before);

      // Another negotiating worker cannot reserve T1 by name, and takes T2 instead.
      expect((await h.orch.claim({ workerId: 'codex-2', taskId: 'T1', negotiation: negotiation({ claimKey: OTHER_KEY }) })).body['code']).toBe('reserved');
      // A legacy worker skips the reserved launch.
      const legacy = await h.orch.claim({ workerId: 'claude-1' });
      expect(legacy).toMatchObject({ status: 200, body: { taskId: 'T2' } });

      // After expiry the reservation no longer excludes: an exact claim takes it and the stale record is cleared.
      h.advance(60_000 + 1);
      expect(activeBinding(h.store.getLaunch(t1.launchId)!, h.orch.now())).toBeUndefined();
      const after = await h.orch.claim({ workerId: 'claude-3' });
      expect(after).toMatchObject({ status: 200, body: { taskId: 'T1', token: t1.token } });
      expect(h.store.getLaunch(t1.launchId)).toMatchObject({ status: 'live', worker: { id: 'claude-3' } });
      expect(h.store.getLaunch(t1.launchId)!.pendingBinding).toBeUndefined();
      await b.check(h.store);
    });

    it('the spawn pass spawns an unreserved parked launch after its window but never a reserved one', async () => {
      const { h } = await parked(b, { runner: { claimWindowMs: 1000 } as never });
      const r = await h.orch.claim({ workerId: 'codex-1', taskId: 'T1', negotiation: negotiation() });
      expect(r.status).toBe(202);
      const t1 = h.store.listLaunches({ taskId: 'T1' })[0]!;
      const t2 = h.store.listLaunches({ taskId: 'T2' })[0]!;
      // Task 3.5: the change to mixed is refused while the reservation is pending, writing nothing.
      expect(h.orch.setMode('mixed')).toMatchObject({ ok: false, code: 'bindingPending', mode: 'pull' });
      expect(h.orch.effectiveMode()).toBe('pull');
      // Forced as a restart under a configured mixed mode would be, the spawn pass alone (the tick would roll the
      // reservation back first, task 3.5) still never spawns the reserved launch.
      h.store.setKv('runner.mode', 'mixed');
      h.sleep(2000);
      await spawnDueLaunches(h.orch);
      // T2's window elapsed and it left `claimable`; T1's elapsed too, but its reservation keeps it parked.
      expect(h.store.getLaunch(t2.launchId)!.status).not.toBe('claimable');
      expect(h.store.getLaunch(t1.launchId)).toMatchObject({ status: 'claimable', pendingBinding: { bindingId: r.body['bindingId'] } });
      expect(h.store.listEvents({ taskId: 'T1', kind: 'launch.spawned' })).toEqual([]);
      await b.check(h.store);
    });

    it('a worker whose profile matches the source binds exactly; an ineligible named task is refused with its reason', async () => {
      const { h } = await parked(b);
      const exact = await h.orch.claim({ workerId: 'claude-1', negotiation: negotiation({ executionProfile: CLAUDE_PROFILE }) });
      expect(exact.status).toBe(202);
      const b1 = h.store.getLaunch(String(exact.body['launchId']))!.pendingBinding!;
      expect(b1).toMatchObject({ outcome: 'exact', target: { runner: 'claude-code', model: 'claude-opus-5-5', effortAction: 'preserve', commitPolicy: 'agent' } });
      expect(b1.warning).toBeUndefined();
      // A worker that lists no target for the source's role cannot bind it: named, it is refused; unnamed, 404 with reasons.
      const luna = { protocol: 1, runner: 'codex', inventory: [codexEntry('gpt-6-luna')] };
      const named = await h.orch.claim({ workerId: 'codex-9', taskId: 'T2', negotiation: negotiation({ executionProfile: luna, claimKey: OTHER_KEY }) });
      expect(named).toMatchObject({ status: 409, body: { code: 'ineligible' } });
      const none = await h.orch.claim({ workerId: 'codex-9', negotiation: negotiation({ executionProfile: luna, claimKey: OTHER_KEY }) });
      expect(none).toMatchObject({ status: 404, body: { code: 'nothingEligible', paused: false } });
      expect((none.body['incompatible'] as Array<Json>).map((i) => i['taskId'])).toEqual(['T2']);
      expect(h.store.listLaunches({ taskId: 'T2' })[0]!.pendingBinding).toBeUndefined();
      await b.check(h.store);
    });

    it('an omission binding (effort null) and an exact record round-trip through the store unchanged', async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'orch-negotiation-doc-'));
      dirs.push(dir);
      let store = await b.open(dir);
      opened.push({ b, store });
      const binding: PendingBinding = {
        state: 'pending',
        bindingId: 'pb-1',
        workerId: 'oc-1',
        access: 'remote',
        keyHash: 'a'.repeat(64),
        protocol: 1,
        executionProfileDigest: `sha256:${'c'.repeat(64)}`,
        outcome: 'translated',
        target: { runner: 'opencode', author: 'qwen', model: 'openrouter/qwen/qwen3-coder-next', servingProvider: 'openrouter', endpointPolicy: OR, effort: null, effortControl: 'unadjustable', effortAction: 'omit', commitPolicy: 'agent' },
        ruleId: 'r-omit',
        matrix: 'coding-v1',
        matrixDigest: `sha256:${'d'.repeat(64)}`,
        policyDigest: `sha256:${'e'.repeat(64)}`,
        graphRev: 'g',
        reservedAt: 1,
        expiresAt: 2,
      };
      const launch: Launch = { launchId: 'L1', taskId: 'T1', attempt: 1, launchNo: 1, status: 'claimable', token: 'tok', branch: 'b', worktree: '', baseSha: 'a'.repeat(40), graphRev: 'g', createdAt: 1, pendingBinding: binding };
      const old: Launch = { ...launch, launchId: 'L0', token: 'tok0', pendingBinding: undefined };
      delete old.pendingBinding;
      store.createLaunch(old);
      store.createLaunch(launch);
      store.updateLaunch('L1', { progressAt: 5 });
      await b.check(store);
      store = await b.reopen(store, dir);
      opened.push({ b, store });
      expect(store.getLaunch('L1')!.pendingBinding).toEqual(binding);
      expect(store.getLaunch('L1')!.pendingBinding!.target.effort).toBeNull();
      // A row from before the record loads with none.
      expect(store.getLaunch('L0')).not.toHaveProperty('pendingBinding');
      store.updateLaunch('L1', { pendingBinding: undefined });
      expect(store.getLaunch('L1')).not.toHaveProperty('pendingBinding');
      await b.check(store);
    });
  });
}

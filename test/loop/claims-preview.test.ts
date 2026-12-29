/**
 * The claims preview, task 2.3 of provider-profile-equivalence: worker-specific eligibility and work verdicts decided by
 * the claim's own rule (the negotiated claim's resolver call, or the exact claim's runner filter), with nothing
 * allocated: no launch, token, lease, attempt, reservation, or event, and status workByKind unchanged. See
 * openspec/changes/provider-profile-equivalence/specs/pull-runner "Worker-specific claim preview" and "Alternate worker
 * discovery", and docs/claims-preview.md.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConfigInput } from '../../src/config.js';
import { markExhausted } from '../../src/limits/index.js';
import { endpointPolicySchema } from '../../src/runner/equivalence.js';
import { endpointPolicyDigestOf } from '../../src/runner/endpoint-policy.js';
import type { Launch } from '../../src/state/store.js';
import { makeHarness, type Harness } from './harness.js';

type Json = Record<string, unknown>;

const KEY = 'k'.repeat(24);
const OTHER_KEY = 'z'.repeat(24);
const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
const claudeEntry = (model: string) => ({ runner: 'claude-code', author: 'anthropic', model, effortControl: { kind: 'levels', levels: ALL } });
const codexEntry = (model: string) => ({ runner: 'codex', author: 'openai', model, effortControl: { kind: 'levels', levels: [...ALL, 'ultra'] } });
const CODEX_PROFILE: Json = { protocol: 1, runner: 'codex', inventory: [codexEntry('gpt-6.2-astra'), codexEntry('gpt-6.2-sol'), codexEntry('gpt-6-luna')] };
const CLAUDE_PROFILE: Json = { protocol: 1, runner: 'claude-code', inventory: [claudeEntry('claude-opus-5-5'), claudeEntry('claude-sonnet-5-5')] };
const LUNA_PROFILE: Json = { protocol: 1, runner: 'codex', inventory: [codexEntry('gpt-6-luna')] };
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

// T1 and T2 name Claude Code through the run kind; T3 names Codex; T4 is an exact Claude task.
const GRAPH = `nodes:
  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }
  - { id: T2, deps: [], description: d, acceptanceCriteria: [a] }
  - { id: T3, deps: [], description: d, acceptanceCriteria: [a], runner: codex, model: gpt-6.2-astra }
  - { id: T4, deps: [], description: d, acceptanceCriteria: [a], profilePolicy: exact }
`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function parked(policy: Json | null = POLICY, config: ConfigInput = {}): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-claims-preview-'));
  dirs.push(dir);
  const h = makeHarness({
    graph: GRAPH,
    dir,
    config: {
      leaseTtlMs: 60_000,
      ...config,
      runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, ...(policy ? { profileEquivalence: policy as never } : {}), ...(config.runner ?? {}) },
      health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 },
      budgets: { maxLaunchMs: 0, maxRunCostUsd: 0 },
    },
  });
  await h.orch.tick();
  expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId).sort()).toEqual(['T1', 'T2', 'T3', 'T4']);
  return h;
}

/** Everything a preview must leave unchanged: launches (tokens, workers, reservations), entries (leases, attempts), the event log, and the configuration overrides. */
function snapshot(h: Harness): { launches: Launch[]; entries: unknown; events: number; overrides: string | undefined } {
  return { launches: h.store.listLaunches(), entries: [...h.store.allEntries()].sort(), events: h.store.latestEventSeq(), overrides: h.store.getKv('config.overrides') };
}

const ids = (list: unknown): string[] => (list as Json[]).map((c) => String(c['taskId']));
const byTask = (list: unknown, id: string): Json => (list as Json[]).find((c) => c['taskId'] === id)!;

function noSecrets(h: Harness, body: Json): void {
  const text = JSON.stringify(body);
  for (const l of h.store.listLaunches()) expect(text).not.toContain(l.token);
  expect(text).not.toContain(KEY);
  expect(text).not.toContain('keyHash');
  expect(body['token']).toBeUndefined();
}

describe('claims preview: worker-specific eligibility under pull-equivalent', () => {
  it('a Codex worker sees translated Claude tasks, its exact Codex task, and the exact-policy refusal, while workByKind keeps its exact meaning and nothing is allocated', async () => {
    const h = await parked();
    const before = snapshot(h);
    const statusBefore = h.orch.status();
    const r = h.orch.previewClaims({ workerId: 'codex-1', runner: 'codex', executionProfile: CODEX_PROFILE });
    expect(r.status).toBe(200);
    const body = r.body;
    expect(body).toMatchObject({
      ok: true,
      preview: true,
      reservation: false,
      mode: 'pull',
      policyMode: 'pull-equivalent',
      graphRev: h.orch.graphRev(),
      policyDigest: h.orch.effective().profileEquivalence.digest,
      negotiation: { requested: true, available: true },
      claimWith: 'negotiated',
      verdict: 'claim',
      worker: { workerId: 'codex-1', access: 'local', runner: ['codex'], profileRunner: 'codex' },
    });
    expect(ids(body['eligible'])).toEqual(['T1', 'T2', 'T3']);
    expect(byTask(body['eligible'], 'T1')).toMatchObject({ claim: 'negotiated', outcome: 'translated', source: { runner: 'claude-code', model: 'claude-opus-5-5' }, effective: { runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', commitPolicy: 'daemon' } });
    expect(String((byTask(body['eligible'], 'T1')['warning'] as Json)['id'])).toMatch(/^pw-/);
    expect(byTask(body['eligible'], 'T3')).toMatchObject({ outcome: 'exact', effective: { runner: 'codex', model: 'gpt-6.2-astra', effortAction: 'preserve' } });
    expect(byTask(body['eligible'], 'T3')['warning']).toBeUndefined();
    expect(body['incompatible']).toEqual([expect.objectContaining({ taskId: 'T4', reason: 'exact-policy' })]);
    expect(body['counts']).toEqual({ claimable: 3, preparing: 0, working: 0 });
    noSecrets(h, body);

    // Nothing allocated, nothing logged; the legacy per-kind verdicts and counts are unchanged.
    expect(snapshot(h)).toEqual(before);
    const statusAfter = h.orch.status();
    expect(statusAfter.workByKind).toEqual(statusBefore.workByKind);
    expect(statusAfter.claimableByKind).toEqual(statusBefore.claimableByKind);
    expect(statusAfter.workByKind.codex).toEqual({ verdict: 'claim', claimable: 1, preparing: 0, working: 0 });
    expect(statusAfter.workByKind['claude-code']).toEqual({ verdict: 'claim', claimable: 3, preparing: 0, working: 0 });
  });

  it('the claim reserves exactly the first candidate the preview named, with the same effective profile and warning identity', async () => {
    const h = await parked();
    const p = h.orch.previewClaims({ workerId: 'codex-1', executionProfile: CODEX_PROFILE }).body;
    const first = (p['eligible'] as Json[])[0]!;
    const c = await h.orch.claim({ workerId: 'codex-1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY, graphRev: p['graphRev'], policyDigest: p['policyDigest'] } });
    expect(c.status).toBe(202);
    expect(c.body['launchId']).toBe(first['launchId']);
    const binding = h.store.getLaunch(String(first['launchId']))!.pendingBinding!;
    expect({ ...binding.target }).toEqual(first['effective']);
    expect(binding.outcome).toBe(first['outcome']);
    expect(binding.ruleId).toBe(first['ruleId']);
    expect(binding.warning).toEqual(first['warning']);
    // Its own reservation now reads as claimable work for it (a repeat answers with the receipt) and is not listed as a candidate.
    const again = h.orch.previewClaims({ workerId: 'codex-1', executionProfile: CODEX_PROFILE }).body;
    expect(again).toMatchObject({ verdict: 'claim', pendingBinding: { bindingId: c.body['bindingId'], workerId: 'codex-1' } });
    expect(again['pendingBinding']).not.toHaveProperty('keyHash');
    expect(ids(again['eligible'])).not.toContain(first['taskId']);
    expect(again['reserved']).toEqual([]);
    noSecrets(h, again);
  });

  it('per-worker counts overlap: two providers both count the same parked launches, and the sum is not fleet capacity', async () => {
    const h = await parked();
    const codex = h.orch.previewClaims({ workerId: 'codex-1', executionProfile: CODEX_PROFILE }).body;
    const claude = h.orch.previewClaims({ workerId: 'claude-1', executionProfile: CLAUDE_PROFILE }).body;
    expect(ids(claude['eligible'])).toEqual(['T1', 'T2', 'T3', 'T4']);
    expect(byTask(claude['eligible'], 'T3')).toMatchObject({ claim: 'negotiated', outcome: 'translated', source: { runner: 'codex', model: 'gpt-6.2-astra' }, effective: { runner: 'claude-code', author: 'anthropic' } });
    expect(byTask(claude['eligible'], 'T1')).toMatchObject({ claim: 'negotiated', outcome: 'exact', effective: { runner: 'claude-code', model: 'claude-opus-5-5' } });
    // The exact-policy Claude task: the negotiated claim declines it, so the preview names the exact claim that takes it.
    expect(byTask(claude['eligible'], 'T4')).toMatchObject({ claim: 'exact', outcome: 'exact', effective: { runner: 'claude-code', model: 'claude-opus-5-5' } });
    expect(claude['incompatible']).toEqual([]);
    const overlap = ids(codex['eligible']).filter((id) => ids(claude['eligible']).includes(id));
    expect(overlap).toEqual(['T1', 'T2', 'T3']);
    const parkedCount = h.store.listLaunches({ status: 'claimable' }).length;
    expect((codex['counts'] as Json)['claimable']).toBe(3);
    expect((claude['counts'] as Json)['claimable']).toBe(4);
    // Both candidates are real: the negotiated claim declines T4, and the exact claim naming it takes it.
    expect((await h.orch.claim({ workerId: 'claude-1', taskId: 'T4', negotiation: { executionProfile: CLAUDE_PROFILE, claimKey: KEY } })).body['code']).toBe('ineligible');
    expect(await h.orch.claim({ workerId: 'claude-1', taskId: 'T4', runner: claude['exactRunner'] as never })).toMatchObject({ status: 200, body: { taskId: 'T4' } });
    expect(Number((codex['counts'] as Json)['claimable']) + Number((claude['counts'] as Json)['claimable'])).toBeGreaterThan(parkedCount);
    expect(String(codex['note'])).toMatch(/do not sum/);
  });

  it('a stale preview cannot acquire a launch another worker reserved; the next preview lists it as reserved', async () => {
    const h = await parked();
    const stale = h.orch.previewClaims({ workerId: 'codex-1', executionProfile: CODEX_PROFILE }).body;
    expect(ids(stale['eligible'])).toContain('T1');
    const other = await h.orch.claim({ workerId: 'claude-1', taskId: 'T1', negotiation: { executionProfile: CLAUDE_PROFILE, claimKey: OTHER_KEY } });
    expect(other.status).toBe(202);
    const before = snapshot(h);
    const late = await h.orch.claim({ workerId: 'codex-1', taskId: 'T1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY, graphRev: stale['graphRev'], policyDigest: stale['policyDigest'] } });
    expect(late).toMatchObject({ status: 409, body: { code: 'reserved' } });
    expect(snapshot(h)).toEqual(before);
    const fresh = h.orch.previewClaims({ workerId: 'codex-1', executionProfile: CODEX_PROFILE }).body;
    expect(ids(fresh['eligible'])).toEqual(['T2', 'T3']);
    expect(fresh['reserved']).toEqual([expect.objectContaining({ taskId: 'T1', launchId: other.body['launchId'] })]);
    // A launch reserved by someone else is not claimable for this worker; it counts toward standby, since it returns on expiry.
    expect(fresh['counts']).toEqual({ claimable: 2, preparing: 1, working: 0 });
  });

  it('a worker with no mapping sees the reason named, without a claim, an attempt, or an effect on a matching worker', async () => {
    const h = await parked();
    const before = snapshot(h);
    const luna = h.orch.previewClaims({ workerId: 'codex-9', executionProfile: LUNA_PROFILE }).body;
    const unmapped = (luna['incompatible'] as Json[]).filter((i) => i['taskId'] === 'T1' || i['taskId'] === 'T2');
    expect(unmapped).toHaveLength(2);
    for (const i of unmapped) {
      expect(typeof i['reason']).toBe('string');
      expect(String(i['detail']).length).toBeGreaterThan(0);
    }
    expect(snapshot(h)).toEqual(before);
    // The matching Claude worker still sees T1 and T2.
    expect(ids(h.orch.previewClaims({ workerId: 'claude-1', executionProfile: CLAUDE_PROFILE }).body['eligible'])).toEqual(['T1', 'T2', 'T3', 'T4']);
  });

  it('refuses what a claim refuses, before reading any launch: bad profile, a runner filter the profile contradicts, a disallowed target, wrong access, and a claimKey-shaped request is not needed', async () => {
    const h = await parked();
    const before = snapshot(h);
    const cases: Array<[string, Parameters<Harness['orch']['previewClaims']>[0], number, string | undefined]> = [
      ['bad profile', { executionProfile: { ...CODEX_PROFILE, inventory: [claudeEntry('claude-opus-5-5')] } }, 400, 'invalidNegotiation'],
      ['bad protocol', { executionProfile: { ...CODEX_PROFILE, protocol: 99 } }, 400, 'invalidNegotiation'],
      ['runner filter', { runner: 'claude-code', executionProfile: CODEX_PROFILE }, 400, 'invalidNegotiation'],
      ['disallowed target', { executionProfile: { protocol: 1, runner: 'opencode', inventory: [orEntry('deepseek', 'deepseek-v4-pro-0813'), orEntry('moonshotai', 'kimi-k3.1-pro')] } }, 409, 'disallowedTarget'],
      ['bad runner', { runner: 'gemini' }, 400, undefined],
      ['empty runner list', { runner: [] }, 400, undefined],
      ['wrong access', { access: 'remote' }, 409, undefined],
      ['unknown access', { access: 'elsewhere' }, 400, undefined],
      ['ended attachment', { attachment: 'gone' }, 409, undefined],
    ];
    for (const [name, args, status, code] of cases) {
      const r = h.orch.previewClaims(args);
      expect(r.status, name).toBe(status);
      if (code) expect(r.body['code'], name).toBe(code);
      expect(r.body['eligible'], name).toBeUndefined();
    }
    expect(snapshot(h)).toEqual(before);
  });
});

describe('claims preview: exact paths and equivalence off', () => {
  it('a legacy preview (no executionProfile) counts exactly what workByKind counts for its runner filter', async () => {
    const h = await parked(null);
    const s = h.orch.status();
    for (const kind of ['claude-code', 'codex', 'opencode'] as const) {
      const p = h.orch.previewClaims({ workerId: `w-${kind}`, runner: kind }).body;
      expect(p).toMatchObject({ negotiation: { requested: false, available: false }, claimWith: 'exact', policyMode: 'off' });
      expect(p['counts']).toEqual({ claimable: s.workByKind[kind].claimable, preparing: s.workByKind[kind].preparing, working: s.workByKind[kind].working });
      expect(p['verdict']).toBe(s.workByKind[kind].verdict);
    }
    const any = h.orch.previewClaims({ workerId: 'w-any' }).body;
    expect(ids(any['eligible'])).toEqual(['T1', 'T2', 'T3', 'T4']);
    expect((any['eligible'] as Json[]).every((c) => c['claim'] === 'exact')).toBe(true);
  });

  it('equivalence off (the default): a profile-bearing preview reports negotiation unavailable and only exact work, and that exact claim succeeds', async () => {
    const h = await parked(null);
    const before = snapshot(h);
    const p = h.orch.previewClaims({ workerId: 'codex-1', executionProfile: CODEX_PROFILE }).body;
    expect(p).toMatchObject({ policyMode: 'off', negotiation: { requested: true, available: false, code: 'negotiationUnavailable' }, claimWith: 'exact', verdict: 'claim', counts: { claimable: 1, preparing: 0, working: 0 } });
    expect(ids(p['eligible'])).toEqual(['T3']);
    expect(byTask(p['eligible'], 'T3')).toMatchObject({ claim: 'exact', outcome: 'exact', effective: { runner: 'codex', model: 'gpt-6.2-astra' } });
    expect((p['incompatible'] as Json[]).map((i) => i['reason'])).toEqual(['runner-filter', 'runner-filter', 'runner-filter']);
    expect(snapshot(h)).toEqual(before);
    // The invariant: the claim the preview advertises gets the candidate it named.
    const c = await h.orch.claim({ workerId: 'codex-1', runner: 'codex' });
    expect(c).toMatchObject({ status: 200, body: { taskId: 'T3' } });
    // And the negotiated claim it did not advertise is refused.
    expect((await h.orch.claim({ workerId: 'codex-2', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } })).body['code']).toBe('negotiationUnavailable');
  });

  it('mixed mode keeps exact claims only: preview never offers a translated candidate', async () => {
    const h = await parked();
    h.orch.setMode('mixed');
    const p = h.orch.previewClaims({ workerId: 'codex-1', executionProfile: CODEX_PROFILE }).body;
    expect(p).toMatchObject({ mode: 'mixed', negotiation: { available: false, code: 'negotiationUnavailable' }, claimWith: 'exact' });
    expect(ids(p['eligible'])).toEqual(['T3']);
  });

  it('a held launch counts as claimable on the exact path and its working launch is counted; a paused run says paused', async () => {
    const h = await parked(null);
    const c = await h.orch.claim({ workerId: 'codex-1', runner: 'codex' });
    expect(c.status).toBe(200);
    const p = h.orch.previewClaims({ workerId: 'codex-1', runner: 'codex' }).body;
    expect(p).toMatchObject({ verdict: 'claim', held: { taskId: 'T3', launchId: c.body['launchId'] }, counts: { claimable: 1, preparing: 0, working: 1 } });
    noSecrets(h, p);
    const other = h.orch.previewClaims({ workerId: 'codex-2', runner: 'codex' }).body;
    expect(other).toMatchObject({ verdict: 'standby', counts: { claimable: 0, preparing: 0, working: 1 } });
    expect(other['held']).toBeUndefined();
    h.orch.pause();
    expect(h.orch.previewClaims({ workerId: 'codex-2', runner: 'codex' }).body['verdict']).toBe('paused');
  });

  it('a negotiating worker that holds a live launch is told to claim exactly, never into a workerHoldsLaunch loop', async () => {
    const h = await parked();
    const c = await h.orch.claim({ workerId: 'codex-1', taskId: 'T3', runner: 'codex' });
    expect(c.status).toBe(200);
    const p = h.orch.previewClaims({ workerId: 'codex-1', executionProfile: CODEX_PROFILE }).body;
    expect(p).toMatchObject({ verdict: 'claim', claimWith: 'exact', exactRunner: ['codex'], held: { taskId: 'T3', launchId: c.body['launchId'] } });
    expect((p['counts'] as Json)['working']).toBe(1);
    noSecrets(h, p);
    // The advertised claim answers with the held launch; the negotiated one is refused.
    expect((await h.orch.claim({ workerId: 'codex-1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } })).body['code']).toBe('workerHoldsLaunch');
    expect(await h.orch.claim({ workerId: 'codex-1', runner: p['exactRunner'] as never })).toMatchObject({ status: 200, body: { taskId: 'T3', repeated: true } });
    // A held launch of another kind still reads as this worker's work, not idle.
    const h2 = await parked();
    const exactClaude = await h2.orch.claim({ workerId: 'multi-1', taskId: 'T4', runner: 'claude-code' });
    expect(exactClaude.status).toBe(200);
    const p2 = h2.orch.previewClaims({ workerId: 'multi-1', executionProfile: CODEX_PROFILE }).body;
    expect(p2).toMatchObject({ verdict: 'claim', claimWith: 'exact', held: { taskId: 'T4' } });
    expect((p2['counts'] as Json)['working']).toBe(1);
  });

  it('a paused run says paused', async () => {
    const h = await parked(null);
    h.orch.pause();
    expect(h.orch.previewClaims({ workerId: 'codex-2', runner: 'codex' }).body['verdict']).toBe('paused');
  });
});

// See specs/scheduling-policy "Exhausted pool holds new launches": a preview names what a claim at the same moment would take.
describe('claims preview: an exhausted pool', () => {
  const exhaust = (h: Harness, name: string): void => {
    markExhausted(h.store, { name, resetAt: h.now.value + 600_000, reason: 'usage limit reached' }, h.now.value);
  };

  it('an ordinary preview refuses the parked launches of the pool, names why, and still offers other pools', async () => {
    const h = await parked(null);
    exhaust(h, 'claude-code');
    const body = h.orch.previewClaims({ workerId: 'w1' }).body;
    expect(ids(body['eligible'])).toEqual(['T3']);
    expect(ids(body['incompatible']).sort()).toEqual(['T1', 'T2', 'T4']);
    expect(byTask(body['incompatible'], 'T1')).toMatchObject({ reason: 'poolExhausted' });
    expect((await h.orch.claim({ workerId: 'w1', taskId: 'T1' })).status).toBe(409);
  });

  it('a negotiated preview holds by the pool of the translated target, not the launch\'s own', async () => {
    const h = await parked();
    exhaust(h, 'codex');
    const held = h.orch.previewClaims({ workerId: 'codex-1', runner: 'codex', executionProfile: CODEX_PROFILE }).body;
    expect(ids(held['eligible'])).toEqual([]);
    expect(ids(held['incompatible']).sort()).toEqual(['T1', 'T2', 'T3', 'T4']);
    expect(byTask(held['incompatible'], 'T1')).toMatchObject({ reason: 'poolExhausted' });
    expect((await h.orch.claim({ workerId: 'codex-1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } })).status).toBe(404);
  });

  it('a Claude-pool hold leaves a Codex worker the translated Claude tasks', async () => {
    const h = await parked();
    exhaust(h, 'claude-code');
    const body = h.orch.previewClaims({ workerId: 'codex-1', runner: 'codex', executionProfile: CODEX_PROFILE }).body;
    expect(ids(body['eligible'])).toEqual(['T1', 'T2', 'T3']);
  });
});

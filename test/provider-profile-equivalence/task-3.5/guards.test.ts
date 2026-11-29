/**
 * provider-profile-equivalence task 3.5: mode changes are guarded while a negotiated binding is pending, and a launch
 * is never retargeted in place.
 *
 * - Pull to spawn or mixed is refused, writing nothing, at every pre-bind boundary of a binding (reserved, staged,
 *   promoting), and allowed once the bind transaction committed; the live binding is untouched by the later mode.
 * - A restart under another configured mode rolls a surviving reservation back (`modeChanged`) before the spawn pass,
 *   which then runs the source profile, never the translated one.
 * - Configuration updates (model, effort, policy, runner kind) after binding never rewrite the bound row.
 * - Legacy parked launches (parked with the policy off, in mixed mode, or by an older daemon) stay exact-only, in the
 *   claim and in the preview, until released and prepared again.
 * - Release and retry follow the existing semantics: the new launch carries no binding and resolves afresh.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { composeBrief } from '../../../src/brief/compose.js';
import type { ConfigInput } from '../../../src/config.js';
import { recover } from '../../../src/launch/recovery.js';
import { BINDING_FAULT_POINTS, type BindingFaultPoint, modeChangeBlockers, retargetRefusal } from '../../../src/launch/negotiation.js';
import { Orchestrator } from '../../../src/loop/orchestrator.js';
import { spawnDueLaunches } from '../../../src/loop/tick.js';
import { MultiRunner } from '../../../src/runner/multi.js';
import { RUNNER_KINDS } from '../../../src/runner/selection.js';
import type { Launch, Store } from '../../../src/state/store.js';
import { type Backend, backends } from '../../state/backends.js';
import { makeHarness, type Harness } from '../../loop/harness.js';
import { makeSlice, type SliceHarness } from '../../slice/harness.js';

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
const GRAPH = `nodes:
  - { id: T1, deps: [], description: d, acceptanceCriteria: [a], model: claude-opus-5-5, effort: high }
`;
const TTL = 60_000;

const dirs: string[] = [];
const opened: Store[] = [];
let slice: SliceHarness | undefined;
afterEach(async () => {
  await slice?.cleanup();
  slice = undefined;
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

/** Write the source brief a prepared worktree holds (the fake workspace writes none). */
function writeSourceBriefs(h: Harness, orch: Orchestrator): void {
  for (const l of h.store.listLaunches({ status: 'claimable' })) {
    if (!l.worktree) continue;
    const dir = path.join(l.worktree, '.orchestrator');
    mkdirSync(dir, { recursive: true });
    const { markdown, json } = composeBrief(orch.briefInput(l), { fallbackPath: path.join(dir, 'report.json') });
    writeFileSync(path.join(dir, 'brief.json'), JSON.stringify(json, null, 2));
    writeFileSync(path.join(dir, 'brief.md'), markdown);
  }
}

/** A run with T1 parked. Pull mode and the policy on unless `config` says otherwise. */
async function parked(b: Backend, config: ConfigInput = {}): Promise<Run> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-ppe-3-5-'));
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
  writeSourceBriefs(h, h.orch);
  return { h, b, dir, orch: h.orch, store };
}

/** A daemon restart on the same store; `config` replaces the configured runner settings (orchestrator.yaml edited). */
async function restart(r: Run, runner: Partial<Orchestrator['config']['runner']> = {}): Promise<void> {
  const store = await r.b.reopen(r.store, r.dir);
  opened.push(store);
  const config = { ...r.orch.config, runner: { ...r.orch.config.runner, ...runner } };
  const o = new Orchestrator({ store, config, graphSource: r.h.source, runner: new MultiRunner(r.h.runners), workspace: r.h.workspace, verifier: r.h.verifier, clock: () => r.h.now.value });
  r.store = store;
  r.orch = o;
  await o.loadGraph();
  await recover(o);
}

const launches = (r: Run): Launch[] => [...r.store.listLaunches({ taskId: 'T1' })].sort((a, b) => a.launchNo - b.launchNo);
const latest = (r: Run): Launch => launches(r).at(-1)!;
const events = (r: Run, kind: string) => r.store.listEvents({ taskId: 'T1', kind });
const allEvents = (r: Run, kind: string) => r.store.listEvents({ kind });
const spawned = (r: Run): number => RUNNER_KINDS.reduce((n, k) => n + r.h.runners[k].spawned.length, 0);
const negotiate = (r: Run, workerId = 'codex-1', key = KEY, taskId?: string) => r.orch.claim({ workerId, ...(taskId ? { taskId } : {}), negotiation: { executionProfile: CODEX_PROFILE, claimKey: key } });

/** Bind T1 to codex-1 the way the daemon does and take the first 200. */
async function bind(r: Run): Promise<Launch> {
  expect((await negotiate(r, 'codex-1', KEY, 'T1')).status).toBe(202);
  await r.orch.tick();
  const ok = await negotiate(r);
  expect(ok.status).toBe(200);
  return latest(r);
}

const PRE_BIND: readonly BindingFaultPoint[] = ['binding.afterReserve', 'binding.afterStageWrite', 'binding.afterStageRecord', 'binding.afterIntent', 'binding.afterRemove', 'binding.afterPromoteJson', 'binding.afterPromote'];

const sqlite = backends.find((b) => b.name === 'sqlite') ?? backends[0]!;

describe('mode changes while a negotiated binding is pending', () => {
  it('covers every fault point', () => {
    expect([...PRE_BIND, 'binding.afterBind', 'binding.afterDeliver']).toEqual([...BINDING_FAULT_POINTS]);
  });

  for (const b of backends) {
    for (const target of ['mixed', 'spawn'] as const) {
      it.skipIf(!b.available)(`[${b.name}] pull to ${target}: refused, writing nothing, at every pre-bind boundary; allowed after the bind`, async () => {
        const r = await parked(b, { runner: { claimWindowMs: 0 } as never });
        const results = new Map<BindingFaultPoint, { ok: boolean; mode: string; modeEvents: number; kv: string | undefined; state?: string }>();
        r.orch.bindingFault = (p) => {
          if (results.has(p)) return;
          const modeEvents = allEvents(r, 'operator.mode').length;
          const kv = r.store.getKv('runner.mode');
          const out = r.orch.setMode(target);
          results.set(p, { ok: out.ok, mode: r.orch.effectiveMode(), modeEvents: allEvents(r, 'operator.mode').length - modeEvents, kv: r.store.getKv('runner.mode'), ...(out.ok ? {} : { state: out.bindings[0]!.state }) });
          if (out.ok) return;
          // Refused: the mode in force, the durable override and the event log are unchanged.
          expect(r.store.getKv('runner.mode')).toBe(kv);
        };
        await bind(r);
        for (const p of PRE_BIND) {
          expect(results.get(p), p).toMatchObject({ ok: false, mode: 'pull', modeEvents: 0 });
        }
        expect(results.get('binding.afterReserve')!.state).toBe('reserved');
        expect(results.get('binding.afterStageRecord')!.state).toBe('staged');
        expect(results.get('binding.afterIntent')!.state).toBe('promoting');
        expect(results.get('binding.afterPromote')!.state).toBe('promoting');
        // The bind transaction committed: the change goes through, and the live binding is not altered by it.
        expect(results.get('binding.afterBind')).toMatchObject({ ok: true, mode: target, modeEvents: 1 });
        const bound = latest(r);
        expect(bound).toMatchObject({ status: 'live', runner: 'codex', binding: { state: 'bound', workerId: 'codex-1' }, worker: { id: 'codex-1' } });
        expect(events(r, 'launch.claimed')).toHaveLength(1);
        expect(events(r, 'launch.profileBound')).toHaveLength(1);
        // Ticks in the new mode never spawn it, and the owner keeps the same token and target.
        r.orch.bindingFault = undefined;
        r.h.advance(5_000);
        await r.orch.tick();
        await r.orch.tick();
        expect(spawned(r)).toBe(0);
        const again = await negotiate(r);
        expect(again.status).toBe(200);
        expect(again.body).toMatchObject({ launchId: bound.launchId, token: bound.token, runner: 'codex' });
        const after = latest(r);
        expect({ runner: after.runner, model: after.model, effort: after.effort, commitPolicy: after.commitPolicy, binding: { ...after.binding, deliveredAt: undefined } }).toEqual({
          runner: bound.runner,
          model: bound.model,
          effort: bound.effort,
          commitPolicy: bound.commitPolicy,
          binding: { ...bound.binding, deliveredAt: undefined },
        });
        await b.check(r.store);
      });
    }
  }

  it('a refused change leaves the spawn pass with nothing to spawn for the reservation, and pull to pull is never refused', async () => {
    const r = await parked(sqlite, { runner: { claimWindowMs: 0 } as never });
    expect((await negotiate(r, 'codex-1', KEY, 'T1')).status).toBe(202);
    const seq = r.store.latestEventSeq();
    for (const mode of ['mixed', 'spawn'] as const) {
      const out = r.orch.setMode(mode);
      expect(out).toMatchObject({ ok: false, code: 'bindingPending', mode: 'pull', requested: mode, bindings: [{ taskId: 'T1', workerId: 'codex-1', state: 'reserved' }] });
    }
    expect(r.store.listEvents({ afterSeq: seq })).toEqual([]);
    expect(r.orch.setMode('pull')).toEqual({ ok: true });
    // An expired reservation still on the row refuses too, until the tick rolls it back; then the change goes through.
    r.h.advance(TTL + 1);
    expect(r.orch.setMode('spawn').ok).toBe(false);
    await r.orch.tick();
    expect(events(r, 'launch.bindingRolledBack').map((e) => e.payload?.['reason'])).toEqual(['expired']);
    expect(r.orch.setMode('spawn')).toEqual({ ok: true });
    await r.orch.tick();
    // The spawn pass runs the source profile: the issue's Claude Code launch, never a Codex brief.
    expect(r.h.runners['claude-code'].spawned).toHaveLength(1);
    expect(r.h.runners.codex.spawned).toHaveLength(0);
    expect(events(r, 'launch.profileBound')).toEqual([]);
    await sqlite.check(r.store);
  });

  it('the reservation transaction refuses a claim when the mode changed before it, and writes nothing', async () => {
    const r = await parked(sqlite);
    expect(r.orch.setMode('mixed')).toEqual({ ok: true });
    const before = r.store.listLaunches();
    const res = await negotiate(r, 'codex-1', KEY, 'T1');
    expect(res).toMatchObject({ status: 409, body: { code: 'negotiationUnavailable', mode: 'mixed' } });
    expect(res.body).not.toHaveProperty('token');
    expect(r.store.listLaunches()).toEqual(before);
    expect(allEvents(r, 'launch.bindingReserved')).toEqual([]);
  });

  it('PUT /v1/runner answers 409 bindingPending with public fields only, and changes nothing', async () => {
    const WORKER = 'worker-token-0123456789abcdef';
    const OPERATOR = 'operator-token-0123456789abcdef';
    slice = await makeSlice({
      graph: `nodes:\n  - { id: T1, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }\n`,
      tokens: { worker: WORKER, operator: OPERATOR },
      config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } },
    });
    const h = slice;
    await h.orch.tick();
    const call = async (method: string, route: string, token: string, body?: Json) => {
      const res = await fetch(`${h.orch.apiBaseUrl}${route}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, text: await res.text() };
    };
    const claim = await call('POST', '/v1/claims', WORKER, { workerId: 'codex-1', executionProfile: CODEX_PROFILE, claimKey: KEY });
    expect(claim.status).toBe(202);
    const launch = h.store.listLaunches({ taskId: 'T1' })[0]!;
    const pb = launch.pendingBinding!;
    const seq = h.store.latestEventSeq();
    for (const mode of ['mixed', 'spawn']) {
      const res = await call('PUT', '/v1/runner', OPERATOR, { mode });
      expect(res.status).toBe(409);
      expect(JSON.parse(res.text)).toMatchObject({ ok: false, code: 'bindingPending', mode: 'pull', requested: mode, bindings: [{ launchId: launch.launchId, taskId: 'T1', bindingId: pb.bindingId, workerId: 'codex-1', state: 'reserved' }] });
      for (const secret of [KEY, WORKER, OPERATOR, pb.keyHash, pb.credentialHash ?? 'none', launch.token]) expect(res.text).not.toContain(secret);
    }
    expect(h.store.listEvents({ afterSeq: seq }).filter((e) => e.kind === 'operator.mode')).toEqual([]);
    expect(h.orch.effectiveMode()).toBe('pull');
    expect((await call('PUT', '/v1/runner', OPERATOR, { mode: 'pull' })).status).toBe(200);
  });
});

describe('a restart under another configured mode', () => {
  for (const mode of ['mixed', 'spawn'] as const) {
    it(`[sqlite] a surviving reservation is rolled back (modeChanged) before the spawn pass, which spawns the source profile (${mode})`, async () => {
      const r = await parked(sqlite, { runner: { claimWindowMs: 0 } as never });
      // Stop after the promotion intent and the first rename: a translated brief may be on disk.
      r.orch.bindingFault = (p) => p === 'binding.afterPromoteJson';
      expect((await negotiate(r, 'codex-1', KEY, 'T1')).status).toBe(202);
      await expect(r.orch.tick()).rejects.toThrow();
      const before = latest(r);
      expect(before.pendingBinding?.promotion).toBeDefined();
      await restart(r, { mode, claimWindowMs: 0 });
      expect(r.orch.effectiveMode()).toBe(mode);
      await r.orch.tick();
      expect(events(r, 'launch.bindingRolledBack').map((e) => e.payload?.['reason'])).toEqual(['modeChanged']);
      expect(events(r, 'launch.profileBound')).toEqual([]);
      expect(r.h.runners.codex.spawned).toHaveLength(0);
      expect(r.h.runners['claude-code'].spawned).toHaveLength(1);
      const l = latest(r);
      expect(l).toMatchObject({ launchId: before.launchId, runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' });
      expect(l.pendingBinding).toBeUndefined();
      expect(l.binding).toBeUndefined();
      expect(r.orch.entry('T1').attempts).toBe(0);
      await sqlite.check(r.store);
    });
  }

  it('the spawn pass itself skips a row that still carries any reservation record, expired or not', async () => {
    const r = await parked(sqlite, { runner: { claimWindowMs: 0 } as never });
    expect((await negotiate(r, 'codex-1', KEY, 'T1')).status).toBe(202);
    r.h.advance(TTL + 1);
    // Forced past the guard (as a restart under a configured spawn mode would be) and run without the settle pass first.
    r.store.setKv('runner.mode', 'spawn');
    await spawnDueLaunches(r.orch);
    expect(latest(r).status).toBe('claimable');
    expect(spawned(r)).toBe(0);
  });
});

describe('bound profiles are unchanged by later updates', () => {
  it('model, effort, runner kind and policy updates never rewrite a bound launch; the owner keeps its binding', async () => {
    const r = await parked(sqlite);
    const bound = await bind(r);
    const frozen = (l: Launch) => ({ status: l.status, runner: l.runner, model: l.model, effort: l.effort, commitPolicy: l.commitPolicy, token: l.token, branch: l.branch, baseSha: l.baseSha, binding: l.binding, worker: l.worker });
    const snap = frozen(bound);
    const patches: Json[] = [
      { model: 'claude-haiku-5-5', effort: 'low' },
      { codex: { model: 'gpt-6-luna', effort: 'low' } },
      { profileEquivalence: { ...POLICY, allowedTargets: [{ runner: 'claude-code', provider: 'anthropic' }] } },
      { profileEquivalence: { mode: 'off' } },
      { runnerKind: 'codex' },
    ];
    for (const patch of patches) {
      const out = r.orch.setConfig(patch);
      expect(out.ok, JSON.stringify(patch)).toBe(true);
      await r.orch.tick();
      expect(frozen(latest(r)), JSON.stringify(patch)).toEqual(snap);
      const again = await negotiate(r);
      expect(again.status, JSON.stringify(patch)).toBe(200);
      expect(again.body).toMatchObject({ launchId: bound.launchId, token: bound.token, runner: 'codex', model: bound.model });
    }
    expect(events(r, 'launch.profileBound')).toHaveLength(1);
    expect(events(r, 'launch.claimed')).toHaveLength(1);
    expect(spawned(r)).toBe(0);
  });
});

describe('legacy parked launches stay exact-only until released and prepared again', () => {
  const claudeProfile: Json = { protocol: 1, runner: 'claude-code', inventory: [{ runner: 'claude-code', author: 'anthropic', model: 'claude-opus-5-5', effortControl: { kind: 'levels', levels: ALL } }] };

  async function legacyBy(how: 'policyOff' | 'mixed' | 'olderDaemon'): Promise<Run> {
    if (how === 'policyOff') {
      const r = await parked(sqlite, { runner: { profileEquivalence: { mode: 'off' } } as never });
      expect(r.orch.setConfig({ profileEquivalence: POLICY }).ok).toBe(true);
      return r;
    }
    if (how === 'mixed') {
      const r = await parked(sqlite, { runner: { mode: 'mixed', claimWindowMs: 3_600_000 } as never });
      expect(r.orch.setMode('pull')).toEqual({ ok: true });
      return r;
    }
    const r = await parked(sqlite);
    // A row an older daemon wrote has no portability marker.
    const l = latest(r);
    r.store.updateLaunch(l.launchId, { portable: undefined });
    return r;
  }

  for (const how of ['policyOff', 'mixed', 'olderDaemon'] as const) {
    it(`parked ${how === 'policyOff' ? 'with the policy off' : how === 'mixed' ? 'in mixed mode' : 'by an older daemon'}: never translated; an exact claim works; a re-prepared launch negotiates`, async () => {
      const r = await legacyBy(how);
      // A tick under the enabled policy in pull mode marks only rows it parks itself, never this one.
      await r.orch.tick();
      const legacy = latest(r);
      expect(legacy.status).toBe('claimable');
      expect(legacy.portable).toBeUndefined();
      expect(retargetRefusal(legacy)?.reason).toBe('legacyLaunch');

      // The negotiated claim declines it, naming the reason; nothing is reserved.
      const named = await negotiate(r, 'codex-1', KEY, 'T1');
      expect(named).toMatchObject({ status: 409, body: { code: 'ineligible', reason: 'legacyLaunch' } });
      const any = await negotiate(r);
      expect(any).toMatchObject({ status: 404, body: { code: 'nothingEligible', incompatible: [{ taskId: 'T1', reason: 'legacyLaunch' }] } });
      expect(latest(r).pendingBinding).toBeUndefined();
      expect(allEvents(r, 'launch.bindingReserved')).toEqual([]);

      // The preview agrees: incompatible for Codex, exact work for a Claude Code worker.
      const codexPreview = r.orch.previewClaims({ workerId: 'codex-1', executionProfile: CODEX_PROFILE });
      expect(codexPreview.status).toBe(200);
      expect(JSON.stringify(codexPreview.body)).toContain('legacyLaunch');
      const claudePreview = r.orch.previewClaims({ workerId: 'claude-1', executionProfile: claudeProfile });
      expect((claudePreview.body['eligible'] as Json[])[0]).toMatchObject({ taskId: 'T1', claim: 'exact' });

      // Released and prepared again through the existing path: the new launch is portable and negotiates.
      const exact = await r.orch.claim({ workerId: 'claude-1', taskId: 'T1' });
      expect(exact).toMatchObject({ status: 200, body: { runner: 'claude-code', token: legacy.token } });
      const released = await r.orch.release(legacy.launchId, 'migrate to negotiation');
      expect(released).toMatchObject({ status: 200, body: { outcome: 'unstarted' } });
      await r.orch.tick();
      writeSourceBriefs(r.h, r.orch);
      const fresh = latest(r);
      expect(fresh.launchId).not.toBe(legacy.launchId);
      expect(fresh).toMatchObject({ status: 'claimable', portable: true, runner: 'claude-code' });
      expect(r.orch.entry('T1').attempts).toBe(0);
      expect((await negotiate(r, 'codex-1', KEY, 'T1')).status).toBe(202);
      await r.orch.tick();
      const ok = await negotiate(r);
      expect(ok).toMatchObject({ status: 200, body: { launchId: fresh.launchId, runner: 'codex' } });
      expect(launches(r)[0]).toMatchObject({ status: 'ended', runner: 'claude-code' });
      expect(launches(r)[0]!.binding).toBeUndefined();
    });
  }
});

describe('no live or historical retargeting; ordinary release and retry', () => {
  it('retargetRefusal: only a new, portable, never-claimed parked launch may bind', () => {
    const base = { status: 'claimable', portable: true as const };
    expect(retargetRefusal(base)).toBeUndefined();
    for (const [name, l] of [
      ['live', { ...base, status: 'live' }],
      ['submitted', { ...base, status: 'live', reportedAt: 1 }],
      ['ended', { ...base, status: 'ended', endedAt: 1 }],
      ['claimed once', { ...base, worker: { id: 'w', claimedAt: 1 } }],
      ['spawned once', { ...base, spawnedAt: 1 }],
      ['with a pid', { ...base, pid: 7 }],
      ['bound', { ...base, binding: {} }],
    ] as const) {
      expect(retargetRefusal(l)?.reason, name).toBe('previouslyClaimed');
    }
    expect(retargetRefusal({ status: 'claimable' })?.reason).toBe('legacyLaunch');
  });

  it('modeChangeBlockers names the pending states and nothing else', () => {
    const pb = (extra: Json = {}) => ({ state: 'pending', bindingId: 'pb-1', workerId: 'w', expiresAt: 9, keyHash: 'secret-hash', ...extra }) as never;
    const rows = [
      { launchId: 'a', taskId: 'A', status: 'claimable', pendingBinding: pb() },
      { launchId: 'b', taskId: 'B', status: 'claimable', pendingBinding: pb({ artifacts: { digest: 'd' } }) },
      { launchId: 'c', taskId: 'C', status: 'claimable', pendingBinding: pb({ artifacts: { digest: 'd' }, promotion: { revision: 'pb-1', at: 1 } }) },
      { launchId: 'd', taskId: 'D', status: 'claimable' },
      { launchId: 'e', taskId: 'E', status: 'live', pendingBinding: pb() },
    ];
    const out = modeChangeBlockers(rows);
    expect(out.map((x) => [x.launchId, x.state])).toEqual([
      ['a', 'reserved'],
      ['b', 'staged'],
      ['c', 'promoting'],
    ]);
    expect(JSON.stringify(out)).not.toContain('secret-hash');
  });

  it('a claimable row that was ever claimed is not bound, by the claim or by the bind transaction', async () => {
    const r = await parked(sqlite);
    const l = latest(r);
    // A historical claim record on a parked row (no current path writes one): the negotiated claim refuses it.
    r.store.updateLaunch(l.launchId, { worker: { id: 'old', claimedAt: 1 } });
    expect(await negotiate(r, 'codex-1', KEY, 'T1')).toMatchObject({ status: 409, body: { code: 'ineligible', reason: 'previouslyClaimed' } });
    r.store.updateLaunch(l.launchId, { worker: undefined });
    // Reserved and staged as new, then marked claimed before the bind: the bind transaction refuses it.
    expect((await negotiate(r, 'codex-1', KEY, 'T1')).status).toBe(202);
    expect((await r.orch.stageBindingArtifacts(l.launchId)).ok).toBe(true);
    r.orch.bindingFault = (p) => {
      if (p === 'binding.afterPromote') r.store.updateLaunch(l.launchId, { spawnedAt: 1 });
    };
    const done = await r.orch.completeNegotiatedBinding(l.launchId);
    expect(done.ok).toBe(false);
    expect(latest(r).binding).toBeUndefined();
    expect(events(r, 'launch.profileBound')).toEqual([]);
    expect(events(r, 'launch.claimed')).toEqual([]);
  });

  it('a released bound launch is not reused: the retry is a new launch that resolves afresh, with exact attempt accounting', async () => {
    const r = await parked(sqlite);
    const bound = await bind(r);
    // Without progress: released unstarted, no attempt, as for an exact launch.
    const rel = await r.orch.release(bound.launchId, 'worker stopping');
    expect(rel).toMatchObject({ status: 200, body: { outcome: 'unstarted', progressed: false } });
    expect(r.orch.entry('T1').attempts).toBe(0);
    await r.orch.tick();
    writeSourceBriefs(r.h, r.orch);
    const retry = latest(r);
    expect(retry.launchId).not.toBe(bound.launchId);
    expect(retry).toMatchObject({ status: 'claimable', portable: true, runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high', commitPolicy: 'agent' });
    expect(retry.binding).toBeUndefined();
    expect(retry.pendingBinding).toBeUndefined();
    expect(retry.bindingBackoff).toBeUndefined();
    expect(launches(r)[0]).toMatchObject({ status: 'ended', endReason: 'released', runner: 'codex', binding: { bindingId: bound.binding!.bindingId } });
    // The old binding cannot be retrieved: the same key gets the new launch's own reservation, not the old token.
    const again = await negotiate(r);
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({ launchId: retry.launchId });
    expect(again.body['bindingId']).not.toBe(bound.binding!.bindingId);
    expect(again.body).not.toHaveProperty('token');
    // An exact worker of the source runner could take it instead after a rollback; here the negotiation completes.
    await r.orch.tick();
    const ok = await negotiate(r);
    expect(ok).toMatchObject({ status: 200, body: { launchId: retry.launchId, token: retry.token, runner: 'codex' } });

    // A failed report on the bound retry spends one attempt, exactly as an exact launch's would, and the next launch
    // is new again: no binding carried over.
    expect((await r.orch.agentCall(retry.launchId, retry.token, 'report', { seq: 1, kind: 'fail', why: 'cannot' })).status).toBe(200);
    await r.orch.tick();
    expect(r.orch.entry('T1').attempts).toBe(1);
    expect(r.store.getLaunch(retry.launchId)).toMatchObject({ status: 'ended', runner: 'codex' });
    const third = latest(r);
    expect(third.launchId).not.toBe(retry.launchId);
    expect(third).toMatchObject({ status: 'claimable', attempt: 2, runner: 'claude-code', portable: true });
    expect(third.binding).toBeUndefined();
    expect(third.pendingBinding).toBeUndefined();
  });
});

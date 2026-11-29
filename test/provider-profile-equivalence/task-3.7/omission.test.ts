/**
 * provider-profile-equivalence task 3.7: negotiated effort omission (model-selection delta "Explicit effort omission",
 * pull-runner delta "Worker cannot represent omitted effort").
 *
 * - Only an exact rule with `effortAction: omit`, `allowLossyEffort` and a worker that negotiates
 *   `features.effortOmission` binds an unadjustable OpenCode target with no final effort. Without the rule, without the
 *   loss policy, or without the feature, the target is unavailable with a named reason and nothing is reserved.
 * - The bound row (after a store reopen, on every backend), the serialized claim answer and its `opencode.settings`
 *   carry no effort; the composed `opencode run` has no `--variant`. Provenance keeps the requested level and states
 *   effective null / unadjustable / omit, and the warning says the target has no adjustable effort.
 * - Defaults cannot reintroduce it: the run's `runner.opencode.effort` default never reaches the answer, a command
 *   template that would send an effort makes the route ineligible (and rolls a pending binding back after a restart
 *   under such a template), and missing-default profile holds still hold.
 * - Old clients stay ineligible (a legacy claim takes only exact work and cannot retrieve the omission launch), a
 *   repeat that drops the feature is refused, spawn and mixed keep the exact effort, and graph/config effort enums
 *   still reject null, none and omit.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { composeBrief } from '../../../src/brief/compose.js';
import { type ConfigInput, defaultConfig } from '../../../src/config.js';
import { parseGraph } from '../../../src/graph/load.js';
import { recover } from '../../../src/launch/recovery.js';
import {
  executionConstraintRefusal,
  isOmissionBinding,
  omissionRecordProblems,
  omissionSafeSettings,
  type PendingBinding,
} from '../../../src/launch/negotiation.js';
import { Orchestrator } from '../../../src/loop/orchestrator.js';
import { DEFAULT_OPENCODE_COMMAND, templateEffortConflict } from '../../../src/runner/command.js';
import { endpointPolicyDigestOf } from '../../../src/runner/endpoint-policy.js';
import { endpointPolicySchema } from '../../../src/runner/equivalence.js';
import { MultiRunner } from '../../../src/runner/multi.js';
import { composeOpenCodeCommand, openCodeConfig } from '../../../src/runner/opencode.js';
import type { Launch, Store } from '../../../src/state/store.js';
import { type Backend, backends } from '../../state/backends.js';
import { makeHarness, type Harness } from '../../loop/harness.js';

type Json = Record<string, unknown>;

const KEY = 'k'.repeat(24);
const OR = 'team-openrouter';
const OR_POLICY = { id: OR, route: 'gateway', servingProvider: 'openrouter', endpoints: ['deepinfra', 'together'] };
const OR_DIGEST = endpointPolicyDigestOf(endpointPolicySchema.parse(OR_POLICY));
const QWEN = 'openrouter/qwen/qwen3-coder-next';
const qwenEntry = {
  runner: 'opencode',
  author: 'qwen',
  servingProvider: 'openrouter',
  endpointPolicy: OR,
  endpointPolicyDigest: OR_DIGEST,
  routeEnforcement: ['model-pin', 'provider-only', 'require-parameters', 'fallback-control'],
  model: QWEN,
  effortControl: { kind: 'unadjustable' },
};
const profile = (omission: boolean): Json => ({ protocol: 1, runner: 'opencode', inventory: [qwenEntry], ...(omission ? { features: { effortOmission: true } } : {}) });
const OMITTING = profile(true);
const NOT_OMITTING = profile(false);
const RULE = { id: 'haiku-high-omit-qwen', source: { runner: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, target: { runner: 'opencode', author: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR, model: QWEN, effortAction: 'omit' } };
const policy = (over: Json = {}): Json => ({
  mode: 'pull-equivalent',
  allowedTargets: [
    { runner: 'claude-code', provider: 'anthropic' },
    { runner: 'opencode', provider: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR },
  ],
  endpointPolicies: [OR_POLICY],
  targets: [{ id: 'economical-openrouter', role: 'economical', runner: 'opencode', author: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR, model: QWEN, effortControl: { kind: 'unadjustable' } }],
  rules: [RULE],
  allowLossyEffort: true,
  ...over,
});

// T2: a Claude haiku/high task, which the omission rule maps to Qwen3 Coder Next (class E: no adjustable effort).
const GRAPH = `nodes:
  - { id: T2, deps: [], description: d, acceptanceCriteria: [a], runner: claude-code, model: claude-haiku-5-5, effort: high }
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

interface Run {
  h: Harness;
  b: Backend;
  dir: string;
  orch: Orchestrator;
  store: Store;
}

/** A run with T2 prepared (parked in pull or mixed), its source brief written as a prepared worktree holds it. */
async function started(config: ConfigInput & { graph?: string } = {}, b: Backend = backends[0]!): Promise<Run> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-ppe-3-7-'));
  dirs.push(dir);
  const store = await b.open(dir);
  opened.push(store);
  const { graph, ...rest } = config;
  const h = makeHarness({
    graph: graph ?? GRAPH,
    store,
    dir: path.join(dir, 'data'),
    config: {
      leaseTtlMs: 60_000,
      ...rest,
      runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: policy() as never, ...(rest.runner ?? {}) },
      health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 },
      budgets: { maxLaunchMs: 0, maxRunCostUsd: 0 },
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
  }
  return { h, b, dir, orch: h.orch, store };
}

/** A daemon restart, optionally under another file configuration: the store reopened and startup recovery run. */
async function restart(r: Run, config = r.orch.config): Promise<void> {
  const store = await r.b.reopen(r.store, r.dir);
  opened.push(store);
  const o = new Orchestrator({ store, config, graphSource: r.h.source, runner: new MultiRunner(r.h.runners), workspace: r.h.workspace, verifier: r.h.verifier, clock: () => r.h.now.value });
  r.store = store;
  r.orch = o;
  await o.loadGraph();
  await recover(o);
}

const launchOf = (r: Run): Launch => [...r.store.listLaunches({ taskId: 'T2' })].sort((a, b) => a.launchNo - b.launchNo).at(-1)!;
const events = (r: Run, kind: string): Json[] => r.store.listEvents({ taskId: 'T2', kind }).map((e) => e.payload as Json);
const negotiate = (r: Run, p: Json = OMITTING, workerId = 'oc-1', taskId?: string) => r.orch.claim({ workerId, ...(taskId ? { taskId } : {}), negotiation: { executionProfile: p, claimKey: KEY } });
const incompatibleReason = (r: Run, p: Json): unknown => ((r.orch.previewClaims({ workerId: 'oc-1', executionProfile: p }).body['incompatible'] as Json[]).find((x) => x['taskId'] === 'T2') ?? {})['reason'];
/** A JSON round trip: what a worker reads off the wire. */
const wire = (v: unknown): Json => JSON.parse(JSON.stringify(v)) as Json;

/** Reserve, let the tick stage and complete, then the owner's repeat: the 200 answer. */
async function bindOmission(r: Run): Promise<Json> {
  const first = await negotiate(r);
  expect(first.status).toBe(202);
  await r.orch.tick();
  const ok = await negotiate(r);
  expect(ok.status).toBe(200);
  return ok.body;
}

describe('pure rules', () => {
  it('templateEffortConflict accepts the built-in and {variant} templates and flags every other effort channel', () => {
    expect(templateEffortConflict(undefined)).toBeUndefined();
    expect(templateEffortConflict(DEFAULT_OPENCODE_COMMAND)).toBeUndefined();
    expect(templateEffortConflict('opencode run -m {model} {variant} < {brief}')).toBeUndefined();
    expect(templateEffortConflict('opencode run -m {model} --variant {effort} < {brief}')).toContain('{effort}');
    expect(templateEffortConflict('opencode run -m {model} --variant high < {brief}')).toContain('--variant');
    expect(templateEffortConflict('opencode run -m {model}#high < {brief}')).toContain('#variant');
    expect(templateEffortConflict(`OPENCODE_CONFIG_CONTENT='{"reasoningEffort":"high"}' opencode run -m {model} < {brief}`)).toContain('reasoning effort');
  });

  it('executionConstraintRefusal names effortReintroduced only for an omission target, after the 3.6 reasons', () => {
    const omit = { runner: 'opencode' as const, commitPolicy: 'agent' as const, effortAction: 'omit' as const };
    const bad = 'opencode run -m {model} --variant {effort} < {brief}';
    expect(executionConstraintRefusal({ launchAccess: 'local', target: omit, opencodeCommand: bad })?.reason).toBe('effortReintroduced');
    expect(executionConstraintRefusal({ launchAccess: 'local', target: omit })).toBeUndefined();
    expect(executionConstraintRefusal({ launchAccess: 'local', target: { ...omit, effortAction: 'preserve' }, opencodeCommand: bad })).toBeUndefined();
    expect(executionConstraintRefusal({ launchAccess: 'local', workerAccess: 'remote', target: omit, opencodeCommand: bad })?.reason).toBe('accessMismatch');
  });

  it('omissionRecordProblems admits only an OpenCode, unadjustable, rule-named omission that keeps the requested level', () => {
    const good: Pick<PendingBinding, 'target' | 'source' | 'ruleId' | 'warning'> = {
      target: { runner: 'opencode', author: 'qwen', model: QWEN, effort: null, effortControl: 'unadjustable', effortAction: 'omit', commitPolicy: 'agent' },
      source: { runner: 'claude-code', author: 'anthropic', model: 'claude-haiku-5-5', effort: 'high', requested: { effort: 'high' } } as never,
      ruleId: RULE.id,
    };
    expect(omissionRecordProblems(good)).toEqual([]);
    expect(omissionRecordProblems({ ...good, ruleId: undefined })).toEqual(['an omission binding names no exact rule']);
    expect(omissionRecordProblems({ ...good, source: undefined })).toEqual(['an omission binding does not keep the requested source effort']);
    expect(omissionRecordProblems({ ...good, target: { ...good.target, runner: 'codex' } })[0]).toContain('only an OpenCode target');
    expect(omissionRecordProblems({ ...good, target: { ...good.target, effort: 'high' } })[0]).toContain('effective effort high with effort action omit');
    expect(omissionRecordProblems({ ...good, target: { ...good.target, effortAction: 'preserve' } })[0]).toContain('effective effort null');
    expect(omissionRecordProblems({ ...good, target: { ...good.target, effortControl: 'controlled' } })[0]).toContain('effort control controlled');
    // A controlled binding is unaffected.
    expect(omissionRecordProblems({ target: { ...good.target, effort: 'high', effortControl: 'controlled', effortAction: 'preserve' } })).toEqual([]);
  });

  it('omissionSafeSettings drops the default effort for an omission binding only, keyed on the action not on absence', () => {
    const s = { model: 'anthropic/claude-opus-5-5', effort: 'medium', pure: true };
    expect(omissionSafeSettings(s, { target: { effortAction: 'omit' } })).toEqual({ model: 'anthropic/claude-opus-5-5', pure: true });
    expect(omissionSafeSettings(s, { target: { effortAction: 'preserve' } })).toBe(s);
    expect(omissionSafeSettings(s, undefined)).toBe(s);
    expect(isOmissionBinding(undefined)).toBe(false);
  });
});

describe('an authorized omission binding', () => {
  for (const b of backends) {
    it(`binds with no final effort and full provenance (${b.name})`, async () => {
      // The run configures an explicit OpenCode default effort: it must never reach this launch.
      const r = await started({ runner: { opencode: { effort: 'max' } } as never }, b);
      const before = launchOf(r);
      expect(before).toMatchObject({ status: 'claimable', runner: 'claude-code', model: 'claude-haiku-5-5', effort: 'high', portable: true });
      const preview = r.orch.previewClaims({ workerId: 'oc-1', executionProfile: OMITTING });
      expect((preview.body['eligible'] as Json[])[0]).toMatchObject({ taskId: 'T2', claim: 'negotiated', effective: { model: QWEN, effort: null, effortAction: 'omit', effortControl: 'unadjustable' } });

      const body = wire(await bindOmission(r));
      // The answer on the wire: no final effort, no default effort in the settings a loop composes from.
      expect(body).toMatchObject({ runner: 'opencode', model: QWEN });
      expect(body).not.toHaveProperty('effort');
      const oc = body['opencode'] as { settings: Json; profile: Json };
      expect(oc.settings).not.toHaveProperty('effort');
      expect(oc.profile).toMatchObject({ model: QWEN, effort: null, effortAction: 'omit', effortControl: 'unadjustable' });
      // The command a worker loop composes from the answer sends no variant.
      const cmd = composeOpenCodeCommand({ worktree: String(body['worktree']), launchId: String(body['launchId']), taskId: 'T2', model: body['model'] as string, effort: body['effort'] as never }, { template: oc.settings['command'] as string | undefined, settings: oc.settings as never });
      expect(cmd).toContain(`-m ${QWEN}`);
      expect(cmd).not.toMatch(/--variant|#|reasoning/i);
      // Sentinel: the run's configured default (max) appears nowhere in the answer (settings, brief, env).
      expect(JSON.stringify(body)).not.toContain('"max"');
      // The per-launch OPENCODE_CONFIG_CONTENT a loop builds from these settings sets no variant or reasoning option.
      expect(JSON.stringify(openCodeConfig(oc.settings as never, [], 60_000, { command: 'shim', args: [] }))).not.toMatch(/variant|reasoning|effort/i);

      // Provenance: requested high kept, effective null / unadjustable, the exact rule, and the unadjustable warning.
      const brief = body['brief'] as Json;
      expect(brief['binding']).toMatchObject({ ruleId: RULE.id, source: { effort: 'high', requested: { effort: 'high' } }, effective: { effort: null, effortControl: 'unadjustable', effortAction: 'omit' } });
      expect(String((brief['binding'] as { warning: Json }).warning['message'])).toContain('requested high; target has no adjustable effort');
      const [bound] = events(r, 'launch.profileBound');
      expect(bound).toMatchObject({ target: { effort: null, effortAction: 'omit' }, source: { effort: 'high' }, warning: { effortLoss: { requested: 'high', effective: null, direction: 'omitted' } }, provisional: { runner: 'claude-code', effort: 'high' } });

      // The row, and the row after a restart: no effort key, the binding record intact.
      expect(launchOf(r)).not.toHaveProperty('effort');
      await restart(r);
      const reloaded = launchOf(r);
      expect(reloaded).toMatchObject({ status: 'live', runner: 'opencode', model: QWEN, binding: { target: { effort: null, effortAction: 'omit' }, source: { effort: 'high' } } });
      expect(reloaded).not.toHaveProperty('effort');
      expect(omissionRecordProblems(reloaded.binding!)).toEqual([]);
      // A repeat after the restart is the same binding and still carries no effort.
      const again = wire((await negotiate(r)).body);
      expect(again).toMatchObject({ launchId: body['launchId'], model: QWEN });
      expect(again).not.toHaveProperty('effort');
      expect((again['opencode'] as { settings: Json }).settings).not.toHaveProperty('effort');
    });
  }

  it('keeps the effort default for an exact OpenCode launch (absence is keyed on the action, not inferred)', async () => {
    const r = await started({ graph: `nodes:\n  - { id: T2, deps: [], description: d, acceptanceCriteria: [a], runner: opencode, model: ${QWEN}, effort: high }\n`, runner: { profileEquivalence: { mode: 'off' } } as never });
    const ok = await r.orch.claim({ workerId: 'oc-legacy', runner: 'opencode' });
    expect(ok.status).toBe(200);
    expect(ok.body['effort']).toBe('high');
    expect(((ok.body['opencode'] as { settings: Json }).settings)['effort']).toBe('medium');
    const settings = (ok.body['opencode'] as { settings: Json }).settings;
    const cmd = composeOpenCodeCommand({ worktree: String(ok.body['worktree']), launchId: String(ok.body['launchId']), taskId: 'T2', model: QWEN, effort: 'high' }, { template: settings['command'] as string | undefined, settings: settings as never });
    expect(cmd).toContain('--variant high');
  });

  it('a remote omission binding answers with no effort and states it in the row brief', async () => {
    const r = await started({ apiBaseUrl: 'http://orch.example:7070', runner: { access: 'remote', opencode: { effort: 'max' } } as never });
    expect(launchOf(r)).toMatchObject({ access: 'remote', worktree: '', effort: 'high' });
    const remote = (workerId = 'oc-r') => r.orch.claim({ workerId, access: 'remote', negotiation: { executionProfile: OMITTING, claimKey: KEY } });
    expect((await remote()).status).toBe(202);
    await r.orch.tick();
    const ok = await remote();
    expect(ok.status).toBe(200);
    const body = wire(ok.body);
    expect(body).toMatchObject({ runner: 'opencode', model: QWEN });
    expect(body).not.toHaveProperty('effort');
    expect(body).not.toHaveProperty('worktree');
    expect((body['opencode'] as { settings: Json }).settings).not.toHaveProperty('effort');
    expect(JSON.stringify(body)).not.toContain('"max"');
    const row = launchOf(r);
    expect(row).not.toHaveProperty('effort');
    expect((row.briefJson!['binding'] as Json)['effective']).toMatchObject({ effort: null, effortAction: 'omit', effortControl: 'unadjustable' });
    expect(String(row.briefMarkdown)).toContain('no adjustable effort (requested high)');
  });
});

describe('omission requires the rule, the loss policy and negotiated support', () => {
  const unbound = (r: Run): void => {
    expect(launchOf(r).pendingBinding).toBeUndefined();
    expect(events(r, 'launch.bindingReserved')).toEqual([]);
    expect(launchOf(r)).toMatchObject({ status: 'claimable', runner: 'claude-code', effort: 'high' });
  };

  it('without an omission rule: unsupported effort, nothing reserved', async () => {
    const r = await started({ runner: { profileEquivalence: policy({ rules: [] }) } as never });
    expect(incompatibleReason(r, OMITTING)).toBe('unsupported-effort');
    expect((await negotiate(r, OMITTING, 'oc-1', 'T2')).body).toMatchObject({ code: 'ineligible', reason: 'unsupported-effort' });
    unbound(r);
  });

  it('with the rule but loss disallowed: lossy-effort-disallowed, nothing reserved', async () => {
    const r = await started({ runner: { profileEquivalence: policy({ allowLossyEffort: false }) } as never });
    expect(incompatibleReason(r, OMITTING)).toBe('lossy-effort-disallowed');
    expect((await negotiate(r, OMITTING, 'oc-1', 'T2')).status).toBe(409);
    unbound(r);
  });

  it('a worker that does not negotiate omission is ineligible and gets no defaulted effort', async () => {
    const r = await started();
    expect(incompatibleReason(r, NOT_OMITTING)).toBe('omission-unsupported');
    const named = await negotiate(r, NOT_OMITTING, 'oc-1', 'T2');
    expect(named).toMatchObject({ status: 409, body: { code: 'ineligible', reason: 'omission-unsupported' } });
    expect(named.body).not.toHaveProperty('token');
    const any = await negotiate(r, NOT_OMITTING);
    expect(any.status).toBe(404);
    unbound(r);
  });

  it('a repeat that drops omission support after reserving is refused, not handed a defaulted effort', async () => {
    const r = await started();
    expect((await negotiate(r)).status).toBe(202);
    const changed = await negotiate(r, NOT_OMITTING);
    expect(changed.status).toBe(409);
    expect(changed.body).not.toHaveProperty('token');
    expect(launchOf(r).pendingBinding?.target).toMatchObject({ effort: null, effortAction: 'omit' });
  });
});

describe('defaults cannot reintroduce an omitted effort', () => {
  const BAD = 'opencode run --format json --pure -m {model} --variant {effort} < {brief}';

  it('a command template that would send an effort makes the omission route ineligible', async () => {
    const r = await started({ runner: { opencode: { command: BAD } } as never });
    expect(incompatibleReason(r, OMITTING)).toBe('effortReintroduced');
    const named = await negotiate(r, OMITTING, 'oc-1', 'T2');
    expect(named).toMatchObject({ status: 409, body: { reason: 'effortReintroduced' } });
    expect(launchOf(r).pendingBinding).toBeUndefined();
  });

  it('a restart under such a template rolls a pending omission binding back (constraintsChanged) before it can complete', async () => {
    const r = await started();
    expect((await negotiate(r)).status).toBe(202);
    const cfg = r.orch.config;
    await restart(r, { ...cfg, runner: { ...cfg.runner, opencode: { ...cfg.runner.opencode, command: BAD } } });
    await r.orch.tick();
    const l = launchOf(r);
    expect(l.pendingBinding).toBeUndefined();
    expect(l).toMatchObject({ status: 'claimable', runner: 'claude-code', effort: 'high' });
    expect(l.binding).toBeUndefined();
    expect(events(r, 'launch.bindingRolledBack').at(-1)).toMatchObject({ reason: 'constraintsChanged' });
    expect(events(r, 'launch.profileBound')).toEqual([]);
  });

  it('a task whose source effort would come from a built-in default is still held: omission is no bypass', async () => {
    const r = await started({ graph: 'nodes:\n  - { id: T2, deps: [], description: d, acceptanceCriteria: [a], runner: claude-code, model: claude-haiku-5-5 }\n', runner: { confirmProfile: true } as never });
    expect(r.store.listLaunches({ taskId: 'T2' })).toEqual([]);
    const preview = r.orch.previewClaims({ workerId: 'oc-1', executionProfile: OMITTING });
    expect(JSON.stringify(preview.body['eligible'])).not.toContain('T2');
    expect((await negotiate(r)).status).toBe(404);
  });
});

describe('old clients and the other modes keep their contracts', () => {
  it('a legacy claim takes the task only exactly, and cannot retrieve the omission launch', async () => {
    const legacyFirst = await started();
    // An OpenCode legacy worker (no execution profile) is filtered by the stored runner: nothing for it.
    expect((await legacyFirst.orch.claim({ workerId: 'oc-1', runner: 'opencode' })).status).not.toBe(200);
    // A Claude Code legacy worker takes it exactly, with the requested effort.
    const exact = await legacyFirst.orch.claim({ workerId: 'claude-1', runner: 'claude-code' });
    expect(exact).toMatchObject({ status: 200, body: { runner: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' } });

    const r = await started();
    const body = await bindOmission(r);
    const legacy = await r.orch.claim({ workerId: 'oc-1' });
    expect(legacy.status).not.toBe(200);
    expect(legacy.body).not.toHaveProperty('token');
    expect(JSON.stringify(legacy.body)).not.toContain(String(body['token']));
  });

  it('mixed mode preserves the exact selection and refuses negotiation', async () => {
    const r = await started({ runner: { mode: 'mixed' } as never });
    expect(launchOf(r)).toMatchObject({ status: 'claimable', runner: 'claude-code', effort: 'high' });
    expect(launchOf(r).portable).toBeUndefined();
    expect((await negotiate(r)).body).toMatchObject({ code: 'negotiationUnavailable' });
    const exact = await r.orch.claim({ workerId: 'claude-1', runner: 'claude-code' });
    expect(exact).toMatchObject({ status: 200, body: { runner: 'claude-code', effort: 'high' } });
  });

  it('spawn mode spawns the exact runner and effort, the policy notwithstanding', async () => {
    const r = await started({ runner: { mode: 'spawn' } as never });
    const l = launchOf(r);
    expect(l).toMatchObject({ status: 'live', runner: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' });
    expect(l.binding).toBeUndefined();
    expect(r.h.runners.opencode.spawned).toEqual([]);
    expect(r.h.runners['claude-code'].spawned.length).toBe(1);
  });

  it('graph and configuration effort enums still reject null, none and omit', () => {
    for (const v of ['null', 'none', 'omit', '""']) {
      expect(() => parseGraph(`nodes:\n  - { id: T, deps: [], description: d, acceptanceCriteria: [a], effort: ${v} }\n`)).toThrow();
    }
    for (const v of [null, 'none', 'omit']) {
      expect(() => defaultConfig({ runner: { opencode: { effort: v } } } as never)).toThrow();
    }
    expect(defaultConfig().runner.opencode.effort).toBe('medium');
  });
});

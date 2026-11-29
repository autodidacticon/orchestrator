/**
 * provider-profile-equivalence task 5.1: binding provenance and substitution warnings (design §7–§8; model-selection
 * delta "Translation warnings and provenance", "Catalog evidence and route accounting"; pull-runner delta "Bound
 * profile immutability", "Negotiated claim idempotency").
 *
 * - A completed negotiated binding persists one `profileResolution` on the launch row and in its single
 *   `launch.profileBound` event (stage `final`): requested selectors, source and effective profiles, serving route,
 *   endpoint-policy and adapter digests, deployment identity when known, effort action/control/outcome, worker
 *   identity, rule, matrix and policy digests, and the warning. No claim-key or credential hash anywhere.
 * - The claim answer, the rebuilt brief (JSON and Markdown), status (`liveLaunches[].profileResolution`,
 *   `substitutionWarnings`) and review (index `profileWarning`, task and full `profileResolution`) expose it.
 * - Warnings distinguish a remapped effort (ultra → max, down) from an unadjustable one (omitted, effective null).
 * - Retries, a restart and a policy update reuse one identity: the same binding id, warning id and resolution, and no
 *   second `launch.profileBound` event.
 * - Updates never rewrite a binding: the store refuses a patch that changes `binding` (other than the first
 *   `deliveredAt`) or `profileResolution`, and ordinary row updates keep them unchanged.
 * - Old rows still load: a row with no binding metadata keeps its meaning (no provenance), and a row bound before 5.1
 *   (a `binding` without `profileResolution`) is served its projection.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { bindingLines, composeBrief } from '../../../src/brief/compose.js';
import type { ConfigInput } from '../../../src/config.js';
import { recover } from '../../../src/launch/recovery.js';
import {
  bindingRewriteProblem,
  briefBindingOf,
  completeBinding,
  effortOutcomeOf,
  launchProfileResolution,
  profileResolutionOf,
  substitutionWarningOf,
  type BoundBinding,
  type PendingBinding,
} from '../../../src/launch/negotiation.js';
import { Orchestrator } from '../../../src/loop/orchestrator.js';
import { indexOf, publishedResolution, reviewAnswer, type ReviewBundle } from '../../../src/operator/review.js';
import { endpointPolicyDigestOf } from '../../../src/runner/endpoint-policy.js';
import { endpointPolicySchema } from '../../../src/runner/equivalence.js';
import { MultiRunner } from '../../../src/runner/multi.js';
import type { Launch, Store } from '../../../src/state/store.js';
import { type Backend, backends } from '../../state/backends.js';
import { makeHarness, type Harness } from '../../loop/harness.js';

type Json = Record<string, unknown>;

const KEY = 'k'.repeat(24);
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CLAUDE: Json = { protocol: 1, runner: 'claude-code', inventory: [{ runner: 'claude-code', author: 'anthropic', model: 'claude-opus-5-5', effortControl: { kind: 'levels', levels: LEVELS } }] };

// The omission route of task 3.7: a Claude haiku/high task bound to Qwen3 Coder Next, which has no adjustable effort.
const OR = 'team-openrouter';
const OR_POLICY = { id: OR, route: 'gateway', servingProvider: 'openrouter', endpoints: ['deepinfra', 'together'] };
const OR_DIGEST = endpointPolicyDigestOf(endpointPolicySchema.parse(OR_POLICY));
const QWEN = 'openrouter/qwen/qwen3-coder-next';
const ADAPTER = `sha256:${'a'.repeat(64)}`;
const QWEN_ENTRY = {
  runner: 'opencode',
  author: 'qwen',
  servingProvider: 'openrouter',
  endpointPolicy: OR,
  endpointPolicyDigest: OR_DIGEST,
  routeEnforcement: ['model-pin', 'provider-only', 'require-parameters', 'fallback-control'],
  model: QWEN,
  effortControl: { kind: 'unadjustable' },
  adapterDigest: ADAPTER,
};
const OMITTING: Json = { protocol: 1, runner: 'opencode', inventory: [QWEN_ENTRY], features: { effortOmission: true } };
const OMIT_RULE = { id: 'haiku-high-omit-qwen', source: { runner: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, target: { runner: 'opencode', author: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR, model: QWEN, effortAction: 'omit' } };

const POLICY: Json = {
  mode: 'pull-equivalent',
  allowedTargets: [
    { runner: 'claude-code', provider: 'anthropic' },
    { runner: 'codex', provider: 'openai' },
    { runner: 'opencode', provider: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR },
  ],
  endpointPolicies: [OR_POLICY],
  targets: [{ id: 'economical-openrouter', role: 'economical', runner: 'opencode', author: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR, model: QWEN, effortControl: { kind: 'unadjustable' } }],
  rules: [OMIT_RULE],
  allowLossyEffort: true,
};

// R: a Codex Astra/ultra task a Claude worker runs as Opus/max (the bundled ultra-to-max remap, lossy down).
// O: the omission task. X: a Claude task a matching Claude worker takes exactly.
const GRAPH = `nodes:
  - { id: R, deps: [], description: d, acceptanceCriteria: [a], runner: codex, model: gpt-6.2-astra, effort: ultra }
  - { id: O, deps: [], description: d, acceptanceCriteria: [a], runner: claude-code, model: claude-haiku-5-5, effort: high }
  - { id: X, deps: [], description: d, acceptanceCriteria: [a], runner: claude-code, model: claude-opus-5-5, effort: high }
  - { id: M, kind: milestone, gated: true, deps: [R, O, X] }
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

async function started(b: Backend = backends[0]!, config: ConfigInput = {}): Promise<Run> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-ppe-5-1-'));
  dirs.push(dir);
  const store = await b.open(dir);
  opened.push(store);
  const h = makeHarness({
    graph: GRAPH,
    store,
    dir: path.join(dir, 'data'),
    config: {
      leaseTtlMs: 60_000,
      capacity: 3,
      ...config,
      runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never, ...(config.runner ?? {}) },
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

async function restart(r: Run): Promise<void> {
  const store = await r.b.reopen(r.store, r.dir);
  opened.push(store);
  const o = new Orchestrator({ store, config: r.orch.config, graphSource: r.h.source, runner: new MultiRunner(r.h.runners), workspace: r.h.workspace, verifier: r.h.verifier, clock: () => r.h.now.value });
  r.store = store;
  r.orch = o;
  await o.loadGraph();
  await recover(o);
}

const launchOf = (r: Run, taskId: string): Launch => [...r.store.listLaunches({ taskId })].sort((a, b) => a.launchNo - b.launchNo).at(-1)!;
const events = (r: Run, taskId: string, kind: string): Json[] => r.store.listEvents({ taskId, kind }).map((e) => e.payload as Json);
const wire = (v: unknown): Json => JSON.parse(JSON.stringify(v)) as Json;
const negotiate = (r: Run, workerId: string, profile: Json, taskId: string) => r.orch.claim({ workerId, taskId, negotiation: { executionProfile: profile, claimKey: KEY } });

/** Reserve, let the tick stage and complete, then the owner's repeat: the 200 answer. */
async function bind(r: Run, workerId: string, profile: Json, taskId: string): Promise<Json> {
  const first = await negotiate(r, workerId, profile, taskId);
  expect(first.status, JSON.stringify(first.body)).toBe(202);
  expect((first.body['profileResolution'] as Json)['stage']).toBe('provisional');
  await r.orch.tick();
  const ok = await negotiate(r, workerId, profile, taskId);
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  return wire(ok.body);
}

/** No claim-key hash, credential hash or launch token in a served or logged value. */
function expectNoSecret(v: unknown, l: Launch): void {
  const text = JSON.stringify(v);
  expect(text).not.toContain('keyHash');
  expect(text).not.toContain('credentialHash');
  expect(text).not.toContain(l.binding!.keyHash);
  expect(text).not.toContain(l.token);
}

describe('pure provenance rules', () => {
  const pending: PendingBinding = {
    state: 'pending',
    bindingId: 'b-1',
    workerId: 'w-1',
    access: 'local',
    keyHash: 'f'.repeat(64),
    protocol: 1,
    executionProfileDigest: `sha256:${'e'.repeat(64)}`,
    outcome: 'translated',
    source: { runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effort: 'ultra', requested: { runner: 'codex', model: 'gpt-6.2-astra', effort: 'ultra' } },
    target: { runner: 'claude-code', author: 'anthropic', model: 'claude-opus-5-5', effort: 'max', effortControl: 'controlled', effortAction: 'remap', commitPolicy: 'agent' },
    ruleId: 'coding-v1.complex',
    effortRuleId: 'coding-v1.ultra-to-max',
    matrix: 'coding-v1',
    matrixDigest: `sha256:${'1'.repeat(64)}`,
    policyDigest: `sha256:${'2'.repeat(64)}`,
    graphRev: 'rev-1',
    reservedAt: 10,
    expiresAt: 100,
  };

  it('classifies effort by the recorded action only', () => {
    expect(effortOutcomeOf({ target: { effortAction: 'preserve' } })).toBe('preserved');
    expect(effortOutcomeOf({ target: { effortAction: 'remap' } })).toBe('remapped');
    expect(effortOutcomeOf({ target: { effortAction: 'omit' } })).toBe('unadjustable');
  });

  it('projects a pending reservation as provisional and a completed binding as final, without a secret', () => {
    const p = profileResolutionOf(pending);
    expect(p).toMatchObject({ version: 1, stage: 'provisional', bindingId: 'b-1', requested: { runner: 'codex', effort: 'ultra' }, effort: { outcome: 'remapped', requested: 'ultra', effective: 'max', lossy: true, direction: 'down', ruleId: 'coding-v1.ultra-to-max' } });
    expect(p).not.toHaveProperty('boundAt');
    const bound = completeBinding(pending, 50);
    const f = profileResolutionOf(bound);
    expect(f).toMatchObject({ stage: 'final', boundAt: 50, worker: { id: 'w-1', access: 'local', protocol: 1 }, servingRoute: { runner: 'claude-code', author: 'anthropic' } });
    expect(JSON.stringify(f)).not.toContain('f'.repeat(64));
  });

  it('bindingRewriteProblem admits only the first deliveredAt on a bound row', () => {
    const b: BoundBinding = completeBinding(pending, 50);
    const r = profileResolutionOf(b);
    const row = { binding: b, profileResolution: r };
    expect(bindingRewriteProblem(row, { progressAt: 1 } as never)).toBeUndefined();
    expect(bindingRewriteProblem(row, { binding: { ...b } })).toBeUndefined();
    expect(bindingRewriteProblem(row, { binding: { ...b, deliveredAt: 60 } })).toBeUndefined();
    expect(bindingRewriteProblem({ ...row, binding: { ...b, deliveredAt: 60 } }, { binding: { ...b, deliveredAt: 70 } })).toContain('already handed over');
    expect(bindingRewriteProblem(row, { binding: { ...b, target: { ...b.target, model: 'claude-haiku-5-5' } } })).toContain('immutable');
    expect(bindingRewriteProblem(row, { binding: undefined })).toContain('cannot be removed');
    expect(bindingRewriteProblem(row, { profileResolution: { ...r, ruleId: 'other' } })).toContain('immutable');
    expect(bindingRewriteProblem(row, { profileResolution: { ...r } })).toBeUndefined();
    // A row without a binding (exact, legacy, or pending) is not constrained.
    expect(bindingRewriteProblem({}, { binding: b, profileResolution: r })).toBeUndefined();
  });

  it('old rows: no metadata means no provenance; a binding without a resolution is projected', () => {
    expect(launchProfileResolution({})).toBeUndefined();
    expect(substitutionWarningOf({ taskId: 'T', launchId: 'L' })).toBeUndefined();
    const b = completeBinding(pending, 50);
    expect(launchProfileResolution({ binding: b })).toEqual(profileResolutionOf(b));
  });

  it('the brief section says remapped or unadjustable, never "running at" an omitted level', () => {
    const remap = bindingLines(briefBindingOf(pending)).join('\n');
    expect(remap).toContain('Effort remapped down from `ultra` to `max` by rule `coding-v1.ultra-to-max`');
    const omit: PendingBinding = {
      ...pending,
      source: { runner: 'claude-code', author: 'anthropic', model: 'claude-haiku-5-5', effort: 'high', requested: { effort: 'high' } },
      target: { runner: 'opencode', author: 'qwen', model: QWEN, servingProvider: 'openrouter', endpointPolicy: OR, deployment: { checkpointRevision: 'rev-abc', quantization: 'fp8', runtime: 'vllm' }, adapterDigest: ADAPTER, effort: null, effortControl: 'unadjustable', effortAction: 'omit', commitPolicy: 'agent' },
      ruleId: OMIT_RULE.id,
      effortRuleId: undefined,
    };
    const text = bindingLines(briefBindingOf(omit)).join('\n');
    expect(text).toContain('Effort unadjustable: requested `high`; the target has no adjustable effort');
    expect(text).toContain('Deployment: checkpoint `rev-abc`, quantization `fp8`, runtime `vllm`.');
    expect(text).toContain(`Adapter options digest \`${ADAPTER}\``);
    // The run line states no level; only the request line names high, as the request.
    const runLine = text.split('\n').find((l) => l.startsWith('- Run this task'))!;
    expect(runLine).toContain('effort none: the target has no adjustable effort (requested high)');
    expect(runLine).not.toContain('effort `high`');
    expect(briefBindingOf(omit).effort).toMatchObject({ outcome: 'unadjustable', effective: null, direction: 'omitted', ruleId: OMIT_RULE.id });
  });
});

describe('binding provenance on every surface', () => {
  for (const b of backends) {
    it(`persists one final resolution and exposes it in claim, brief, status and review (${b.name})`, async () => {
      const r = await started(b);
      const remapBody = await bind(r, 'claude-1', CLAUDE, 'R');
      const omitBody = await bind(r, 'oc-1', OMITTING, 'O');
      const exactBody = await bind(r, 'claude-2', CLAUDE, 'X');

      // The row: final provenance written once with the binding.
      const R = launchOf(r, 'R');
      const O = launchOf(r, 'O');
      const X = launchOf(r, 'X');
      expect(R.profileResolution).toEqual(profileResolutionOf(R.binding!));
      expect(R.profileResolution).toMatchObject({
        stage: 'final',
        outcome: 'translated',
        requested: { runner: 'codex', model: 'gpt-6.2-astra', effort: 'ultra' },
        source: { runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effort: 'ultra' },
        effective: { runner: 'claude-code', author: 'anthropic', model: 'claude-opus-5-5', effort: 'max', effortAction: 'remap', effortControl: 'controlled' },
        servingRoute: { runner: 'claude-code', author: 'anthropic' },
        effort: { outcome: 'remapped', requested: 'ultra', effective: 'max', lossy: true, direction: 'down' },
        worker: { id: 'claude-1', access: 'local' },
        warning: { effort: 'remapped' },
      });
      expect(O.profileResolution).toMatchObject({
        stage: 'final',
        outcome: 'translated',
        requested: { runner: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' },
        effective: { runner: 'opencode', author: 'qwen', model: QWEN, effort: null, effortAction: 'omit', effortControl: 'unadjustable' },
        servingRoute: { runner: 'opencode', author: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR, endpointPolicyDigest: OR_DIGEST },
        adapterDigest: ADAPTER,
        effort: { outcome: 'unadjustable', requested: 'high', effective: null, lossy: true, direction: 'omitted', ruleId: OMIT_RULE.id },
        ruleId: OMIT_RULE.id,
        warning: { effort: 'unadjustable' },
      });
      expect(O).not.toHaveProperty('effort');
      expect(X.profileResolution).toMatchObject({ stage: 'final', outcome: 'exact', effort: { outcome: 'preserved', lossy: false } });
      expect(X.profileResolution).not.toHaveProperty('warning');

      // The event: one final profileBound per binding, carrying the same resolution.
      for (const [t, l] of [['R', R], ['O', O], ['X', X]] as const) {
        const ev = events(r, t, 'launch.profileBound');
        expect(ev).toHaveLength(1);
        expect(ev[0]).toMatchObject({ stage: 'final', bindingId: l.binding!.bindingId });
        expect(ev[0]!['profileResolution']).toEqual(wire(l.profileResolution));
        expectNoSecret(ev[0], l);
      }

      // The claim answer.
      expect(remapBody['profileResolution']).toEqual(wire(R.profileResolution));
      expect(omitBody['profileResolution']).toEqual(wire(O.profileResolution));
      expect(exactBody['profileResolution']).toEqual(wire(X.profileResolution));
      expectNoSecret(remapBody['profileResolution'], R);

      // The warnings distinguish a remapped effort from an unadjustable one.
      const rw = (R.profileResolution!.warning!).message;
      const ow = (O.profileResolution!.warning!).message;
      expect(rw).toContain('remapped down to max');
      expect(rw).not.toContain('no adjustable effort');
      expect(ow).toContain('requested high; target has no adjustable effort');
      expect(ow).not.toContain('remapped');

      // The brief on disk: JSON binding carries the effort provenance and warning kind; Markdown says it in words.
      const briefOf = (l: Launch) => ({
        json: JSON.parse(readFileSync(path.join(l.worktree, '.orchestrator', 'brief.json'), 'utf8')) as Json,
        md: readFileSync(path.join(l.worktree, '.orchestrator', 'brief.md'), 'utf8'),
      });
      const rb = briefOf(R);
      expect(rb.json['binding']).toMatchObject({ bindingId: R.binding!.bindingId, effort: { outcome: 'remapped' }, warning: { id: R.profileResolution!.warning!.id, effort: 'remapped' }, worker: { id: 'claude-1' } });
      expect(rb.md).toContain('Effort remapped down from `ultra` to `max`');
      const ob = briefOf(O);
      expect(ob.json['binding']).toMatchObject({ effort: { outcome: 'unadjustable', effective: null }, warning: { effort: 'unadjustable' } });
      expect(ob.md).toContain('Effort unadjustable: requested `high`');
      expect(ob.md).toContain(`Adapter options digest \`${ADAPTER}\``);

      // Status: each live launch's resolution, and one substitution warning per translated binding.
      const status = wire(r.orch.status());
      const live = status['liveLaunches'] as Json[];
      expect(live.find((l) => l['taskId'] === 'R')!['profileResolution']).toEqual(wire(R.profileResolution));
      expect(live.find((l) => l['taskId'] === 'O')).not.toHaveProperty('effort');
      const warnings = status['substitutionWarnings'] as Json[];
      expect(warnings.map((w) => [w['taskId'], w['effort']]).sort()).toEqual([
        ['O', 'unadjustable'],
        ['R', 'remapped'],
      ]);
      expect(warnings.find((w) => w['taskId'] === 'O')).toMatchObject({ requested: 'claude-code/claude-haiku-5-5/high', effective: `opencode/${QWEN}/none`, warningId: O.profileResolution!.warning!.id });
      expectNoSecret(status['substitutionWarnings'], R);
      expectNoSecret(live, O);

      // Review: the published launch's provenance, never the task's latest launch or a fresh resolution.
      for (const [t, l] of [['R', R], ['O', O], ['X', X]] as const) {
        r.store.createJob({ jobId: `j-${t}`, taskId: t, launchId: l.launchId, sealedSha: 's', baseSha: 'b', status: 'published', publishedSha: `p-${t}`, applied: true, createdAt: 1, updatedAt: 1 });
      }
      expect(publishedResolution(r.orch, 'R')).toEqual(R.profileResolution);
      const bundle: ReviewBundle = { milestone: 'M', integrationSha: 'i', reviewVersion: 1, tag: 'milestone/M/v1', baseline: 'b', diffStat: '', acceptanceCriteria: [], closure: ['R', 'O', 'X'].map((taskId) => ({ taskId, status: 'done' })) };
      const extras = new Map(['R', 'O', 'X'].map((t) => [t, { title: t, profileResolution: publishedResolution(r.orch, t) }]));
      const index = wire(indexOf(bundle, extras, { statLines: 10, summaryChars: 100 }));
      const entries = index['closure'] as Json[];
      expect(entries.find((e) => e['taskId'] === 'R')!['profileWarning']).toMatchObject({ id: R.profileResolution!.warning!.id, effort: 'remapped', requested: 'codex/gpt-6.2-astra/ultra', effective: 'claude-code/claude-opus-5-5/max' });
      expect(entries.find((e) => e['taskId'] === 'O')!['profileWarning']).toMatchObject({ effort: 'unadjustable', effective: `opencode/${QWEN}/none` });
      expect(entries.find((e) => e['taskId'] === 'X')).not.toHaveProperty('profileWarning');

      // The review route's task and full views, with the milestone shown as submitted.
      const src = {
        store: r.store,
        config: r.orch.config,
        graph: () => r.orch.graph(),
        entry: (id: string) => (id === 'M' ? { ...r.orch.entry('M'), status: { kind: 'submitted' }, integrationSha: 'i', reviewVersion: 1 } : r.orch.entry(id)),
        payloadOf: (n: never) => r.orch.payloadOf(n),
        acceptanceCriteria: (n: never) => r.orch.acceptanceCriteria(n),
        reviewBundle: async () => ({ ok: true as const, bundle: bundle as unknown as Json }),
        workspace: r.h.workspace,
      } as never;
      const task = wire((await reviewAnswer(src, 'M', { task: 'O', full: false })).body);
      expect((task['closure'] as Json[])[0]!['profileResolution']).toEqual(wire(O.profileResolution));
      const full = wire((await reviewAnswer(src, 'M', { full: true })).body);
      const fc = full['closure'] as Json[];
      expect(fc.find((c) => c['taskId'] === 'R')!['profileResolution']).toEqual(wire(R.profileResolution));
      expectNoSecret(full, R);
      expectNoSecret(task, O);
    });
  }
});

describe('one identity across retries, restarts and updates', () => {
  for (const b of backends) {
    it(`a repeat, a restart and a policy change return the same binding and warning, with one event (${b.name})`, async () => {
      const r = await started(b);
      const first = await bind(r, 'claude-1', CLAUDE, 'R');
      const before = launchOf(r, 'R');
      const id = before.profileResolution!.warning!.id;

      const again = wire((await negotiate(r, 'claude-1', CLAUDE, 'R')).body);
      expect(again['profileResolution']).toEqual(first['profileResolution']);

      await restart(r);
      const afterRestart = wire((await negotiate(r, 'claude-1', CLAUDE, 'R')).body);
      expect(afterRestart['profileResolution']).toEqual(first['profileResolution']);

      // The matrix policy changes (a configure override): the bound launch keeps its resolution.
      r.store.setKv('config.overrides', JSON.stringify({ profileEquivalence: { ...POLICY, allowLossyEffort: false } }));
      expect(r.orch.effective().profileEquivalence.digest).not.toBe(before.profileResolution!.policyDigest);
      await r.orch.tick();
      const afterPolicy = await negotiate(r, 'claude-1', CLAUDE, 'R');
      expect(afterPolicy.status).toBe(200);
      expect(wire(afterPolicy.body)['profileResolution']).toEqual(first['profileResolution']);
      expect((wire(afterPolicy.body)['profileResolution'] as Json)['warning']).toMatchObject({ id });

      const after = launchOf(r, 'R');
      expect(after.profileResolution).toEqual(before.profileResolution);
      expect({ ...after.binding, deliveredAt: undefined }).toEqual({ ...before.binding, deliveredAt: undefined });
      expect(events(r, 'R', 'launch.profileBound')).toHaveLength(1);
      expect(events(r, 'R', 'launch.bindingReserved')).toHaveLength(1);
    });

    it(`the store refuses to rewrite a bound launch's binding or provenance (${b.name})`, async () => {
      const r = await started(b);
      await bind(r, 'oc-1', OMITTING, 'O');
      const l = launchOf(r, 'O');
      // Ordinary row updates (progress, heartbeat, notices) leave the binding and its provenance as they are.
      r.store.updateLaunch(l.launchId, { progressAt: 123, lastSignal: 'heartbeat', notices: [{ kind: 'nudge' }] });
      expect(launchOf(r, 'O').profileResolution).toEqual(l.profileResolution);
      expect(() => r.store.updateLaunch(l.launchId, { binding: { ...l.binding!, target: { ...l.binding!.target, effort: 'high', effortAction: 'preserve' } } })).toThrow(/immutable/);
      expect(() => r.store.updateLaunch(l.launchId, { profileResolution: { ...l.profileResolution!, effort: { ...l.profileResolution!.effort, outcome: 'preserved' } } })).toThrow(/immutable/);
      expect(() => r.store.updateLaunch(l.launchId, { binding: undefined })).toThrow(/cannot be removed/);
      // Refused writes changed nothing, also after a reopen.
      await restart(r);
      const reloaded = launchOf(r, 'O');
      expect(reloaded.profileResolution).toEqual(l.profileResolution);
      expect(reloaded.binding!.target).toEqual(l.binding!.target);
      expect(reloaded.progressAt).toBe(123);
    });
  }
});

describe('an exact binding whose effort the kind normalized', () => {
  it('reports the normalization honestly: preserved action, kind fallback, lossy, no warning', async () => {
    const graph = `nodes:\n  - { id: U, deps: [], description: d, acceptanceCriteria: [a], runner: claude-code, model: claude-opus-5-5, effort: ultra }\n`;
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-ppe-5-1-u-'));
    dirs.push(dir);
    const store = await backends[0]!.open(dir);
    opened.push(store);
    const h = makeHarness({ graph, store, dir: path.join(dir, 'data'), config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never }, health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 }, budgets: { maxLaunchMs: 0, maxRunCostUsd: 0 } } });
    await h.orch.tick();
    for (const l of h.store.listLaunches({ status: 'claimable' })) {
      const od = path.join(l.worktree, '.orchestrator');
      mkdirSync(od, { recursive: true });
      const { markdown, json } = composeBrief(h.orch.briefInput(l), { fallbackPath: path.join(od, 'report.json') });
      writeFileSync(path.join(od, 'brief.json'), JSON.stringify(json, null, 2));
      writeFileSync(path.join(od, 'brief.md'), markdown);
    }
    const r: Run = { h, b: backends[0]!, dir, orch: h.orch, store };
    const body = await bind(r, 'claude-1', CLAUDE, 'U');
    const u = launchOf(r, 'U');
    expect(u).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'max' });
    expect(u.profileResolution).toMatchObject({ outcome: 'exact', effort: { outcome: 'preserved', requested: 'ultra', effective: 'max', lossy: true, kindFallback: true, direction: 'down' } });
    expect(u.profileResolution).not.toHaveProperty('warning');
    expect(body['profileResolution']).toEqual(wire(u.profileResolution));
    expect(readFileSync(path.join(u.worktree, '.orchestrator', 'brief.md'), 'utf8')).toContain('- Effort `max`: requested `ultra`, which runner kind `claude-code` does not accept, so its existing fallback applies.');
    expect((wire(r.orch.status())['substitutionWarnings'] as Json[])).toEqual([]);
  });
});

describe('old rows still load', () => {
  for (const b of backends) {
    it(`a row with no binding metadata and a row bound before 5.1 load and serve (${b.name})`, async () => {
      const r = await started(b);
      await bind(r, 'claude-1', CLAUDE, 'R');
      const bound = launchOf(r, 'R');
      // A row written by the 3.4 code: the binding without its resolution, as an older daemon left it.
      const { profileResolution: _drop, ...legacyBound } = bound;
      const legacyId = `${bound.launchId}-old`;
      r.store.createLaunch({ ...legacyBound, launchId: legacyId, token: `${bound.token}-old`, launchNo: bound.launchNo + 100 });
      // An exact row from before negotiation existed: no portable, pendingBinding, binding or profileResolution.
      const exact = launchOf(r, 'X');
      const plainId = `${exact.launchId}-plain`;
      const { portable: _p, ...plain } = exact;
      r.store.createLaunch({ ...plain, launchId: plainId, token: `${exact.token}-plain`, launchNo: exact.launchNo + 100, status: 'ended', endedAt: 5 });
      await restart(r);

      const legacy = r.store.getLaunch(legacyId)!;
      expect(legacy).not.toHaveProperty('profileResolution');
      expect(launchProfileResolution(legacy)).toEqual(profileResolutionOf(legacy.binding!));
      expect(launchProfileResolution(legacy)).toMatchObject({ stage: 'final', effort: { outcome: 'remapped' } });
      const old = r.store.getLaunch(plainId)!;
      expect(launchProfileResolution(old)).toBeUndefined();
      expect(substitutionWarningOf(old)).toBeUndefined();

      const status = wire(r.orch.status());
      const ids = (status['substitutionWarnings'] as Json[]).map((w) => w['launchId']);
      expect(ids).toContain(legacyId);
      expect(ids).not.toContain(plainId);
      expect((status['liveLaunches'] as Json[]).find((l) => l['launchId'] === legacyId)!['profileResolution']).toEqual(wire(profileResolutionOf(legacy.binding!)));
    });
  }
});

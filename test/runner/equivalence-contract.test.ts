import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { refreshCatalog } from '../../src/runner/catalog.js';
import { CODING_V1_EFFORT_CLASSES, CODING_V1_EVIDENCE_DATE, CODING_V1_OPEN_WEIGHT, CODING_V1_OPEN_WEIGHT_AUTHORS, codingV1Digest, openWeightTargetCell } from '../../src/runner/coding-v1.js';
import { checkServedBackend, endpointPolicyDigestOf, permitsFallback, remainingEndpoints } from '../../src/runner/endpoint-policy.js';
import { DEFAULT_PROFILE_EQUIVALENCE, profileEquivalenceConfigSchema, policyDigestOf } from '../../src/runner/equivalence-config.js';
import { endpointPolicySchema, parseExecutionProfile, type EndpointPolicy, type ExecutionProfile, type ResolutionResult } from '../../src/runner/equivalence.js';
import { capturedRequestProblems, openCodeRoute, openCodeRouteForClaim, type OpenCodeRoute } from '../../src/runner/opencode-policy.js';
import { exactSelection, resolveProfile, type RunMode, type SourceDefault, type TaskSelectors } from '../../src/runner/resolve-profile.js';
import { DEFAULT_MODEL_BY_KIND, type Effort, type RunnerKind } from '../../src/runner/selection.js';

// Task 6.5 of openspec/changes/provider-profile-equivalence: offline catalog and gateway/adapter contract fixtures for
// the twelve open-weight cells (design §2 "Open-weight candidate cells", §3 "Open-weight effort matrix", §4
// `endpointPolicies`; specs/model-selection "Open-weight candidate registry", "Partial effort ladders", "Explicit effort
// omission", "Gateway route constraints", "Self-hosted model identity", "Catalog evidence and route accounting").
// The fixtures under test/fixtures/equivalence/{catalog,gateway,deployments} are hand-written from the design tables,
// not generated from coding-v1.ts, so a drift on either side fails here. Every cell, deployment and route is evaluated
// on its own; nothing here calibrates a cell as a replacement (no model, gateway, or network is called).

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const fixture = (path: string): Json => JSON.parse(readFileSync(new URL(`../fixtures/equivalence/${path}`, import.meta.url), 'utf8'));
const CATALOG = fixture('catalog/openrouter-2026-11-28.json');
const DRIFT = fixture('catalog/drift.json');
const GATEWAY = fixture('gateway/cells.json');
const IGNORED = fixture('gateway/ignored-parameters.json');
const EXHAUSTION = fixture('gateway/exhaustion.json');
const LOCAL = fixture('deployments/local.json');

/** it.each rows: [name or id, fixture entry]. */
const named = (xs: Json[]): [string, Json][] => xs.map((x) => [x.name ?? x.id, x]);

const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const BASE_ALLOWED = [
  { runner: 'claude-code', provider: 'anthropic' },
  { runner: 'codex', provider: 'openai' },
];
const DEFAULTS: Record<RunnerKind, SourceDefault> = {
  'claude-code': { model: DEFAULT_MODEL_BY_KIND['claude-code'], effort: 'medium', modelConfirmed: true, effortConfirmed: true },
  codex: { model: DEFAULT_MODEL_BY_KIND.codex, effort: 'medium', modelConfirmed: true, effortConfirmed: true },
  opencode: { model: DEFAULT_MODEL_BY_KIND.opencode, effort: 'medium', modelConfirmed: true, effortConfirmed: true },
  agy: { model: DEFAULT_MODEL_BY_KIND.agy, effort: 'medium', modelConfirmed: true, effortConfirmed: true },
};

const ep = (p: Json): EndpointPolicy => endpointPolicySchema.parse(p);
const pd = (p: Json): string => endpointPolicyDigestOf(ep(p));
const cellFixture = (id: string): Json => {
  const c = CATALOG.cells.find((x: Json) => x.id === id);
  if (!c) throw new Error(`no catalog fixture cell ${id}`);
  return c;
};
const controlOf = (c: Json): Json => (c.levels === null ? { kind: 'unadjustable' } : { kind: 'levels', levels: c.levels });

/** The selectable cell, built only from the fixture's literal data. */
const literalCell = (c: Json, endpointPolicy: string): Json => ({
  id: c.id,
  role: c.role,
  runner: 'opencode',
  author: c.author,
  servingProvider: 'openrouter',
  endpointPolicy,
  model: c.selector,
  effortControl: controlOf(c),
  evidenceDate: CATALOG.evidenceDate,
});

/** Validate through the configuration schema (the file/CLI/MCP/HTTP path) and digest it as configuration does. */
function policyOf(extra: Json): { policy: Json; digest: string } {
  const r = profileEquivalenceConfigSchema.safeParse({ mode: 'pull-equivalent', allowedTargets: BASE_ALLOWED, ...extra });
  if (!r.success) throw new Error(JSON.stringify(r.error.issues));
  return { policy: r.data, digest: policyDigestOf(r.data) };
}
function refusedPolicy(extra: Json): string[] {
  const r = profileEquivalenceConfigSchema.safeParse({ mode: 'pull-equivalent', allowedTargets: BASE_ALLOWED, ...extra });
  if (r.success) throw new Error('expected the policy to be refused');
  return r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
}
function workerOf(inventory: Json[], features: Json = {}): ExecutionProfile {
  const r = parseExecutionProfile({ protocol: 1, runner: 'opencode', inventory, features });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
}
function resolveWith(task: TaskSelectors, extra: Json, w: ExecutionProfile | undefined, mode: RunMode = 'pull', runKind: RunnerKind = 'claude-code'): ResolutionResult {
  const p = extra.__parsed ?? policyOf(extra);
  return resolveProfile({ mode, policy: p.policy, policyDigest: p.digest, matrixDigest: codingV1Digest(), task, runKind, defaults: DEFAULTS, ...(w ? { worker: w } : {}) });
}
const verdict = (r: ResolutionResult): string => (r.outcome === 'unavailable' ? r.reason : r.outcome === 'translated' ? (r.effective.effortAction === 'preserve' ? 'preserve' : r.effective.effortAction) : `exact:${r.basis}`);

// A gateway route for one cell, with the fixture's endpoint policy.
const GW = GATEWAY.endpointPolicy;
const GW_ID: string = GW.id;
const gwEntry = (c: Json, extra: Json = {}): Json => ({
  runner: 'opencode',
  author: c.author,
  servingProvider: 'openrouter',
  endpointPolicy: GW_ID,
  endpointPolicyDigest: pd(GW),
  model: c.selector,
  effortControl: controlOf(c),
  tools: true,
  routeEnforcement: GATEWAY.routeEnforcement,
  ...extra,
});
const gwAllowed = (author: string, endpointPolicy = GW_ID) => ({ runner: 'opencode', provider: author, servingProvider: 'openrouter', endpointPolicy });
/** The policy that evaluates exactly one cell on its own route: only its author allowed, only it selected. */
const isolated = (c: Json, extra: Json = {}): Json => ({
  endpointPolicies: [GW],
  allowedTargets: [...BASE_ALLOWED, gwAllowed(c.author)],
  targets: [literalCell(c, GW_ID)],
  ...extra,
});
const sourceOf = (c: Json): string => GATEWAY.sources[c.role];
const ruleTarget = (c: Json, extra: Json = {}): Json => ({ runner: 'opencode', author: c.author, servingProvider: 'openrouter', endpointPolicy: GW_ID, model: c.selector, ...extra });

let fetchSpy: ReturnType<typeof vi.fn>;
beforeAll(() => {
  fetchSpy = vi.fn(() => {
    throw new Error('task 6.5 contract tests are offline');
  });
  vi.stubGlobal('fetch', fetchSpy);
});
afterAll(() => {
  // No catalog discovery, gateway, or model call happened anywhere in this suite.
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------------------------------------------
describe('catalog fixtures: the twelve cells as the design states them', () => {
  it('lists twelve distinct cells (3 complex, 5 general, 4 economical) by the registered canonical authors (never the gateway)', () => {
    expect(CATALOG.cells).toHaveLength(12);
    expect(new Set(CATALOG.cells.map((c: Json) => c.id)).size).toBe(12);
    expect(CATALOG.cells.filter((c: Json) => c.role === 'complex')).toHaveLength(3);
    expect(CATALOG.cells.filter((c: Json) => c.role === 'general')).toHaveLength(5);
    expect(CATALOG.cells.filter((c: Json) => c.role === 'economical')).toHaveLength(4);
    expect(new Set(CATALOG.cells.map((c: Json) => c.author))).toEqual(new Set(CODING_V1_OPEN_WEIGHT_AUTHORS));
    expect(CATALOG.cells.some((c: Json) => c.author === 'openrouter')).toBe(false);
    expect(CATALOG.evidenceDate).toBe(CODING_V1_EVIDENCE_DATE);
  });

  it.each(named(CATALOG.cells))('%s: the bundled candidate, its effort class, and its selectable cell match the design', (_id, c: Json) => {
    const bundled = CODING_V1_OPEN_WEIGHT.find((x) => x.id === c.id);
    expect(bundled).toEqual({
      id: c.id,
      role: c.role,
      referencePair: c.referencePair,
      name: c.name,
      author: c.author,
      selector: c.selector,
      apiId: c.apiId,
      weights: c.weights,
      effortClass: c.effortClass,
      evidenceDate: CATALOG.evidenceDate,
    });
    // OpenCode keeps the full selector; the direct OpenRouter API ID drops only the gateway prefix.
    expect(c.selector).toBe(`openrouter/${c.apiId}`);
    expect(c.apiId.split('/')[0]).toBe(c.author);
    expect(CODING_V1_EFFORT_CLASSES[c.effortClass as 'A'].control).toEqual(controlOf(c));
    expect(openWeightTargetCell(c.id, GW_ID)).toEqual(literalCell(c, GW_ID));
  });

  it('the dated baseline snapshot reports every cell unchanged in its own class under a new, digested revision', () => {
    const r = refreshCatalog({ snapshot: CATALOG.snapshot, revision: 'coding-v1-contract-2026-11-28' });
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    expect(r.value).toMatchObject({ basedOn: 'coding-v1', basedOnDigest: codingV1Digest(), fetchedAt: '2026-11-28', changed: false, unreviewed: [] });
    for (const c of CATALOG.cells) {
      expect(r.value.candidates.find((x) => x.apiId === c.apiId)).toEqual({ selector: c.selector, apiId: c.apiId, bundledClass: c.effortClass, status: ['unchanged'], observedClass: c.effortClass, tools: true });
    }
    // Class E rows advertise no selector at all: no efforts field, not an empty or null one.
    for (const m of CATALOG.snapshot.models) {
      const c = CATALOG.cells.find((x: Json) => x.apiId === m.id);
      expect('efforts' in m).toBe(c.effortClass !== 'E');
    }
  });
});

describe('catalog drift: partial ladders, absent/null effort metadata, toggles and new variants are reported, never adopted', () => {
  const applied = (k: Json): Json => {
    const models = CATALOG.snapshot.models.filter((m: Json) => !(k.drop ?? []).includes(m.id)).map((m: Json) => k.set?.[m.id] ?? m);
    return { ...CATALOG.snapshot, models: [...models, ...(k.add ?? [])] };
  };

  it.each(named(DRIFT.cases))('%s', (_name, k: Json) => {
    const before = codingV1Digest();
    const r = refreshCatalog({ snapshot: applied(k), revision: `contract-${k.name}` });
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    for (const cand of r.value.candidates) {
      const want = k.expect[cand.apiId];
      if (want) expect(cand).toMatchObject(want);
      else expect(cand.status).toEqual(['unchanged']);
    }
    expect(r.value.unreviewed).toEqual(k.unreviewed);
    expect(r.value.changed).toBe(Object.keys(k.expect).length > 0);
    // The bundled revision is untouched, so a later claim still binds the reviewed class (spec "Mutable catalog after binding").
    expect(codingV1Digest()).toBe(before);
  });

  it.each(named(DRIFT.refused))('refuses the whole refresh for %s', (_name, k: Json) => {
    const r = refreshCatalog({ snapshot: applied(k), revision: `contract-${k.name}` });
    expect(r.ok).toBe(false);
    expect(r.ok ? [] : r.issues.map((i) => i.message)).toEqual([expect.stringContaining(k.message)]);
  });

  it('a binding made before drift keeps the reviewed cell: the resolver never reads a refresh', () => {
    const c = cellFixture('deepseek-v4.1-flash-1017');
    const r = resolveWith({ model: sourceOf(c), effort: 'high' }, isolated(c), workerOf([gwEntry(c)]));
    expect(r.outcome === 'translated' && r.effective).toMatchObject({ model: c.selector, effort: 'high', endpointPolicyDigest: pd(GW) });
    expect(r.outcome === 'translated' && r.matrixDigest).toBe(codingV1Digest());
  });

  it('absent control metadata cannot be declared by a worker: an inventory entry must state its control', () => {
    const c = cellFixture('glm-5.3');
    const { effortControl: _drop, ...noControl } = gwEntry(c);
    const r = parseExecutionProfile({ protocol: 1, runner: 'opencode', inventory: [noControl] });
    expect(r.ok ? [] : r.issues.map((i) => i.path)).toContain('inventory.0.effortControl');
  });

  it.each([
    ['toggle', 'a reasoning toggle'],
    ['budget', 'a reasoning budget'],
  ])('a %s control is not a level: no effort binds without an adapter mapping', (kind) => {
    const c = cellFixture('glm-5.3');
    const r = resolveWith({ model: sourceOf(c), effort: 'low' }, isolated(c, { targets: [{ ...literalCell(c, GW_ID), effortControl: { kind } }] }), workerOf([gwEntry(c, { effortControl: { kind } })]));
    expect(r).toMatchObject({ outcome: 'unavailable', reason: 'unsupported-effort', detail: expect.stringContaining(`reasoning ${kind}, not named levels`) });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe.each(named(GATEWAY.cells))('gateway contract of %s, evaluated on its own route', (_id, g: Json) => {
  const c = cellFixture(g.id);
  const w = workerOf([gwEntry(c)]);
  const task = (effort: Effort): TaskSelectors => ({ model: sourceOf(c), effort });

  it('the fixture covers every requested level, and preserved levels are exactly the cell’s declared ladder', () => {
    expect(Object.keys(g.efforts).sort()).toEqual([...EFFORTS].sort());
    const preserved = EFFORTS.filter((e) => g.efforts[e] === 'preserve');
    expect(preserved).toEqual(c.levels ?? []);
    // OpenCode never accepts ultra, whatever the gateway reports.
    expect(g.efforts.ultra).not.toBe('preserve');
    if (g.omission) expect(c.effortClass).toBe('E');
  });

  it.each([false, true])('with allowLossyEffort %s and no rule, each level is preserved or held; the flag invents nothing', (lossy) => {
    for (const e of EFFORTS) {
      const r = resolveWith(task(e), isolated(c, { allowLossyEffort: lossy }), w);
      expect([e, verdict(r)]).toEqual([e, g.efforts[e]]);
      if (r.outcome === 'translated') {
        expect(r.effective).toMatchObject({ runner: 'opencode', author: c.author, model: c.selector, servingProvider: 'openrouter', endpointPolicy: GW_ID, endpointPolicyDigest: pd(GW), effort: e, effortControl: 'controlled' });
        expect(r.source).toMatchObject({ runner: 'claude-code', model: sourceOf(c), effort: e });
        expect(r.warning.effortLoss).toBeNull();
        expect(r.ruleId).toBe(c.id);
      }
    }
  });

  it('every remap candidate needs its own exact rule and allowLossyEffort, and states its direction', () => {
    for (const m of g.remaps) {
      const rule = { id: `${c.id}-${m.from}-to-${m.to}`, source: { runner: 'claude-code', model: sourceOf(c), effort: m.from }, target: ruleTarget(c, { effort: m.to }) };
      expect(verdict(resolveWith(task(m.from), isolated(c, { rules: [rule] }), w))).toBe('lossy-effort-disallowed');
      const r = resolveWith(task(m.from), isolated(c, { rules: [rule], allowLossyEffort: true }), w);
      expect(r.outcome).toBe('translated');
      if (r.outcome !== 'translated') continue;
      expect(r.effective).toMatchObject({ model: c.selector, effort: m.to, effortAction: 'remap' });
      expect(r.warning.effortLoss).toEqual({ requested: m.from, effective: m.to, direction: m.direction });
      expect(r.warning.message).toContain(`effort ${m.from} remapped ${m.direction} to ${m.to}`);
      if (m.direction === 'up') expect(r.warning.message).toContain('may change cost or latency');
      expect(r.source.effort).toBe(m.from);
    }
  });

  it('a rule cannot map to a level the cell does not declare', () => {
    const missing = EFFORTS.filter((e) => e !== 'ultra' && g.efforts[e] !== 'preserve');
    for (const to of missing) {
      const rule = { id: `bad-${to}`, source: { model: sourceOf(c), effort: 'low' }, target: ruleTarget(c, { effort: to }) };
      expect(refusedPolicy(isolated(c, { rules: [rule], allowLossyEffort: true })).join('\n')).toMatch(g.omission ? /not named effort levels/ : new RegExp(`declares no ${to} level`));
    }
  });

  if (g.omission) {
    it('no-effort model: binds only through an exact omit rule, allowLossyEffort, and a worker that negotiated omission', () => {
      const omit = { id: `${c.id}-omit`, source: { runner: 'claude-code', model: sourceOf(c), effort: 'high' }, target: ruleTarget(c, { effortAction: 'omit' }) };
      const featured = workerOf([gwEntry(c)], { effortOmission: true });
      expect(verdict(resolveWith(task('high'), isolated(c, { allowLossyEffort: true }), featured))).toBe('unsupported-effort');
      expect(verdict(resolveWith(task('high'), isolated(c, { rules: [omit] }), featured))).toBe('lossy-effort-disallowed');
      expect(verdict(resolveWith(task('high'), isolated(c, { rules: [omit], allowLossyEffort: true }), w))).toBe('omission-unsupported');
      const r = resolveWith(task('high'), isolated(c, { rules: [omit], allowLossyEffort: true }), featured);
      expect(r.outcome).toBe('translated');
      if (r.outcome !== 'translated') return;
      expect(r.effective).toMatchObject({ model: c.selector, effort: null, effortControl: 'unadjustable', effortAction: 'omit' });
      expect(r.source.effort).toBe('high');
      expect(r.warning.effortLoss).toEqual({ requested: 'high', effective: null, direction: 'omitted' });
      expect(r.warning.message).toContain('requested high; target has no adjustable effort');
      // The rule is model-specific: another requested level is still held.
      expect(verdict(resolveWith(task('low'), isolated(c, { rules: [omit], allowLossyEffort: true }), featured))).toBe('unsupported-effort');
    });

    it('a policy that requires reasoning makes the no-effort route ineligible even with an omit rule', () => {
      const strict = { ...GW, requiredControls: ['tools', 'reasoning'] };
      const omit = { id: `${c.id}-omit`, source: { model: sourceOf(c), effort: 'high' }, target: ruleTarget(c, { effortAction: 'omit' }) };
      const r = resolveWith(task('high'), isolated(c, { endpointPolicies: [strict], rules: [omit], allowLossyEffort: true }), workerOf([gwEntry(c, { endpointPolicyDigest: pd(strict) })], { effortOmission: true }));
      expect(r).toMatchObject({ outcome: 'unavailable', reason: 'route-policy', detail: expect.stringContaining('no reasoning control') });
    });
  } else {
    it('a controlled cell cannot be bound by omission', () => {
      const omit = { id: `${c.id}-omit`, source: { model: sourceOf(c), effort: 'high' }, target: ruleTarget(c, { effortAction: 'omit' }) };
      expect(refusedPolicy(isolated(c, { rules: [omit], allowLossyEffort: true })).join('\n')).toContain('omits effort on a target with levels control');
    });
  }

  it('the bound profile drives the adapter to send exactly the wire contract, with no reasoning field for an omission', () => {
    const effort: Effort | null = g.wire.effort;
    const omitRule = { id: `${c.id}-omit`, source: { model: sourceOf(c), effort: 'high' }, target: ruleTarget(c, { effortAction: 'omit' }) };
    const r =
      effort === null
        ? resolveWith(task('high'), isolated(c, { rules: [omitRule], allowLossyEffort: true }), workerOf([gwEntry(c)], { effortOmission: true }))
        : resolveWith(task(effort), isolated(c), w);
    if (r.outcome !== 'translated') throw new Error(JSON.stringify(r));
    const route = openCodeRouteForClaim(
      { model: r.effective.model, effort: r.effective.effort, effortAction: r.effective.effortAction, endpointPolicy: r.effective.endpointPolicy, endpointPolicyDigest: r.effective.endpointPolicyDigest },
      { endpointPolicies: [ep(GW)], capabilities: { tools: true }, requirements: { tools: true } },
    );
    if (!route.ok) throw new Error(route.detail);
    const { model: wireModel, ...wireOptions } = g.wire.body;
    expect(route.route.providerModelId).toBe(c.apiId);
    expect(wireModel).toBe(c.apiId);
    expect(route.route.requestOptions).toEqual(wireOptions);
    expect(route.route.variant).toBe(effort ?? undefined);
    expect(wireOptions.provider).toEqual(GATEWAY.provider);
    expect(route.route.directive).toMatchObject({ route: 'gateway', model: c.selector, constraints: GW.constraints, policyDigest: pd(GW) });
    expect(capturedRequestProblems([g.wire.body], route.route)).toEqual([]);
    // The model block declares only the bound variant: no unsupported level is ever sent.
    const block = (route.route.providerBlock.models as Json)[c.apiId];
    expect(block.variants === undefined ? [] : Object.keys(block.variants)).toEqual(effort === null ? [] : [effort]);
    expect(block.reasoning).toBe(effort !== null);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('each route is evaluated separately before any candidate is treated as a replacement', () => {
  const minimax = cellFixture('minimax-m3.1-flash');
  const flash = cellFixture('deepseek-v4.1-flash-1017');
  const SONNET_HIGH = { model: 'claude-sonnet-5-5', effort: 'high' } as const;

  it('two candidates of one role on one route, neither selected, are ambiguous (not cheapest, first, or newest)', () => {
    const p = { endpointPolicies: [GW], allowedTargets: [...BASE_ALLOWED, gwAllowed('minimax'), gwAllowed('deepseek')] };
    const r = resolveWith(SONNET_HIGH, p, workerOf([gwEntry(minimax), gwEntry(flash)]));
    expect(r).toMatchObject({ outcome: 'unavailable', reason: 'ambiguous-cell' });
    expect(r.outcome === 'unavailable' && r.alternatives.map((a) => a.model).sort()).toEqual([flash.selector, minimax.selector].sort());
    // Selecting MiniMax for the route binds it (spec "Selected general coding target").
    const sel = resolveWith(SONNET_HIGH, { ...p, targets: [literalCell(minimax, GW_ID)] }, workerOf([gwEntry(minimax), gwEntry(flash)]));
    expect(sel.outcome === 'translated' && sel.effective).toMatchObject({ model: minimax.selector, effort: 'high' });
    expect(sel.outcome === 'translated' && sel.warning.requested).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high' });
  });

  it('a cell selected on one endpoint policy does not carry to another policy of the same gateway', () => {
    const strict = { id: 'strict-openrouter', route: 'gateway', servingProvider: 'openrouter', endpoints: ['deepinfra'], requiredControls: ['tools'] };
    const p = { endpointPolicies: [GW, strict], allowedTargets: [...BASE_ALLOWED, gwAllowed('deepseek'), gwAllowed('deepseek', 'strict-openrouter')], targets: [literalCell(flash, GW_ID)] };
    const onStrict = gwEntry(flash, { endpointPolicy: 'strict-openrouter', endpointPolicyDigest: pd(strict) });
    expect(resolveWith(SONNET_HIGH, p, workerOf([onStrict]))).toMatchObject({ outcome: 'unavailable', reason: 'missing-cell' });
    // Selected on both routes, they bind different profiles and are not pooled: the worker must narrow or a rule must choose.
    const both = { ...p, targets: [literalCell(flash, GW_ID), { ...literalCell(flash, 'strict-openrouter'), id: 'flash-strict' }] };
    expect(resolveWith(SONNET_HIGH, both, workerOf([gwEntry(flash), onStrict]))).toMatchObject({ outcome: 'unavailable', reason: 'ambiguous-cell' });
    const one = resolveWith(SONNET_HIGH, both, workerOf([onStrict]));
    expect(one.outcome === 'translated' && one.effective).toMatchObject({ endpointPolicy: 'strict-openrouter', endpointPolicyDigest: pd(strict) });
  });

  it('a changed endpoint policy is a different route until the worker re-pins it', () => {
    const widened = { ...GW, endpoints: ['deepinfra', 'together', 'fireworks'] };
    const r = resolveWith(SONNET_HIGH, isolated(flash, { endpointPolicies: [widened] }), workerOf([gwEntry(flash)]));
    expect(r).toMatchObject({ outcome: 'unavailable', reason: 'route-policy', detail: expect.stringContaining("but the run's is") });
  });

  it('same-author family changes need an exact rule: Codex Sol does not silently become GPT-OSS', () => {
    const oss = cellFixture('gpt-oss-120b');
    const sol = { runner: 'codex', model: 'gpt-6.2-sol', effort: 'high' };
    expect(resolveWith(sol, isolated(oss), workerOf([gwEntry(oss)]), 'pull', 'codex')).toMatchObject({ outcome: 'unavailable', reason: 'missing-target-metadata', detail: expect.stringContaining('changes openai model family') });
    const rule = { id: 'sol-to-oss', source: { runner: 'codex', model: 'gpt-6.2-sol' }, target: ruleTarget(oss) };
    const r = resolveWith(sol, isolated(oss, { rules: [rule] }), workerOf([gwEntry(oss)]), 'pull', 'codex');
    expect(r.outcome === 'translated' && r.effective).toMatchObject({ model: oss.selector, effort: 'high' });
  });

  it('the nine controlled cells give nine distinct bindings at their lowest level, each with its own model, author, and policy digest', () => {
    const bound = new Set<string>();
    for (const g of GATEWAY.cells) {
      const c = cellFixture(g.id);
      const e = (c.levels ?? [])[0];
      if (e === undefined) continue;
      const r = resolveWith({ model: sourceOf(c), effort: e }, isolated(c), workerOf([gwEntry(c)]));
      if (r.outcome !== 'translated') throw new Error(`${c.id}: ${JSON.stringify(r)}`);
      expect(r.effective.author).toBe(c.author);
      bound.add(`${r.effective.model}|${r.effective.endpointPolicyDigest}`);
    }
    expect(bound.size).toBe(CATALOG.cells.filter((c: Json) => c.levels !== null).length);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('ignored parameters: the route refuses anything a backend could ignore', () => {
  const routeFor = (id: string): OpenCodeRoute => {
    const g = GATEWAY.cells.find((x: Json) => x.id === id);
    const c = cellFixture(id);
    const r = openCodeRoute({
      model: c.selector,
      effort: g.wire.effort,
      effortAction: g.wire.effort === null ? 'omit' : 'preserve',
      endpointPolicy: ep(GW),
      endpointPolicyDigest: pd(GW),
      capabilities: { tools: true },
    });
    if (!r.ok) throw new Error(r.detail);
    return r.route;
  };

  it.each(named(IGNORED.cases))('%s', (_name, k: Json) => {
    const problems = capturedRequestProblems([k.body], routeFor(k.cell));
    if (k.problem === null) expect(problems).toEqual([]);
    else expect(problems.join('\n')).toContain(k.problem);
  });

  it('a gateway policy without require_parameters is refused by configuration and by the adapter', () => {
    const lax = { ...GW, requireParameters: false };
    expect(refusedPolicy({ endpointPolicies: [lax] }).join('\n')).toContain('must require parameter support');
    const c = cellFixture('deepseek-v4.1-flash-1017');
    expect(openCodeRoute({ model: c.selector, effort: 'low', effortAction: 'preserve', endpointPolicy: ep(lax), endpointPolicyDigest: pd(lax), capabilities: { tools: true } })).toEqual({
      ok: false,
      detail: expect.stringContaining('does not require parameter support'),
    });
  });

  it('an adapter that cannot send require_parameters (or provider.only) cannot take the route', () => {
    const c = cellFixture('deepseek-v4.1-flash-1017');
    for (const drop of ['require-parameters', 'provider-only', 'fallback-control', 'model-pin']) {
      const entry = gwEntry(c, { routeEnforcement: GATEWAY.routeEnforcement.filter((x: string) => x !== drop) });
      const r = resolveWith({ model: sourceOf(c), effort: 'high' }, isolated(c), workerOf([entry]));
      expect(r).toMatchObject({ outcome: 'unavailable', reason: 'route-policy', detail: expect.stringContaining(`cannot enforce ${drop}`) });
    }
  });

  it('a cell lacking a required tool, context, or modality is ineligible regardless of role or effort', () => {
    const c = cellFixture('gpt-oss-20b');
    expect(resolveWith({ model: sourceOf(c), effort: 'low' }, isolated(c), workerOf([gwEntry(c, { tools: false })]))).toMatchObject({ reason: 'route-policy', detail: expect.stringContaining('lacks tool support') });
    const base = { model: c.selector, effort: 'low' as const, effortAction: 'preserve' as const, endpointPolicy: ep(GW), endpointPolicyDigest: pd(GW) };
    expect(openCodeRoute({ ...base, capabilities: { tools: false } })).toMatchObject({ ok: false, detail: expect.stringContaining('lacks tool support') });
    expect(openCodeRoute({ ...base, capabilities: { tools: true, context: 32000 }, requirements: { minContext: 128000 } })).toMatchObject({ ok: false, detail: expect.stringContaining('a context of 128000 tokens') });
    expect(openCodeRoute({ ...base, capabilities: { tools: true }, requirements: { inputModalities: ['image'] } })).toMatchObject({ ok: false, detail: expect.stringContaining('image input') });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('route exhaustion is a normal failure: the allowlist never widens and the model never changes', () => {
  const model: string = EXHAUSTION.model;
  const at = (endpoint: string) => ({ route: 'gateway' as const, model, endpoint });

  it.each(named(EXHAUSTION.scenarios))('%s', (_name, s: Json) => {
    const policy = ep(s.policy);
    const bound = { policy, model };
    const tried: string[] = [];
    s.attempts.forEach((endpoint: string, i: number) => {
      expect(remainingEndpoints(policy, tried)).toEqual(s.open[i]);
      expect(s.open[i]).toContain(endpoint);
      if (i > 0) expect(permitsFallback(bound, at(tried[i - 1] as string), at(endpoint))).toEqual({ ok: true });
      expect(checkServedBackend(bound, at(endpoint))).toEqual({ ok: true });
      tried.push(endpoint);
    });
    expect(remainingEndpoints(policy, tried)).toEqual(s.open[s.attempts.length]);
    expect(remainingEndpoints(policy, tried)).toEqual([]);
    // Exhausted: nothing is open, and every way out of the allowlist or the bound model is refused. permitsFallback
    // judges one hop and is stateless; which allowlisted endpoints are still open is remainingEndpoints' answer.
    const last = at(tried[tried.length - 1] as string);
    for (const f of EXHAUSTION.forbiddenAfterExhaustion) expect(permitsFallback(bound, last, f.to)).toMatchObject({ ok: false });
    expect(permitsFallback(bound, last, last).ok).toBe(false);
  });

  it.each(named(EXHAUSTION.forbiddenAfterExhaustion))('a %s backend is outside the bound route', (_name, f: Json) => {
    const bound = { policy: ep(EXHAUSTION.scenarios[1].policy), model };
    expect(checkServedBackend(bound, f.to)).toEqual({ ok: false, detail: expect.stringContaining(f.detail) });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('self-hosted deployments: checkpoint/quantization changes and forbidden cloud fallback', () => {
  const R = LOCAL.reviewed;
  const LO = LOCAL.policies.localOnly;
  const localAllowed = (endpointPolicy: string) => ({ runner: 'opencode', provider: R.author, servingProvider: 'vllm', endpointPolicy });
  const localCell = (deployment: Json = R.deployment, endpointPolicy: string = LO.id): Json => ({ id: `${R.cell}-${endpointPolicy}`, role: R.role, runner: 'opencode', author: R.author, servingProvider: 'vllm', endpointPolicy, model: R.model, deployment, effortControl: R.effortControl });
  const localEntry = (deployment: Json = R.deployment, policy: Json = LO): Json => ({
    runner: 'opencode',
    author: R.author,
    servingProvider: 'vllm',
    endpointPolicy: policy.id,
    endpointPolicyDigest: pd(policy),
    model: R.model,
    deployment,
    effortControl: R.effortControl,
    tools: true,
    routeEnforcement: LOCAL.routeEnforcement.local,
  });
  const local = (extra: Json = {}): Json => ({ endpointPolicies: [LO], allowedTargets: [...BASE_ALLOWED, localAllowed(LO.id)], targets: [localCell()], ...extra });
  const haiku = (effort: Effort): TaskSelectors => ({ model: R.source, effort });
  const routeInput = (deployment: Json, policy: Json = LO, effort: Effort = 'low') => ({
    model: R.model,
    effort,
    effortAction: 'preserve' as const,
    endpointPolicy: ep(policy),
    endpointPolicyDigest: pd(policy),
    deployment,
    capabilities: R.capabilities,
    variantOptions: R.variantOptions,
    npm: R.npm,
  });

  it('the reviewed deployment binds its own declared levels and identity; gateway levels do not transfer', () => {
    for (const e of EFFORTS) expect([e, verdict(resolveWith(haiku(e), local(), workerOf([localEntry()])))]).toEqual([e, R.efforts[e]]);
    const r = resolveWith(haiku('medium'), local(), workerOf([localEntry()]));
    expect(r.outcome === 'translated' && r.effective).toMatchObject({ model: R.model, servingProvider: 'vllm', endpointPolicy: LO.id, endpointPolicyDigest: pd(LO), deployment: R.deployment, effort: 'medium' });
    // The same weights through OpenRouter are class A (low/high/max): a separate route with a separate verdict.
    const glm = cellFixture(R.cell);
    expect(glm.levels).toEqual(['low', 'high', 'max']);
    expect(verdict(resolveWith(haiku('high'), isolated(glm), workerOf([gwEntry(glm)])))).toBe('preserve');
    expect(verdict(resolveWith(haiku('high'), local(), workerOf([localEntry()])))).toBe('unsupported-effort');
    expect(verdict(resolveWith(haiku('medium'), isolated(glm), workerOf([gwEntry(glm)])))).toBe('unsupported-effort');
  });

  it('a local route sends its own declared request options to the pinned server, with no gateway routing', () => {
    const r = openCodeRoute(routeInput(R.deployment, LO, 'medium'));
    if (!r.ok) throw new Error(r.detail);
    expect(r.route.directive).toMatchObject({ route: 'local', baseUrl: LO.baseUrl, localOnly: true, deployment: R.deployment, allowFallbacks: false });
    expect(r.route.providerBlock).toMatchObject({ npm: R.npm, options: { baseURL: LO.baseUrl } });
    expect(r.route.requestOptions).toEqual({ reasoningEffort: 'medium' });
    expect(capturedRequestProblems([{ model: 'glm-5.3-flash', reasoning_effort: 'medium' }], r.route)).toEqual([]);
    expect(capturedRequestProblems([{ model: 'glm-5.3-flash', reasoning_effort: 'medium', provider: GATEWAY.provider }], r.route).join()).toContain('gateway routing on a local route');
    // Without declared options a local level is not inherited from the gateway.
    const { variantOptions: _v, ...bare } = routeInput(R.deployment, LO, 'medium');
    expect(openCodeRoute(bare)).toMatchObject({ ok: false, detail: expect.stringContaining('gateway controls do not transfer') });
  });

  it.each(named(LOCAL.variants))('%s: a distinct inventory and adapter digest, refused until a reviewed cell names it', (_name, v: Json) => {
    const reviewedWorker = workerOf([localEntry()]);
    const changedWorker = workerOf([localEntry(v.deployment)]);
    expect(changedWorker.digest).not.toBe(reviewedWorker.digest);
    const a = openCodeRoute(routeInput(R.deployment));
    const b = openCodeRoute(routeInput(v.deployment));
    if (!a.ok || !b.ok) throw new Error('route');
    expect(b.route.adapterDigest).not.toBe(a.route.adapterDigest);
    // A binding pinned to the reviewed adapter digest cannot execute on the changed deployment.
    expect(openCodeRoute({ ...routeInput(v.deployment), adapterDigest: a.route.adapterDigest })).toMatchObject({ ok: false, detail: expect.stringContaining('adapter/options digest') });
    expect(resolveWith(haiku('low'), local(), changedWorker)).toMatchObject({ outcome: 'unavailable', reason: 'route-policy', detail: expect.stringContaining('not the reviewed') });
    // Reviewing it as its own cell makes it a separate, bindable target.
    const own = resolveWith(haiku('low'), local({ targets: [localCell(v.deployment)] }), changedWorker);
    expect(own.outcome === 'translated' && own.effective.deployment).toEqual(v.deployment);
  });

  it('a local entry with no deployment identity is refused', () => {
    const { deployment: _d, ...none } = localEntry();
    expect(resolveWith(haiku('low'), local(), workerOf([none]))).toMatchObject({ reason: 'route-policy', detail: expect.stringContaining('names no deployment identity') });
    expect(openCodeRoute({ ...routeInput(R.deployment), deployment: undefined })).toMatchObject({ ok: false, detail: expect.stringContaining('deployment identity') });
  });

  it('the same deployment on another server is another route with its own policy digest', () => {
    const LAN = LOCAL.policies.lan;
    const p = local({ endpointPolicies: [LO, LAN], allowedTargets: [...BASE_ALLOWED, localAllowed(LO.id), localAllowed(LAN.id)] });
    expect(pd(LAN)).not.toBe(pd(LO));
    expect(resolveWith(haiku('low'), p, workerOf([localEntry(R.deployment, LAN)]))).toMatchObject({ outcome: 'unavailable', reason: 'missing-cell' });
  });

  it.each(named(LOCAL.served))('served backend %s', (_name, s: Json) => {
    const bound = { policy: ep(LO), model: R.model };
    if (s.ok) expect(checkServedBackend(bound, s.backend)).toEqual({ ok: true });
    else {
      expect(checkServedBackend(bound, s.backend)).toEqual({ ok: false, detail: expect.stringContaining(s.detail) });
      expect(permitsFallback(bound, LOCAL.served[0].backend, s.backend)).toMatchObject({ ok: false, detail: expect.stringContaining('has no fallback') });
    }
  });

  it('a failing local-only target is not replaced by the same weights on OpenRouter at claim time', () => {
    const glm = cellFixture(R.cell);
    const toLocal = { id: 'haiku-low-local', source: { model: R.source, effort: 'low' }, target: { runner: 'opencode', author: R.author, servingProvider: 'vllm', endpointPolicy: LO.id, model: R.model, deployment: R.deployment } };
    const p = {
      endpointPolicies: [LO, GW],
      allowedTargets: [...BASE_ALLOWED, localAllowed(LO.id), gwAllowed(glm.author)],
      targets: [literalCell(glm, GW_ID)],
      rules: [toLocal],
    };
    const healthy = resolveWith(haiku('low'), p, workerOf([localEntry(), gwEntry(glm)]));
    expect(healthy.outcome === 'translated' && healthy.effective).toMatchObject({ model: R.model, endpointPolicy: LO.id });
    for (const v of LOCAL.variants) {
      const r = resolveWith(haiku('low'), p, workerOf([localEntry(v.deployment), gwEntry(glm)]));
      expect(r).toMatchObject({ outcome: 'unavailable', reason: 'route-policy', detail: expect.stringContaining('no cloud route is substituted') });
    }
  });

  it('a local-only policy cannot pin a public host, and a local route takes no gateway base URL', () => {
    expect(refusedPolicy({ endpointPolicies: [{ ...LO, baseUrl: 'https://openrouter.ai/api/v1' }] }).join('\n')).toContain('not a loopback or private address');
    expect(openCodeRoute({ ...routeInput(R.deployment), gatewayBaseUrl: 'https://openrouter.ai/api/v1' })).toEqual({ ok: false, detail: 'gatewayBaseUrl applies only to a gateway route' });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('equivalence stays off by default; spawn, mixed and legacy contracts are exact', () => {
  it('the default policy is off and translates nothing for any cell', () => {
    expect(DEFAULT_PROFILE_EQUIVALENCE.mode).toBe('off');
    for (const g of GATEWAY.cells) {
      const c = cellFixture(g.id);
      const task = { model: sourceOf(c), effort: 'high' };
      const off = { __parsed: { policy: DEFAULT_PROFILE_EQUIVALENCE, digest: policyDigestOf(DEFAULT_PROFILE_EQUIVALENCE) } };
      const w = workerOf([gwEntry(c)]);
      expect(resolveWith(task, off, w)).toMatchObject({ outcome: 'unavailable', reason: 'mode-not-pull' });
      expect(resolveWith(task, off, undefined)).toEqual({ outcome: 'exact', basis: 'equivalence-off', selection: exactSelection(task, 'claude-code', DEFAULTS).selection });
    }
  });

  it.each(['spawn', 'mixed'] as const)('%s mode keeps the requested profile even with the policy on', (mode) => {
    for (const g of GATEWAY.cells) {
      const c = cellFixture(g.id);
      const task = { model: sourceOf(c), effort: 'high' };
      expect(resolveWith(task, isolated(c), workerOf([gwEntry(c)]), mode)).toMatchObject({ outcome: 'unavailable', reason: 'mode-not-pull' });
      expect(resolveWith(task, isolated(c), undefined, mode)).toEqual({ outcome: 'exact', basis: mode, selection: exactSelection(task, 'claude-code', DEFAULTS).selection });
    }
  });

  it('a legacy worker (no execution profile) in pull mode gets the exact source, and an exact task is never translated', () => {
    const c = cellFixture('minimax-m3.1-flash');
    expect(resolveWith({ model: sourceOf(c), effort: 'high' }, isolated(c), undefined)).toMatchObject({ outcome: 'exact', basis: 'legacy-worker', selection: { runner: 'claude-code', model: sourceOf(c), effort: 'high' } });
    expect(resolveWith({ model: sourceOf(c), effort: 'high', profilePolicy: 'exact' }, isolated(c), workerOf([gwEntry(c)]))).toMatchObject({ outcome: 'unavailable', reason: 'exact-policy' });
  });
});

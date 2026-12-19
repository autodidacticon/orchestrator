import { describe, expect, it } from 'vitest';
import { CODING_V1_ULTRA_TO_MAX_RULE, buildAliasRegistry, codingV1Digest, openWeightTargetCell } from '../../src/runner/coding-v1.js';
import { endpointPolicyDigestOf } from '../../src/runner/endpoint-policy.js';
import { endpointPolicySchema, parseExecutionProfile, parseProfileEquivalencePolicy, type ExecutionProfile, type ResolutionResult } from '../../src/runner/equivalence.js';
import { captureSource, exactSelection, intersectControl, resolveProfile, type ProfileResolutionInput, type RunMode, type SourceDefault, type TaskSelectors } from '../../src/runner/resolve-profile.js';
import { DEFAULT_MODEL_BY_KIND, type RunnerKind } from '../../src/runner/selection.js';
import { parseGraph } from '../../src/graph/load.js';
import { ImportError, mapIssues } from '../../src/import/mapping.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const OR = 'team-openrouter';
const OR_POLICY = { id: OR, route: 'gateway', servingProvider: 'openrouter', endpoints: ['deepseek', 'minimax', 'moonshotai', 'qwen', 'openai'] };
/** The digest a worker pins for an endpoint policy (task 2.5 checks it against the run's). */
const pd = (p: Json): string => endpointPolicyDigestOf(endpointPolicySchema.parse(p));
/** What a capable adapter declares for each route kind (task 2.5). */
const GATEWAY_ENFORCED = ['model-pin', 'provider-only', 'require-parameters', 'fallback-control'];
const DIRECT_ENFORCED = ['model-pin'];
const orAllowed = (provider: string) => ({ runner: 'opencode', provider, servingProvider: 'openrouter', endpointPolicy: OR });
const BASE_ALLOWED = [
  { runner: 'claude-code', provider: 'anthropic' },
  { runner: 'codex', provider: 'openai' },
];

function policy(extra: Json = {}): { policy: ProfileEquivalencePolicyT; digest: string } {
  const r = parseProfileEquivalencePolicy({ mode: 'pull-equivalent', allowedTargets: BASE_ALLOWED, ...extra });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
}
type ProfileEquivalencePolicyT = Extract<ReturnType<typeof parseProfileEquivalencePolicy>, { ok: true }>['value']['policy'];

function worker(runner: RunnerKind, inventory: Json[], features: Json = {}): ExecutionProfile {
  const r = parseExecutionProfile({ protocol: 1, runner, inventory, features });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
}

const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_ALL = [...ALL, 'ultra'];
const claudeEntry = (model: string, levels = ALL) => ({ runner: 'claude-code', author: 'anthropic', model, effortControl: { kind: 'levels', levels } });
const codexEntry = (model: string, levels = CODEX_ALL) => ({ runner: 'codex', author: 'openai', model, effortControl: { kind: 'levels', levels } });
const orEntry = (author: string, id: string, control: Json) => ({
  runner: 'opencode',
  author,
  servingProvider: 'openrouter',
  endpointPolicy: OR,
  endpointPolicyDigest: pd(OR_POLICY),
  routeEnforcement: GATEWAY_ENFORCED,
  model: `openrouter/${author}/${id}`,
  effortControl: control,
});

const CLAUDE_WORKER = worker('claude-code', [claudeEntry('claude-opus-5-5'), claudeEntry('claude-sonnet-5-5'), claudeEntry('claude-haiku-5-5')]);
const CODEX_WORKER = worker('codex', [codexEntry('gpt-6.2-astra'), codexEntry('gpt-6.2-sol'), codexEntry('gpt-6-luna', ALL), codexEntry('gpt-6-astra')]);

function defaults(unconfirmed: Partial<Record<RunnerKind, ('model' | 'effort')[]>> = {}): Record<RunnerKind, SourceDefault> {
  const d = (k: RunnerKind): SourceDefault => ({
    model: DEFAULT_MODEL_BY_KIND[k],
    effort: 'medium',
    modelConfirmed: !unconfirmed[k]?.includes('model'),
    effortConfirmed: !unconfirmed[k]?.includes('effort'),
  });
  return { 'claude-code': d('claude-code'), codex: d('codex'), opencode: d('opencode'), agy: d('agy') };
}

function input(task: TaskSelectors, opts: { mode?: RunMode; policy?: Json; worker?: ExecutionProfile; runKind?: RunnerKind; defaults?: Record<RunnerKind, SourceDefault>; bindingKey?: string } = {}): ProfileResolutionInput {
  const p = opts.policy === undefined ? policy() : 'policy' in opts.policy && 'digest' in opts.policy ? opts.policy : policy(opts.policy);
  return {
    mode: opts.mode ?? 'pull',
    policy: p.policy,
    policyDigest: p.digest,
    matrixDigest: codingV1Digest(),
    task,
    runKind: opts.runKind ?? 'claude-code',
    defaults: opts.defaults ?? defaults(),
    ...(opts.worker ? { worker: opts.worker } : {}),
    ...(opts.bindingKey ? { bindingKey: opts.bindingKey } : {}),
  };
}

function translated(r: ResolutionResult): Extract<ResolutionResult, { outcome: 'translated' }> {
  if (r.outcome !== 'translated') throw new Error(`expected translated, got ${JSON.stringify(r)}`);
  return r;
}
function unavailable(r: ResolutionResult): Extract<ResolutionResult, { outcome: 'unavailable' }> {
  if (r.outcome !== 'unavailable') throw new Error(`expected unavailable, got ${JSON.stringify(r)}`);
  return r;
}

const deepFreeze = <T>(v: T): T => {
  if (v && typeof v === 'object') {
    for (const x of Object.values(v as object)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
};

describe('exactSelection: the existing selection rule, unchanged', () => {
  const d = defaults();
  it.each<[string, TaskSelectors, RunnerKind, Json]>([
    ['no selector on claude-code', {}, 'claude-code', { selection: { runner: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' }, modelFromTask: false, effortFromTask: false }],
    ['ultra falls back under claude-code', { effort: 'ultra' }, 'claude-code', { selection: { runner: 'claude-code', model: 'claude-opus-5-5', effort: 'max', effortRequested: 'ultra' }, modelFromTask: false, effortFromTask: true }],
    ['ultra kept under codex', { effort: 'ultra' }, 'codex', { selection: { runner: 'codex', model: 'gpt-6-astra', effort: 'ultra' }, modelFromTask: false, effortFromTask: true }],
    ['ultra falls back under opencode', { effort: 'ultra' }, 'opencode', { selection: { runner: 'opencode', model: 'anthropic/claude-opus-5-5', effort: 'max', effortRequested: 'ultra' }, modelFromTask: false, effortFromTask: true }],
    ['task runner over the run kind', { runner: 'codex' }, 'claude-code', { selection: { runner: 'codex', model: 'gpt-6-astra', effort: 'medium' }, modelFromTask: false, effortFromTask: false }],
    ['provider/model under claude-code is not bound', { model: 'opencode/big-pickle', effort: 'high' }, 'claude-code', { selection: { runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' }, modelFromTask: false, effortFromTask: true }],
    ['provider/model under opencode is bound', { runner: 'opencode', model: 'opencode/big-pickle' }, 'claude-code', { selection: { runner: 'opencode', model: 'opencode/big-pickle', effort: 'medium' }, modelFromTask: true, effortFromTask: false }],
    ['Codex model with no runner runs under the run kind', { model: 'gpt-6.2-astra', effort: 'ultra' }, 'claude-code', { selection: { runner: 'claude-code', model: 'gpt-6.2-astra', effort: 'max', effortRequested: 'ultra' }, modelFromTask: true, effortFromTask: true }],
    ['invalid values count as absent', { runner: 'bogus', model: 'a b', effort: 'huge' }, 'codex', { selection: { runner: 'codex', model: 'gpt-6-astra', effort: 'medium' }, modelFromTask: false, effortFromTask: false }],
  ])('%s', (_name, task, kind, expected) => {
    expect(exactSelection(task, kind, d)).toEqual(expected);
  });
});

describe('gates: off, spawn, mixed, and exact tasks keep the existing selection', () => {
  const task = { runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' };
  const exact = { runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' };

  it('policy off: exact for no worker and a matching worker, refused for an alternate worker', () => {
    const off = { policy: parseOk({}) };
    expect(resolveProfile(input(task, off))).toEqual({ outcome: 'exact', basis: 'equivalence-off', selection: exact });
    expect(resolveProfile(input(task, { ...off, worker: CLAUDE_WORKER }))).toEqual({ outcome: 'exact', basis: 'equivalence-off', selection: exact });
    const r = unavailable(resolveProfile(input(task, { ...off, worker: CODEX_WORKER })));
    expect(r.reason).toBe('mode-not-pull');
    expect(r.detail).toContain('profile equivalence is off');
  });

  it('policy off keeps the legacy Claude fallback of a Codex ultra request', () => {
    const r = resolveProfile(input({ model: 'gpt-6.2-astra', effort: 'ultra' }, { policy: parseOk({}) }));
    expect(r).toEqual({ outcome: 'exact', basis: 'equivalence-off', selection: { runner: 'claude-code', model: 'gpt-6.2-astra', effort: 'max', effortRequested: 'ultra' } });
  });

  it('spawn: a Codex operator does not change a requested Claude profile', () => {
    expect(resolveProfile(input(task, { mode: 'spawn', runKind: 'codex' }))).toEqual({ outcome: 'exact', basis: 'spawn', selection: exact });
  });

  it('mixed: preserved for a matching worker; an alternate worker learns translation requires pull mode', () => {
    expect(resolveProfile(input(task, { mode: 'mixed', worker: CLAUDE_WORKER }))).toEqual({ outcome: 'exact', basis: 'mixed', selection: exact });
    const r = unavailable(resolveProfile(input(task, { mode: 'mixed', worker: CODEX_WORKER })));
    expect(r.reason).toBe('mode-not-pull');
    expect(r.detail).toContain('requires pull mode');
    expect(r.detail).toContain('mixed');
  });

  it('profilePolicy exact: an alternate pull worker is refused and the matching worker is not', () => {
    const t = { ...task, profilePolicy: 'exact' };
    expect(unavailable(resolveProfile(input(t, { worker: CODEX_WORKER }))).reason).toBe('exact-policy');
    expect(resolveProfile(input(t, { worker: CLAUDE_WORKER }))).toEqual({ outcome: 'exact', basis: 'exact-policy', selection: exact });
  });
});

function parseOk(p: Json): { policy: ProfileEquivalencePolicyT; digest: string } {
  const r = parseProfileEquivalencePolicy(p);
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
}

describe('pull-equivalent: explicit pins translate to an alternate worker', () => {
  it('explicit Claude runner claimed by Codex binds GPT-6.2 Sol at high with a warning', () => {
    const r = translated(resolveProfile(input({ runner: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' }, { worker: CODEX_WORKER })));
    expect(r.effective).toEqual({ runner: 'codex', author: 'openai', model: 'gpt-6.2-sol', effort: 'high', effortControl: 'controlled', effortAction: 'preserve' });
    expect(r.source).toEqual({ runner: 'claude-code', author: 'anthropic', model: 'claude-sonnet-5-5', effort: 'high', role: 'general', requested: { runner: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' } });
    expect(r.ruleId).toBe('coding-v1.general.codex');
    expect(r.matrixDigest).toBe(codingV1Digest());
    expect(r.warning).toMatchObject({ requested: r.source, effective: r.effective, matrix: 'coding-v1', ruleId: 'coding-v1.general.codex', effortLoss: null });
    expect(r.warning.message).toContain('claude-code/claude-sonnet-5-5/high');
    expect(r.warning.message).toContain('codex/gpt-6.2-sol/high');
    expect(r.warning.id).toMatch(/^pw-[0-9a-f]{16}$/);
  });

  it('an economical task keeps its role: Haiku 5.5 to GPT-6 Luna', () => {
    expect(translated(resolveProfile(input({ model: 'haiku', effort: 'low' }, { worker: CODEX_WORKER }))).effective.model).toBe('gpt-6-luna');
  });

  it('a Codex pin claimed by Claude Code binds the reference Claude cell', () => {
    const r = translated(resolveProfile(input({ runner: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh' }, { worker: CLAUDE_WORKER })));
    expect(r.effective).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'xhigh' });
  });

  it('the matching worker and a legacy worker get the exact profile', () => {
    const task = { runner: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' };
    const sel = { runner: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' };
    expect(resolveProfile(input(task, { worker: CLAUDE_WORKER }))).toMatchObject({ outcome: 'exact', basis: 'matching-worker', selection: sel });
    expect(resolveProfile(input(task))).toMatchObject({ outcome: 'exact', basis: 'legacy-worker', selection: sel });
  });

  it('a runner outside the allowed targets is refused', () => {
    const r = unavailable(resolveProfile(input({ model: 'sonnet', effort: 'high' }, { policy: { allowedTargets: [BASE_ALLOWED[0]] }, worker: CODEX_WORKER })));
    expect(r.reason).toBe('disallowed-target');
  });

  it('a target the worker does not list is missing metadata, not a default', () => {
    const w = worker('codex', [codexEntry('gpt-6.2-astra')]);
    const r = unavailable(resolveProfile(input({ model: 'sonnet', effort: 'high' }, { worker: w })));
    expect(r.reason).toBe('missing-target-metadata');
    expect(r.detail).toContain('gpt-6.2-sol');
  });

  it('an exact rule precedes the role cell, the most specific rule winning', () => {
    const rules = [
      { id: 'sonnet-any', source: { model: 'claude-sonnet-5-5' }, target: { runner: 'codex', author: 'openai', model: 'gpt-6-sol' } },
      { id: 'sonnet-high', source: { model: 'sonnet', effort: 'high' }, target: { runner: 'codex', author: 'openai', model: 'gpt-6.1-sol' } },
    ];
    const w = worker('codex', [codexEntry('gpt-6-sol'), codexEntry('gpt-6.1-sol'), codexEntry('gpt-6.2-sol')]);
    const high = translated(resolveProfile(input({ runner: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' }, { policy: { rules }, worker: w })));
    expect([high.effective.model, high.ruleId]).toEqual(['gpt-6.1-sol', 'sonnet-high']);
    const low = translated(resolveProfile(input({ model: 'sonnet', effort: 'low' }, { policy: { rules }, worker: w })));
    expect([low.effective.model, low.ruleId]).toEqual(['gpt-6-sol', 'sonnet-any']);
  });

  it('two equally specific rules naming one model through different aliases are ambiguous, not first-wins', () => {
    const rules = [
      { id: 'by-alias', source: { model: 'sonnet' }, target: { runner: 'codex', author: 'openai', model: 'gpt-6-sol' } },
      { id: 'by-id', source: { model: 'claude-sonnet-5-5' }, target: { runner: 'codex', author: 'openai', model: 'gpt-6.1-sol' } },
    ];
    const w = worker('codex', [codexEntry('gpt-6-sol'), codexEntry('gpt-6.1-sol')]);
    const r = unavailable(resolveProfile(input({ model: 'sonnet', effort: 'high' }, { policy: { rules }, worker: w })));
    expect(r.reason).toBe('ambiguous-cell');
    expect(r.detail).toContain('by-alias, by-id');
  });
});

describe('source capture happens before legacy effort fallbacks', () => {
  const task = { model: 'gpt-6.2-astra', effort: 'ultra' };

  it('captures GPT-6.2 Astra at ultra as a Codex source on a Claude Code run', () => {
    const reg = buildAliasRegistry();
    if (!reg.ok) throw new Error('registry');
    const cap = captureSource(task, 'claude-code', defaults(), reg.value);
    expect(cap).toMatchObject({ runner: 'codex', model: 'gpt-6.2-astra', effort: 'ultra', sources: { runner: 'registry', model: 'task', effort: 'task' }, missing: [] });
    expect(cap.unresolved).toBeUndefined();
  });

  it('a Codex worker receives ultra rather than the prior Claude fallback to max', () => {
    expect(resolveProfile(input(task, { worker: CODEX_WORKER }))).toMatchObject({ outcome: 'exact', basis: 'matching-worker', selection: { runner: 'codex', model: 'gpt-6.2-astra', effort: 'ultra' } });
    expect(resolveProfile(input(task))).toMatchObject({ outcome: 'exact', basis: 'legacy-worker', selection: { runner: 'codex', model: 'gpt-6.2-astra', effort: 'ultra' } });
  });

  it('a Claude worker cannot take the ultra request without loss, and with loss gets max and a named loss', () => {
    const refused = unavailable(resolveProfile(input(task, { worker: CLAUDE_WORKER })));
    expect(refused.reason).toBe('lossy-effort-disallowed');
    const r = translated(resolveProfile(input(task, { worker: CLAUDE_WORKER, policy: { allowLossyEffort: true } })));
    expect(r.effective).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'max', effortAction: 'remap' });
    expect(r.source.effort).toBe('ultra');
    expect(r.effortRuleId).toBe(CODING_V1_ULTRA_TO_MAX_RULE);
    expect(r.warning.effortLoss).toEqual({ requested: 'ultra', effective: 'max', direction: 'down' });
    expect(r.warning.message).toContain('effort ultra remapped down to max');
  });

  it('Luna lacks ultra even when the worker claims it, and binds max only with loss', () => {
    const w = worker('codex', [codexEntry('gpt-6-luna', CODEX_ALL)]);
    expect(unavailable(resolveProfile(input({ model: 'haiku', effort: 'ultra' }, { worker: w }))).reason).toBe('lossy-effort-disallowed');
    // A Claude ultra pin's explicit level is kept for negotiation; the exact Claude path still falls back.
    const r = translated(resolveProfile(input({ runner: 'claude-code', model: 'haiku', effort: 'ultra' }, { worker: w, policy: { allowLossyEffort: true } })));
    expect(r.effective.effort).toBe('max');
    expect(r.source.effort).toBe('ultra');
    expect(resolveProfile(input({ runner: 'claude-code', model: 'haiku', effort: 'ultra' }, { worker: CLAUDE_WORKER }))).toMatchObject({
      outcome: 'exact',
      selection: { runner: 'claude-code', model: 'haiku', effort: 'max', effortRequested: 'ultra' },
    });
  });

  it('a matching Luna worker cannot expand the model effort levels through its inventory or an alias', () => {
    const aliases = [{ alias: 'luna', author: 'openai', model: 'gpt-6-luna', runner: 'codex', role: 'economical', harnessIds: {} }];
    for (const [model, listed] of [['gpt-6-luna', 'gpt-6-luna'], ['luna', 'luna'], ['gpt-6-luna', 'luna'], ['luna', 'gpt-6-luna']] as const) {
      const w = worker('codex', [codexEntry(listed)]);
      const request = { model, effort: 'ultra' };
      expect(unavailable(resolveProfile(input(request, { worker: w, policy: { aliases } }))).reason).toBe('lossy-effort-disallowed');
      const mapped = translated(resolveProfile(input(request, { worker: w, policy: { aliases, allowLossyEffort: true } })));
      expect(mapped.effective).toMatchObject({ model: listed, effort: 'max', effortAction: 'remap' });
      expect(mapped.source.model).toBe(model);
      expect(mapped.effortRuleId).toBe(CODING_V1_ULTRA_TO_MAX_RULE);
      expect(mapped.warning.effortLoss).toEqual({ requested: 'ultra', effective: 'max', direction: 'down' });
      expect(resolveProfile(input({ model, effort: 'max' }, { worker: w, policy: { aliases } }))).toMatchObject({ outcome: 'exact', basis: 'matching-worker' });
    }
  });

  it('intersects the registered model, selected target and advertised effort levels across aliases', () => {
    const model = 'gpt-6-luna';
    const aliases = [{ alias: 'luna', author: 'openai', model, runner: 'codex', role: 'economical', harnessIds: {} }];
    const targets = [{ id: 'luna-policy', runner: 'codex', author: 'openai', role: 'economical', model, effortControl: { kind: 'levels', levels: ['max', 'ultra'] } }];
    const opts = { worker: worker('codex', [codexEntry('luna')]), policy: { aliases, targets } };
    expect(unavailable(resolveProfile(input({ model: 'luna', effort: 'high' }, opts))).reason).toBe('unsupported-effort');
    expect(unavailable(resolveProfile(input({ model, effort: 'ultra' }, opts))).reason).toBe('lossy-effort-disallowed');
    expect(resolveProfile(input({ model, effort: 'max' }, opts))).toMatchObject({ outcome: 'exact', basis: 'matching-worker' });
  });

  it('a missing key uses the source kind’s leaf, not the run kind’s or the worker’s', () => {
    // The run is claude-code with confirmed leaves; the task's registered Codex model makes codex the source kind.
    const d = defaults({ codex: ['effort'] });
    for (const w of [CODEX_WORKER, CLAUDE_WORKER, undefined]) {
      const r = unavailable(resolveProfile(input({ model: 'gpt-6.2-sol' }, { defaults: d, ...(w ? { worker: w } : {}) })));
      expect(r.reason).toBe('missing-source-default');
      expect(r.detail).toContain('codex effort');
    }
    // Confirmed: the codex leaf supplies the effort.
    expect(resolveProfile(input({ model: 'gpt-6.2-sol' }, { worker: CLAUDE_WORKER }))).toMatchObject({ outcome: 'translated', effective: { model: 'claude-sonnet-5-5', effort: 'medium' } });
  });

  it('missing defaults stay unresolved for every worker, including alternates with convenient defaults', () => {
    const d = defaults({ 'claude-code': ['model', 'effort'] });
    for (const w of [CLAUDE_WORKER, CODEX_WORKER]) {
      const r = unavailable(resolveProfile(input({}, { defaults: d, worker: w })));
      expect(r.reason).toBe('missing-source-default');
      expect(r.detail).toContain('model and effort');
    }
    // A task naming both keys needs no leaf.
    expect(resolveProfile(input({ model: 'opus', effort: 'low' }, { defaults: d, worker: CODEX_WORKER }))).toMatchObject({ outcome: 'translated', effective: { model: 'gpt-6.2-astra', effort: 'low' } });
  });
});

describe('unknown and contradictory sources', () => {
  it('an unknown model cannot be claimed by an alternate worker but stays exact for its own runner', () => {
    const task = { runner: 'claude-code', model: 'claude-opus-6-0-preview', effort: 'high' };
    const r = unavailable(resolveProfile(input(task, { worker: CODEX_WORKER })));
    expect(r.reason).toBe('unknown-source');
    expect(r.detail).toContain('claude-opus-6-0-preview');
    const w = worker('claude-code', [claudeEntry('claude-opus-6-0-preview')]);
    expect(resolveProfile(input(task, { worker: w }))).toEqual({ outcome: 'exact', basis: 'matching-worker', selection: { runner: 'claude-code', model: 'claude-opus-6-0-preview', effort: 'high' } });
  });

  it('a future suffix or prefix is not guessed', () => {
    expect(unavailable(resolveProfile(input({ model: 'claude-sonnet-5-5-20261201', effort: 'high' }, { worker: CODEX_WORKER }))).reason).toBe('unknown-source');
    expect(unavailable(resolveProfile(input({ model: 'gpt-6.3-sol', effort: 'high' }, { runKind: 'codex', worker: CLAUDE_WORKER }))).reason).toBe('unknown-source');
  });

  it('an unregistered nested OpenCode ID follows the live shape rule until task 1.4', () => {
    const r = resolveProfile(input({ runner: 'opencode', model: 'openrouter/a/b', effort: 'high' }));
    expect(r).toEqual({ outcome: 'exact', basis: 'legacy-worker', selection: exactSelection({ runner: 'opencode', model: 'openrouter/a/b', effort: 'high' }, 'claude-code', defaults()).selection });
  });

  it('a runner pin that contradicts the registered model is unresolved', () => {
    const task = { runner: 'codex', model: 'claude-sonnet-5-5', effort: 'high' };
    for (const w of [CODEX_WORKER, CLAUDE_WORKER]) expect(unavailable(resolveProfile(input(task, { worker: w }))).reason).toBe('contradictory-source');
  });
});

describe('same-author versions and the OpenCode routes', () => {
  const directOpenAi = { id: 'openai-direct', route: 'direct', servingProvider: 'openai' };
  const openAiRoute = { runner: 'opencode', provider: 'openai', servingProvider: 'openai', endpointPolicy: 'openai-direct' };
  const ocOpenAi = (model: string) => ({ runner: 'opencode', author: 'openai', servingProvider: 'openai', endpointPolicy: 'openai-direct', endpointPolicyDigest: pd(directOpenAi), routeEnforcement: DIRECT_ENFORCED, model, effortControl: { kind: 'levels', levels: ALL } });

  it('GPT-6 Astra stays GPT-6 Astra through a registered OpenCode ID', () => {
    const p = {
      allowedTargets: [...BASE_ALLOWED, openAiRoute],
      endpointPolicies: [directOpenAi],
      aliases: [{ alias: 'gpt-6-astra', author: 'openai', model: 'gpt-6-astra', runner: 'codex', role: 'complex', harnessIds: { opencode: ['openai/gpt-6-astra'] } }],
    };
    const w = worker('opencode', [ocOpenAi('openai/gpt-6-astra'), ocOpenAi('openai/gpt-6.2-astra')]);
    const r = translated(resolveProfile(input({ runner: 'codex', model: 'gpt-6-astra', effort: 'high' }, { policy: p, worker: w })));
    expect(r.effective).toMatchObject({ runner: 'opencode', author: 'openai', model: 'openai/gpt-6-astra', servingProvider: 'openai', endpointPolicy: 'openai-direct', endpointPolicyDigest: pd(directOpenAi), effort: 'high' });
    expect(r.ruleId).toBe('coding-v1.same-author');
  });

  const astraCell = { id: 'oc-openai-astra', role: 'complex', runner: 'opencode', author: 'openai', servingProvider: 'openai', endpointPolicy: 'openai-direct', model: 'openai/gpt-6.2-astra', effortControl: { kind: 'levels', levels: ALL } };
  const ocPolicy = { allowedTargets: [...BASE_ALLOWED, openAiRoute], endpointPolicies: [directOpenAi], targets: [astraCell] };

  it('without a registered OpenCode ID, GPT-6 Astra is not upgraded through the role cell', () => {
    const w = worker('opencode', [ocOpenAi('openai/gpt-6.2-astra')]);
    const r = unavailable(resolveProfile(input({ runner: 'codex', model: 'gpt-6-astra', effort: 'high' }, { policy: ocPolicy, worker: w })));
    expect(r.reason).toBe('missing-target-metadata');
  });

  it('a mapped OpenCode cell the worker has not declared names the missing target metadata', () => {
    const w = worker('opencode', [ocOpenAi('openai/gpt-6-luna')]);
    const r = unavailable(resolveProfile(input({ model: 'opus', effort: 'high' }, { policy: ocPolicy, worker: w })));
    expect(r.reason).toBe('missing-target-metadata');
    expect(r.detail).toContain('openai/gpt-6.2-astra');
    // Declared: it binds.
    const ok = translated(resolveProfile(input({ model: 'opus', effort: 'high' }, { policy: ocPolicy, worker: worker('opencode', [ocOpenAi('openai/gpt-6.2-astra')]) })));
    expect([ok.effective.model, ok.ruleId]).toEqual(['openai/gpt-6.2-astra', 'oc-openai-astra']);
  });

  const gpt = { endpointPolicies: [OR_POLICY], allowedTargets: [...BASE_ALLOWED, orAllowed('openai')], targets: [openWeightTargetCell('gpt-oss-120b', OR)] };
  const gptWorker = worker('opencode', [orEntry('openai', 'gpt-oss-120b', { kind: 'levels', levels: ['low', 'medium', 'high'] })]);

  it('OpenAI authorship does not authorize GPT-6.2 Sol to GPT-OSS without an exact rule', () => {
    const r = unavailable(resolveProfile(input({ runner: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, { policy: gpt, worker: gptWorker })));
    expect(r.reason).toBe('missing-target-metadata');
    expect(r.detail).toContain('exact rule');
  });

  it('an exact family-change rule allows it', () => {
    const rules = [{ id: 'sol-to-oss', source: { model: 'gpt-6.2-sol' }, target: { runner: 'opencode', author: 'openai', servingProvider: 'openrouter', endpointPolicy: OR, model: 'openrouter/openai/gpt-oss-120b' } }];
    const r = translated(resolveProfile(input({ runner: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, { policy: { ...gpt, rules }, worker: gptWorker })));
    expect([r.effective.model, r.ruleId, r.effective.effort]).toEqual(['openrouter/openai/gpt-oss-120b', 'sol-to-oss', 'high']);
  });

  it('GPT-OSS max has no permitted max-to-high rule', () => {
    expect(unavailable(resolveProfile(input({ model: 'sonnet', effort: 'max' }, { policy: gpt, worker: gptWorker }))).reason).toBe('unsupported-effort');
  });
});

describe('open-weight cells', () => {
  const A = { kind: 'levels', levels: ['low', 'high', 'max'] };
  const B = { kind: 'levels', levels: ALL };
  const base = { endpointPolicies: [OR_POLICY] };
  const ds = orEntry('deepseek', 'deepseek-v4.1-flash-1017', A);
  const mm = orEntry('minimax', 'minimax-m3.1-flash', B);
  const kimi = orEntry('moonshotai', 'kimi-k3.1-pro', A);

  it('a selected MiniMax general cell binds a Sonnet high task', () => {
    const p = { ...base, allowedTargets: [...BASE_ALLOWED, orAllowed('minimax'), orAllowed('deepseek')], targets: [openWeightTargetCell('minimax-m3.1-flash', OR)] };
    const r = translated(resolveProfile(input({ model: 'claude-sonnet-5-5', effort: 'high' }, { policy: p, worker: worker('opencode', [mm, ds]) })));
    expect(r.effective).toMatchObject({ runner: 'opencode', author: 'minimax', servingProvider: 'openrouter', endpointPolicy: OR, model: 'openrouter/minimax/minimax-m3.1-flash', effort: 'high' });
    expect(r.ruleId).toBe('minimax-m3.1-flash');
    expect(r.source.model).toBe('claude-sonnet-5-5');
  });

  it('unselected MiniMax and DeepSeek candidates are ambiguous, never ranked', () => {
    const p = { ...base, allowedTargets: [...BASE_ALLOWED, orAllowed('minimax'), orAllowed('deepseek')] };
    const r = unavailable(resolveProfile(input({ model: 'claude-sonnet-5-5', effort: 'high' }, { policy: p, worker: worker('opencode', [mm, ds]) })));
    expect(r.reason).toBe('ambiguous-cell');
    expect(r.alternatives.map((a) => a.model).sort()).toEqual(['openrouter/deepseek/deepseek-v4.1-flash-1017', 'openrouter/minimax/minimax-m3.1-flash']);
  });

  it('two authors share OpenRouter but only the allowed author is eligible', () => {
    const p = { ...base, allowedTargets: [...BASE_ALLOWED, orAllowed('deepseek')], targets: [openWeightTargetCell('deepseek-v4-pro-0813', OR)] };
    const w = worker('opencode', [ds, kimi, orEntry('deepseek', 'deepseek-v4-pro-0813', A)]);
    const opus = { model: 'opus', effort: 'high' };
    const r = translated(resolveProfile(input(opus, { policy: p, worker: w })));
    expect(r.effective.author).toBe('deepseek');
    expect(r.effective.model).toBe('openrouter/deepseek/deepseek-v4-pro-0813');
    // Unselected, the listed Kimi entry is not a candidate: one DeepSeek candidate is missing-cell, not ambiguous, never Kimi.
    const unsel = unavailable(resolveProfile(input(opus, { policy: { ...p, targets: [] }, worker: w })));
    expect(unsel.reason).toBe('missing-cell');
    expect(unsel.alternatives.map((a) => a.author)).toEqual(['deepseek']);
    // Allowing moonshotai too makes the two candidates ambiguous.
    expect(unavailable(resolveProfile(input(opus, { policy: { ...p, targets: [], allowedTargets: [...p.allowedTargets, orAllowed('moonshotai')] }, worker: w }))).reason).toBe('ambiguous-cell');
    // Even a Kimi task cannot use the listed Kimi entry: a negotiated claim's selected entry must be an allowed target.
    const kimiTask = { runner: 'opencode', model: 'openrouter/moonshotai/kimi-k3.1-pro', effort: 'high' };
    expect(unavailable(resolveProfile(input(kimiTask, { policy: p, worker: w }))).reason).toBe('disallowed-target');
    // A legacy worker keeps exact-runner behavior, and allowing moonshotai makes the negotiated claim exact.
    expect(resolveProfile(input(kimiTask, { policy: p }))).toMatchObject({ outcome: 'exact', basis: 'legacy-worker' });
    expect(resolveProfile(input(kimiTask, { policy: { ...p, allowedTargets: [...p.allowedTargets, orAllowed('moonshotai')] }, worker: w }))).toMatchObject({ outcome: 'exact', basis: 'matching-worker' });
  });

  it('a matching worker lacking the level falls through to an exact same-model remap rule', () => {
    const p = { ...base, allowedTargets: [...BASE_ALLOWED, orAllowed('deepseek')], allowLossyEffort: true };
    const sel = 'openrouter/deepseek/deepseek-v4.1-flash-1017';
    const task = { model: sel, effort: 'medium' };
    const w = worker('opencode', [ds]);
    expect(unavailable(resolveProfile(input(task, { policy: p, worker: w }))).reason).toBe('unsupported-effort');
    const rules = [{ id: 'ds-medium-up', source: { model: sel, effort: 'medium' }, target: { runner: 'opencode', author: 'deepseek', servingProvider: 'openrouter', endpointPolicy: OR, model: sel, effort: 'high' } }];
    const r = translated(resolveProfile(input(task, { policy: { ...p, rules }, worker: w })));
    expect([r.effective.model, r.effective.effort, r.ruleId]).toEqual([sel, 'high', 'ds-medium-up']);
  });

  it('DeepSeek has no medium selector even with loss enabled; an exact upward rule binds high with a warning', () => {
    const p = { ...base, allowedTargets: [...BASE_ALLOWED, orAllowed('deepseek')], targets: [openWeightTargetCell('deepseek-v4.1-flash-1017', OR)] };
    const w = worker('opencode', [ds]);
    const task = { model: 'sonnet', effort: 'medium' };
    expect(unavailable(resolveProfile(input(task, { policy: { ...p, allowLossyEffort: true }, worker: w }))).reason).toBe('unsupported-effort');
    const rules = [{ id: 'sonnet-medium-up', source: { model: 'claude-sonnet-5-5', effort: 'medium' }, target: { runner: 'opencode', author: 'deepseek', servingProvider: 'openrouter', endpointPolicy: OR, model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'high' } }];
    expect(unavailable(resolveProfile(input(task, { policy: { ...p, rules }, worker: w }))).reason).toBe('lossy-effort-disallowed');
    const r = translated(resolveProfile(input(task, { policy: { ...p, rules, allowLossyEffort: true }, worker: w })));
    expect(r.effective.effort).toBe('high');
    expect(r.warning.effortLoss).toEqual({ requested: 'medium', effective: 'high', direction: 'up' });
    expect(r.warning.message).toContain('remapped up to high');
    expect(r.warning.message).toContain('cost or latency');
  });

  it('a registered DeepSeek source maps back to Codex Sol and keeps its full OpenCode ID', () => {
    const r = translated(resolveProfile(input({ model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'high' }, { worker: CODEX_WORKER })));
    expect(r.effective).toMatchObject({ runner: 'codex', model: 'gpt-6.2-sol', effort: 'high' });
    expect(r.source).toMatchObject({ runner: 'opencode', author: 'deepseek', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', servingProvider: 'openrouter', requested: { model: 'openrouter/deepseek/deepseek-v4.1-flash-1017' } });
  });

  it('a worker variant the gateway does not declare is not honored', () => {
    // The worker claims medium on DeepSeek; class A's catalog controls do not, so the intersection refuses it.
    const p = { ...base, allowedTargets: [...BASE_ALLOWED, orAllowed('deepseek')], targets: [openWeightTargetCell('deepseek-v4.1-flash-1017', OR)] };
    const w = worker('opencode', [orEntry('deepseek', 'deepseek-v4.1-flash-1017', B)]);
    expect(unavailable(resolveProfile(input({ model: 'sonnet', effort: 'medium' }, { policy: p, worker: w }))).reason).toBe('unsupported-effort');
  });

  describe('non-thinking targets', () => {
    const qwen = orEntry('qwen', 'qwen3-coder-next', { kind: 'unadjustable' });
    const p = { ...base, allowedTargets: [...BASE_ALLOWED, orAllowed('qwen')], targets: [openWeightTargetCell('qwen3-coder-next', OR)] };
    const omit = [{ id: 'sonnet-high-qwen-omit', source: { model: 'claude-sonnet-5-5', effort: 'high' }, target: { runner: 'opencode', author: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR, model: 'openrouter/qwen/qwen3-coder-next', effortAction: 'omit' } }];
    const task = { model: 'sonnet', effort: 'high' };

    it('without an omission rule the effort is unsupported', () => {
      expect(unavailable(resolveProfile(input(task, { policy: { ...p, allowLossyEffort: true }, worker: worker('opencode', [qwen], { effortOmission: true }) }))).reason).toBe('unsupported-effort');
    });

    it('an omission rule needs loss and a worker that negotiated omission', () => {
      expect(unavailable(resolveProfile(input(task, { policy: { ...p, rules: omit }, worker: worker('opencode', [qwen], { effortOmission: true }) }))).reason).toBe('lossy-effort-disallowed');
      expect(unavailable(resolveProfile(input(task, { policy: { ...p, rules: omit, allowLossyEffort: true }, worker: worker('opencode', [qwen]) }))).reason).toBe('omission-unsupported');
    });

    it('an authorized omission binds null effort, unadjustable, and says so', () => {
      const r = translated(resolveProfile(input(task, { policy: { ...p, rules: omit, allowLossyEffort: true }, worker: worker('opencode', [qwen], { effortOmission: true }) })));
      expect(r.effective).toMatchObject({ model: 'openrouter/qwen/qwen3-coder-next', effort: null, effortControl: 'unadjustable', effortAction: 'omit' });
      expect(r.source.effort).toBe('high');
      expect(r.warning.effortLoss).toEqual({ requested: 'high', effective: null, direction: 'omitted' });
      expect(r.warning.message).toContain('requested high; target has no adjustable effort');
      expect(r.warning.message).not.toContain('running at high');
    });
  });

  it('a same-author route outranks a role cell on another route of the same worker', () => {
    const anth = { id: 'anthropic-direct', route: 'direct', servingProvider: 'anthropic' };
    const p = {
      endpointPolicies: [OR_POLICY, anth],
      allowedTargets: [...BASE_ALLOWED, orAllowed('deepseek'), { runner: 'opencode', provider: 'anthropic', servingProvider: 'anthropic', endpointPolicy: 'anthropic-direct' }],
      targets: [openWeightTargetCell('deepseek-v4-pro-0813', OR)],
    };
    const anthEntry = { runner: 'opencode', author: 'anthropic', servingProvider: 'anthropic', endpointPolicy: 'anthropic-direct', endpointPolicyDigest: pd(anth), routeEnforcement: DIRECT_ENFORCED, model: 'anthropic/claude-opus-5-5', effortControl: { kind: 'levels', levels: ALL } };
    const w = worker('opencode', [orEntry('deepseek', 'deepseek-v4-pro-0813', A), anthEntry]);
    const r = translated(resolveProfile(input({ runner: 'claude-code', model: 'opus', effort: 'high' }, { policy: p, worker: w })));
    expect(r.effective.model).toBe('anthropic/claude-opus-5-5');
    expect(r.ruleId).toBe('coding-v1.same-author');
  });

  it('two routes binding different equally preferred cells are ambiguous', () => {
    const or2 = { ...OR_POLICY, id: 'team-openrouter-2' };
    const p = {
      endpointPolicies: [OR_POLICY, or2],
      allowedTargets: [...BASE_ALLOWED, orAllowed('deepseek'), orAllowed('minimax'), { ...orAllowed('minimax'), endpointPolicy: 'team-openrouter-2' }],
      targets: [openWeightTargetCell('deepseek-v4.1-flash-1017', OR), openWeightTargetCell('minimax-m3.1-flash', 'team-openrouter-2')],
    };
    const w = worker('opencode', [ds, { ...mm, endpointPolicy: 'team-openrouter-2', endpointPolicyDigest: pd(or2) }]);
    expect(unavailable(resolveProfile(input({ model: 'sonnet', effort: 'high' }, { policy: p, worker: w }))).reason).toBe('ambiguous-cell');
  });
});

describe('intersectControl', () => {
  it('keeps common levels and the more restrictive non-level control', () => {
    expect(intersectControl({ kind: 'levels', levels: ['low', 'high', 'max'] }, { kind: 'levels', levels: ['low', 'medium', 'high'] })).toEqual({ kind: 'levels', levels: ['low', 'high'] });
    expect(intersectControl(undefined, { kind: 'toggle' })).toEqual({ kind: 'toggle' });
    expect(intersectControl({ kind: 'levels', levels: ['high'] }, { kind: 'unadjustable' })).toEqual({ kind: 'unadjustable' });
    expect(intersectControl({ kind: 'budget' }, { kind: 'levels', levels: ['high'] })).toEqual({ kind: 'budget' });
  });
});

describe('purity', () => {
  it('the same input gives a deep-equal result and inputs are not modified', () => {
    const p = policy({ allowLossyEffort: true });
    const args = deepFreeze(input({ model: 'gpt-6.2-astra', effort: 'ultra' }, { policy: p, worker: CLAUDE_WORKER, bindingKey: 'L1' }));
    const snapshot = JSON.stringify(args);
    const a = resolveProfile(args);
    const b = resolveProfile(args);
    expect(a).toEqual(b);
    expect(JSON.stringify(args)).toBe(snapshot);
    // The warning id is stable for one binding and differs for another launch.
    const other = translated(resolveProfile({ ...args, bindingKey: 'L2' }));
    expect(translated(a).warning.id).toBe(translated(b).warning.id);
    expect(other.warning.id).not.toBe(translated(a).warning.id);
  });

  it('every exported example resolves without a live call: the resolver needs no registry argument', () => {
    const args = input({ model: 'opus', effort: 'high' }, { worker: CODEX_WORKER });
    expect('registry' in args).toBe(false);
    expect(resolveProfile(args).outcome).toBe('translated');
  });
});

// Task 2.2: the import label reaches the resolver unchanged and blocks translation (specs/graph-import "Exact profile
// selector label", specs/model-selection "Exact task profile escape hatch").
describe('profile-policy:exact from import to resolver', () => {
  const labels = ['runner:claude-code', 'model:claude-opus-5-5', 'effort:high'];
  const importedPayload = (extra: string[]): TaskSelectors => {
    const mapped = mapIssues({
      root: 'E',
      issues: [
        { id: 'E', title: 'epic', state: 'open', blockedBy: [] },
        { id: 'X', parent: 'E', state: 'open', description: 'X.\n\n## Acceptance criteria\n- x', blockedBy: [], labels: [...labels, ...extra] },
      ],
    });
    return parseGraph(mapped.content).nodes.get('X')!.payload as TaskSelectors;
  };
  const opus = { runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' };

  it('an exact task stays exact for a matching worker and is refused, untranslated, to an alternate one', () => {
    const t = importedPayload(['Profile-Policy:exact']);
    expect(t).toMatchObject({ ...opus, profilePolicy: 'exact' });
    const refused = unavailable(resolveProfile(input(t, { worker: CODEX_WORKER })));
    expect(refused.reason).toBe('exact-policy');
    expect(refused).not.toHaveProperty('effective');
    expect(resolveProfile(input(t, { worker: CLAUDE_WORKER }))).toMatchObject({ outcome: 'exact', basis: 'exact-policy', selection: opus });
    // Spawn and mixed keep the exact selection too.
    for (const mode of ['spawn', 'mixed'] as const) expect(resolveProfile(input(t, { mode, worker: CLAUDE_WORKER }))).toMatchObject({ outcome: 'exact', selection: opus });
  });

  it('the same task without the label is portable: an explicit runner alone does not prohibit translation', () => {
    const t = importedPayload([]);
    expect(t).not.toHaveProperty('profilePolicy');
    expect(translated(resolveProfile(input(t, { worker: CODEX_WORKER }))).effective).toMatchObject({ runner: 'codex' });
  });

  it('a misspelled policy never reaches the resolver: the import fails', () => {
    expect(() => importedPayload(['profile-policy:excat'])).toThrow(ImportError);
  });
});

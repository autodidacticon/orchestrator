import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CODING_V1_ALIASES,
  CODING_V1_EFFORT_CLASSES,
  CODING_V1_EVIDENCE_DATE,
  CODING_V1_OPEN_WEIGHT,
  CODING_V1_POLICY_NOTE,
  CODING_V1_ULTRA_TO_MAX_RULE,
  buildAliasRegistry,
  codingV1Digest,
  identifySource,
  mapEffort,
  openWeightTargetCell,
  opencodeAnthropicTargetCell,
  referenceTargetCell,
  roleCell,
  targetModel,
  type AliasRegistry,
  type EffortTarget,
  type Route,
} from '../../src/runner/coding-v1.js';
import { parseProfileEquivalencePolicy, type TargetCell } from '../../src/runner/equivalence.js';
import type { Effort } from '../../src/runner/selection.js';

// See openspec/changes/provider-profile-equivalence task 1.2, design §2–§3 and specs/model-selection.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const fixturePolicy = (): Json => JSON.parse(readFileSync(new URL('../fixtures/equivalence/policy.json', import.meta.url), 'utf8'));

/** The design's open-weight table, transcribed by hand: role, name, weights, selector, class. */
const DESIGN_TABLE: [string, string, string, string, string][] = [
  ['complex', 'Kimi K3.1 Pro', 'https://huggingface.co/moonshotai/Kimi-K3.1-Pro', 'openrouter/moonshotai/kimi-k3.1-pro', 'A'],
  ['complex', 'GLM 5.3', 'https://huggingface.co/zai-org/GLM-5.3', 'openrouter/z-ai/glm-5.3', 'A'],
  ['complex', 'DeepSeek V4 Pro 0813', 'https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro-0813', 'openrouter/deepseek/deepseek-v4-pro-0813', 'A'],
  ['general', 'DeepSeek V4.1 Flash 1017', 'https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017', 'openrouter/deepseek/deepseek-v4.1-flash-1017', 'A'],
  ['general', 'MiniMax M3.1 Flash', 'https://huggingface.co/MiniMaxAI/MiniMax-M3.1-Flash', 'openrouter/minimax/minimax-m3.1-flash', 'B'],
  ['general', 'Qwen3 Coder Next', 'https://huggingface.co/Qwen/Qwen3-Coder-Next', 'openrouter/qwen/qwen3-coder-next', 'E'],
  ['general', 'Devstral 2 123B', 'https://huggingface.co/mistralai/Devstral-2-123B-Instruct-2512', 'openrouter/mistralai/devstral-2512', 'E'],
  ['general', 'GPT-OSS 120B', 'https://huggingface.co/openai/gpt-oss-120b', 'openrouter/openai/gpt-oss-120b', 'C'],
  ['economical', 'GLM 5.3 Flash', 'https://huggingface.co/zai-org/GLM-5.3-Flash', 'openrouter/z-ai/glm-5.3-flash', 'A'],
  ['economical', 'GPT-OSS 20B', 'https://huggingface.co/openai/gpt-oss-20b', 'openrouter/openai/gpt-oss-20b', 'C'],
  ['economical', 'Qwen3 Coder 30B A3B Instruct', 'https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct', 'openrouter/qwen/qwen3-coder-30b-a3b-instruct', 'E'],
  ['economical', 'Nemotron 3 Super 120B A12B', 'https://huggingface.co/nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-FP8', 'openrouter/nvidia/nemotron-3-super-120b-a12b', 'D'],
];

const OR: Route = { runner: 'opencode', servingProvider: 'openrouter', endpointPolicy: 'team-openrouter' };
const CODEX: Route = { runner: 'codex' };
const CLAUDE: Route = { runner: 'claude-code' };

function registry(additions: unknown[] = []): AliasRegistry {
  const r = buildAliasRegistry(additions);
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
}

function source(selector: string, reg = registry()) {
  const s = identifySource(reg, selector);
  if (!s) throw new Error(`unidentified ${selector}`);
  return s;
}

function target(selector: string, route: Route, selected: TargetCell[] = [], opts: Parameters<typeof targetModel>[3] = {}, reg = registry()) {
  return targetModel(source(selector, reg), route, selected, opts);
}

/** A policy that selects cells, for the 1.1 validator. */
function policyWith(targets: TargetCell[], aliases: unknown[] = []): Json {
  const authors = [...new Set(targets.filter((t) => t.runner === 'opencode').map((t) => `${t.author}|${t.servingProvider}|${t.endpointPolicy}`))];
  return {
    mode: 'pull-equivalent',
    allowedTargets: [
      { runner: 'claude-code', provider: 'anthropic' },
      { runner: 'codex', provider: 'openai' },
      ...authors.map((k) => {
        const [provider, servingProvider, endpointPolicy] = k.split('|');
        return { runner: 'opencode', provider, servingProvider, endpointPolicy };
      }),
    ],
    endpointPolicies: [
      { id: 'team-openrouter', route: 'gateway', servingProvider: 'openrouter', endpoints: ['deepinfra'] },
      { id: 'anthropic-direct', route: 'direct', servingProvider: 'anthropic' },
    ],
    aliases,
    targets,
  };
}

describe('coding-v1 open-weight candidates', () => {
  it('transcribes all twelve cells with role, selector, weights, class, and the 2026-11-28 evidence date', () => {
    expect(CODING_V1_OPEN_WEIGHT).toHaveLength(12);
    expect(CODING_V1_OPEN_WEIGHT.map((c) => [c.role, c.name, c.weights, c.selector, c.effortClass])).toEqual(DESIGN_TABLE);
    for (const c of CODING_V1_OPEN_WEIGHT) {
      expect(c.evidenceDate).toBe('2026-11-28');
      expect(c.apiId).toBe(c.selector.replace(/^openrouter\//, ''));
      expect(c.author).toBe(c.selector.split('/')[1]);
      expect(c.author).not.toBe('openrouter');
    }
    expect(CODING_V1_EVIDENCE_DATE).toBe('2026-11-28');
    expect([...new Set(CODING_V1_OPEN_WEIGHT.map((c) => c.author))].sort()).toEqual(['deepseek', 'minimax', 'mistralai', 'moonshotai', 'nvidia', 'openai', 'qwen', 'z-ai']);
  });

  it('every candidate converts to a cell the 1.1 policy validator accepts', () => {
    // One cell per role per route is allowed, so validate each candidate as the sole selection on its route.
    for (const c of CODING_V1_OPEN_WEIGHT) {
      const r = parseProfileEquivalencePolicy(policyWith([openWeightTargetCell(c.id, 'team-openrouter')]));
      expect(r.ok, `${c.id}: ${r.ok ? '' : JSON.stringify(r.issues)}`).toBe(true);
    }
  });

  it('effort classes carry the design ladders and treat class E as unadjustable', () => {
    expect(CODING_V1_EFFORT_CLASSES.A.control).toEqual({ kind: 'levels', levels: ['low', 'high', 'max'] });
    expect(CODING_V1_EFFORT_CLASSES.B.control).toEqual({ kind: 'levels', levels: ['low', 'medium', 'high', 'xhigh', 'max'] });
    expect(CODING_V1_EFFORT_CLASSES.C.control).toEqual({ kind: 'levels', levels: ['low', 'medium', 'high'] });
    expect(CODING_V1_EFFORT_CLASSES.D.control).toEqual({ kind: 'levels', levels: ['low', 'medium'] });
    expect(CODING_V1_EFFORT_CLASSES.E.control).toEqual({ kind: 'unadjustable' });
    expect(CODING_V1_EFFORT_CLASSES.A.remapCandidates).toEqual({ medium: 'high', xhigh: 'max', ultra: 'max' });
    expect(CODING_V1_EFFORT_CLASSES.C.remapCandidates).toEqual({ xhigh: 'high', max: 'high', ultra: 'high' });
    expect(CODING_V1_EFFORT_CLASSES.D.remapCandidates).toEqual({ high: 'medium', xhigh: 'medium', max: 'medium', ultra: 'medium' });
    expect(CODING_V1_EFFORT_CLASSES.E.remapCandidates).toEqual({});
  });

  it('documents role placement as a policy inference and pins the matrix content', () => {
    expect(CODING_V1_POLICY_NOTE).toMatch(/policy inferred/);
    expect(CODING_V1_POLICY_NOTE).toMatch(/not measured equivalence/);
    // The content behind `coding-v1` must not drift; a change needs a new matrix revision.
    expect(codingV1Digest()).toBe('sha256:7e356d687595ab8eae1c5859bd0043532d8a462a8da8049fdedf7c44ed718562');
  });
});

describe('the alias registry', () => {
  it('recognizes the reference IDs, existing aliases, and open-weight selectors exactly', () => {
    const reg = registry();
    const expected: [string, string, string][] = [
      ['claude-opus-5-5', 'anthropic/claude-opus-5-5', 'complex'],
      ['opus', 'anthropic/claude-opus-5-5', 'complex'],
      ['sonnet', 'anthropic/claude-sonnet-5-5', 'general'],
      ['haiku', 'anthropic/claude-haiku-5-5', 'economical'],
      ['anthropic/claude-haiku-5-5', 'anthropic/claude-haiku-5-5', 'economical'],
      ['gpt-6.2-astra', 'openai/gpt-6.2-astra', 'complex'],
      ['gpt-6.2-sol', 'openai/gpt-6.2-sol', 'general'],
      ['gpt-6-luna', 'openai/gpt-6-luna', 'economical'],
      ['gpt-6-astra', 'openai/gpt-6-astra', 'complex'],
      ['gpt-6-sol', 'openai/gpt-6-sol', 'general'],
      ['gpt-6.1-sol', 'openai/gpt-6.1-sol', 'general'],
      ['openrouter/openai/gpt-oss-20b', 'openai/gpt-oss-20b', 'economical'],
      ['openrouter/moonshotai/kimi-k3.1-pro', 'moonshotai/kimi-k3.1-pro', 'complex'],
    ];
    for (const [sel, canonical, role] of expected) expect(identifySource(reg, sel)?.model, sel).toMatchObject({ canonical, role });
    expect(identifySource(reg, 'anthropic/claude-haiku-5-5')?.selectorRunner).toBe('opencode');
    expect(identifySource(reg, 'opus')?.model.runner).toBe('claude-code');
  });

  it('does not guess from prefixes, suffixes, fine-tunes, API IDs, or family names', () => {
    const reg = registry();
    for (const sel of ['gpt-6.3-astra', 'gpt-6.2-astra-pro', 'gpt-6-luna-mini', 'claude-opus', 'opus-5-5', 'claude-opus-5-6', 'gpt-6-terra', 'openai/gpt-oss-120b', 'openrouter/auto', 'ft:gpt-6.2-sol:acme'])
      expect(identifySource(reg, sel), sel).toBeUndefined();
  });

  it('registers no invented harness IDs: no OpenCode ID for Codex models and no Codex ID for GPT-OSS', () => {
    const reg = registry();
    for (const sel of ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-luna', 'gpt-6-astra']) expect(source(sel, reg).model.ids.opencode, sel).toEqual([]);
    expect(source('openrouter/openai/gpt-oss-120b', reg).model.ids.codex).toEqual([]);
  });

  it('bundled aliases, alone and merged with the 1.1 fixture aliases, pass the policy validator', () => {
    expect(parseProfileEquivalencePolicy({ aliases: CODING_V1_ALIASES }).ok).toBe(true);
    const p = fixturePolicy();
    const merged = [...CODING_V1_ALIASES.filter((a) => !p.aliases.some((f: Json) => f.alias === a.alias)), ...p.aliases];
    const r = parseProfileEquivalencePolicy({ ...p, aliases: merged });
    expect(r.ok, r.ok ? '' : JSON.stringify(r.issues)).toBe(true);
    expect(buildAliasRegistry(p.aliases).ok).toBe(true);
  });

  it('accepts a same-canonical addition and refuses a selector with a second meaning or a changed role', () => {
    const reg = registry([{ alias: 'gpt-6-astra', author: 'openai', model: 'gpt-6-astra', runner: 'codex', role: 'complex', harnessIds: { opencode: ['openai/gpt-6-astra'] } }]);
    expect(source('gpt-6-astra', reg).model.ids.opencode).toEqual(['openai/gpt-6-astra']);
    const twice = buildAliasRegistry([{ alias: 'sonnet', author: 'anthropic', model: 'claude-sonnet-5', runner: 'claude-code', role: 'general' }]);
    expect(twice.ok).toBe(false);
    if (!twice.ok) expect(twice.issues).toContainEqual({ path: 'aliases.0.alias', message: expect.stringMatching(/selector sonnet is ambiguous/) });
    const rerole = buildAliasRegistry([{ alias: 'haiku', author: 'anthropic', model: 'claude-haiku-5-5', runner: 'claude-code', role: 'general' }]);
    expect(rerole.ok).toBe(false);
    if (!rerole.ok) expect(rerole.issues.map((i) => i.path)).toEqual(['aliases.0.role']);
    const bad = buildAliasRegistry([{ alias: 'x', author: 'anthropic' }]);
    expect(bad.ok).toBe(false);
  });
});

describe('every role on Claude Code and Codex', () => {
  const ROWS: [string, string, string][] = [
    ['complex', 'claude-opus-5-5', 'gpt-6.2-astra'],
    ['general', 'claude-sonnet-5-5', 'gpt-6.2-sol'],
    ['economical', 'claude-haiku-5-5', 'gpt-6-luna'],
  ];
  it.each(ROWS)('%s: Claude %s ↔ Codex %s', (_role, claude, codex) => {
    expect(target(claude, CODEX)).toMatchObject({ ok: true, value: { author: 'openai', model: codex, via: 'role-cell' } });
    expect(target(codex, CLAUDE)).toMatchObject({ ok: true, value: { author: 'anthropic', model: claude, via: 'role-cell' } });
  });

  it('a Haiku task on Codex stays economical: GPT-6 Luna, not the run default', () => {
    expect(target('haiku', CODEX)).toMatchObject({ ok: true, value: { model: 'gpt-6-luna' } });
  });

  it('a selected cell overrides the bundled one for that role and route', () => {
    const cell: TargetCell = { ...referenceTargetCell('general', 'codex'), id: 'sol-6-1', model: 'gpt-6.1-sol' };
    expect(target('sonnet', CODEX, [cell])).toMatchObject({ ok: true, value: { model: 'gpt-6.1-sol', via: 'role-cell' } });
  });

  it('the OpenCode-using-Anthropic cells exist per role and validate', () => {
    for (const role of ['complex', 'general', 'economical'] as const) {
      const cell = opencodeAnthropicTargetCell(role, 'anthropic-direct');
      expect(cell.model).toBe(`anthropic/claude-${role === 'complex' ? 'opus' : role === 'general' ? 'sonnet' : 'haiku'}-5-5`);
      const r = parseProfileEquivalencePolicy(policyWith([cell]));
      expect(r.ok, r.ok ? '' : JSON.stringify(r.issues)).toBe(true);
    }
  });
});

describe('same-author version preservation', () => {
  it('keeps the selector as written on its own runner', () => {
    expect(target('opus', CLAUDE)).toMatchObject({ ok: true, value: { model: 'opus', via: 'same-author' } });
    expect(target('gpt-6-astra', CODEX)).toMatchObject({ ok: true, value: { model: 'gpt-6-astra', via: 'same-author' } });
    expect(target('gpt-6.1-sol', CODEX)).toMatchObject({ ok: true, value: { model: 'gpt-6.1-sol' } });
  });

  it('uses the registered harness ID across harnesses of one author', () => {
    const anthropic: Route = { runner: 'opencode', servingProvider: 'anthropic', endpointPolicy: 'anthropic-direct' };
    expect(target('sonnet', anthropic)).toMatchObject({ ok: true, value: { model: 'anthropic/claude-sonnet-5-5', via: 'same-author' } });
    expect(target('anthropic/claude-opus-5-5', CLAUDE)).toMatchObject({ ok: true, value: { model: 'claude-opus-5-5', via: 'same-author' } });
  });

  it('GPT-6 Astra through OpenCode on OpenAI is unresolved until its ID is registered, then stays GPT-6 Astra', () => {
    const openai: Route = { runner: 'opencode', servingProvider: 'openai', endpointPolicy: 'openai-direct' };
    const cell: TargetCell = { id: 'astra-oc', role: 'complex', runner: 'opencode', author: 'openai', servingProvider: 'openai', endpointPolicy: 'openai-direct', model: 'openai/gpt-6.2-astra' };
    expect(target('gpt-6-astra', openai, [cell])).toMatchObject({ ok: false, reason: 'missing-target-metadata' });
    const reg = registry([{ alias: 'gpt-6-astra', author: 'openai', model: 'gpt-6-astra', runner: 'codex', role: 'complex', harnessIds: { opencode: ['openai/gpt-6-astra'] } }]);
    expect(target('gpt-6-astra', openai, [cell], {}, reg)).toMatchObject({ ok: true, value: { model: 'openai/gpt-6-astra', via: 'same-author' } });
  });

  it('a shared gateway is not shared authorship', () => {
    // DeepSeek on OpenRouter does not preserve onto Kimi just because both are served by OpenRouter.
    const kimi = openWeightTargetCell('kimi-k3.1-pro', 'team-openrouter');
    expect(target('openrouter/deepseek/deepseek-v4-pro-0813', OR, [kimi])).toMatchObject({ ok: true, value: { model: 'openrouter/deepseek/deepseek-v4-pro-0813', via: 'same-author' } });
    expect(target('openrouter/deepseek/deepseek-v4.1-flash-1017', OR, [kimi])).toMatchObject({ ok: true, value: { author: 'deepseek', via: 'same-author' } });
  });

  it('a source the gateway worker cannot execute moves to the selected cell across authors', () => {
    const deepseek = openWeightTargetCell('deepseek-v4-pro-0813', 'team-openrouter');
    expect(target('openrouter/moonshotai/kimi-k3.1-pro', OR, [deepseek], { inventoryModels: ['openrouter/deepseek/deepseek-v4-pro-0813'] })).toMatchObject({
      ok: true,
      value: { author: 'deepseek', model: 'openrouter/deepseek/deepseek-v4-pro-0813', via: 'role-cell' },
    });
    expect(target('openrouter/moonshotai/kimi-k3.1-pro', OR, [deepseek], { inventoryModels: ['openrouter/deepseek/deepseek-v4-pro-0813', 'openrouter/moonshotai/kimi-k3.1-pro'] })).toMatchObject({
      ok: true,
      value: { author: 'moonshotai', model: 'openrouter/moonshotai/kimi-k3.1-pro', via: 'same-author' },
    });
    // The same-author guard still applies after falling through: GPT-OSS 20B does not become the selected GPT-OSS 120B cell.
    const oss = openWeightTargetCell('gpt-oss-120b', 'team-openrouter');
    expect(target('openrouter/openai/gpt-oss-20b', OR, [{ ...oss, role: 'economical' }], { inventoryModels: [oss.model] })).toMatchObject({ ok: false, reason: 'missing-target-metadata' });
  });
});

describe('GPT-OSS family-change rules', () => {
  const gptOss = openWeightTargetCell('gpt-oss-120b', 'team-openrouter');
  const rule = { id: 'sol-to-gpt-oss', target: { runner: 'opencode' as const, author: 'openai', servingProvider: 'openrouter', endpointPolicy: 'team-openrouter', model: 'openrouter/openai/gpt-oss-120b' } };

  it('GPT-6.2 Sol cannot become GPT-OSS through a role cell alone', () => {
    const r = target('gpt-6.2-sol', OR, [gptOss], { inventoryModels: ['openrouter/openai/gpt-oss-120b'] });
    expect(r).toMatchObject({ ok: false, reason: 'missing-target-metadata', detail: expect.stringMatching(/changes openai model family; it needs an exact rule/) });
  });

  it('GPT-OSS cannot become a Codex cell without an exact rule, but maps back to Claude across authors', () => {
    expect(target('openrouter/openai/gpt-oss-120b', CODEX)).toMatchObject({ ok: false, reason: 'missing-target-metadata' });
    expect(target('openrouter/openai/gpt-oss-20b', CODEX)).toMatchObject({ ok: false, reason: 'missing-target-metadata' });
    expect(target('openrouter/openai/gpt-oss-120b', CLAUDE)).toMatchObject({ ok: true, value: { model: 'claude-sonnet-5-5', via: 'role-cell' } });
    expect(target('openrouter/openai/gpt-oss-20b', CLAUDE)).toMatchObject({ ok: true, value: { model: 'claude-haiku-5-5' } });
  });

  it('an exact family-change rule authorizes it', () => {
    expect(target('gpt-6.2-sol', OR, [gptOss], { rule })).toMatchObject({ ok: true, value: { model: 'openrouter/openai/gpt-oss-120b', via: 'rule', ruleId: 'sol-to-gpt-oss' } });
  });

  it('a non-OpenAI source can select the GPT-OSS cell across authors', () => {
    expect(target('sonnet', OR, [gptOss])).toMatchObject({ ok: true, value: { model: 'openrouter/openai/gpt-oss-120b', author: 'openai', via: 'role-cell' } });
  });
});

describe('explicit candidate selection on OpenCode routes', () => {
  it('a selected MiniMax cell binds a Sonnet task', () => {
    const minimax = openWeightTargetCell('minimax-m3.1-flash', 'team-openrouter');
    expect(target('claude-sonnet-5-5', OR, [minimax])).toMatchObject({ ok: true, value: { author: 'minimax', model: 'openrouter/minimax/minimax-m3.1-flash', via: 'role-cell' } });
  });

  it('two candidates in the inventory with nothing selected are ambiguous, never ranked', () => {
    const r = roleCell('general', OR, [], ['openrouter/minimax/minimax-m3.1-flash', 'openrouter/deepseek/deepseek-v4.1-flash-1017']);
    expect(r).toMatchObject({ ok: false, reason: 'ambiguous-cell' });
    if (!r.ok) expect(r.candidates?.map((c) => c.id).sort()).toEqual(['deepseek-v4.1-flash-1017', 'minimax-m3.1-flash']);
    expect(target('sonnet', OR, [], { inventoryModels: ['openrouter/minimax/minimax-m3.1-flash', 'openrouter/deepseek/deepseek-v4.1-flash-1017'] })).toMatchObject({ ok: false, reason: 'ambiguous-cell' });
  });

  it('one candidate still needs a selection; the matrix lists the role candidates for preview', () => {
    expect(roleCell('general', OR, [], ['openrouter/minimax/minimax-m3.1-flash'])).toMatchObject({ ok: false, reason: 'missing-cell' });
    const all = roleCell('complex', OR, []);
    expect(all.ok).toBe(false);
    if (!all.ok) expect(all.candidates?.map((c) => c.model)).toEqual(['openrouter/moonshotai/kimi-k3.1-pro', 'openrouter/z-ai/glm-5.3', 'openrouter/deepseek/deepseek-v4-pro-0813']);
  });

  it('a cell selected for another route or role does not apply', () => {
    const elsewhere = openWeightTargetCell('minimax-m3.1-flash', 'other-openrouter');
    expect(roleCell('general', OR, [elsewhere])).toMatchObject({ ok: false });
    expect(roleCell('complex', OR, [openWeightTargetCell('minimax-m3.1-flash', 'team-openrouter')])).toMatchObject({ ok: false });
  });
});

describe('reverse mapping to Claude and Codex', () => {
  const ROLES: [string, string, string][] = DESIGN_TABLE.map(([role, , , sel]) => [sel, role === 'complex' ? 'claude-opus-5-5' : role === 'general' ? 'claude-sonnet-5-5' : 'claude-haiku-5-5', role === 'complex' ? 'gpt-6.2-astra' : role === 'general' ? 'gpt-6.2-sol' : 'gpt-6-luna']);
  it.each(ROLES)('%s → %s / %s', (sel, claude, codex) => {
    expect(target(sel, CLAUDE)).toMatchObject({ ok: true, value: { model: claude } });
    if (sel.includes('/openai/')) expect(target(sel, CODEX)).toMatchObject({ ok: false, reason: 'missing-target-metadata' });
    else expect(target(sel, CODEX)).toMatchObject({ ok: true, value: { model: codex } });
  });

  it('DeepSeek V4.1 Flash 1017 at high maps to GPT-6.2 Sol at high', () => {
    expect(target('openrouter/deepseek/deepseek-v4.1-flash-1017', CODEX)).toMatchObject({ ok: true, value: { model: 'gpt-6.2-sol' } });
    const sol = referenceTargetCell('general', 'codex');
    expect(mapEffort('high', { ...sol, effortControl: sol.effortControl! }, { allowLossyEffort: false })).toMatchObject({ ok: true, effective: 'high', action: 'preserve', loss: null });
  });
});

describe('effort classes and remaps', () => {
  const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const cellTarget = (c: TargetCell): EffortTarget => ({ runner: c.runner, author: c.author, model: c.model, effortControl: c.effortControl! });
  const ow = (id: string): EffortTarget => cellTarget(openWeightTargetCell(id, 'team-openrouter'));

  /** Without rules or loss, exactly the declared levels bind. */
  const PRESERVED: [string, Effort[]][] = [
    ['deepseek-v4.1-flash-1017', ['low', 'high', 'max']], // A
    ['minimax-m3.1-flash', ['low', 'medium', 'high', 'xhigh', 'max']], // B
    ['gpt-oss-120b', ['low', 'medium', 'high']], // C
    ['nemotron-3-super-120b-a12b', ['low', 'medium']], // D
    ['qwen3-coder-next', []], // E
  ];
  it.each(PRESERVED)('%s preserves exactly %j and refuses the rest even with loss allowed', (id, levels) => {
    for (const e of EFFORTS) {
      const r = mapEffort(e, ow(id), { allowLossyEffort: true });
      if (levels.includes(e)) expect(r, e).toMatchObject({ ok: true, effective: e, action: 'preserve' });
      else expect(r, e).toMatchObject({ ok: false, reason: 'unsupported-effort' });
    }
  });

  it('every reference cell preserves its ladder; Astra and Sol keep ultra', () => {
    for (const role of ['complex', 'general', 'economical'] as const) {
      for (const e of EFFORTS.slice(0, 5)) {
        expect(mapEffort(e, cellTarget(referenceTargetCell(role, 'claude-code')), { allowLossyEffort: false })).toMatchObject({ ok: true, effective: e });
        expect(mapEffort(e, cellTarget(referenceTargetCell(role, 'codex')), { allowLossyEffort: false })).toMatchObject({ ok: true, effective: e });
      }
    }
    expect(mapEffort('ultra', cellTarget(referenceTargetCell('complex', 'codex')), { allowLossyEffort: false })).toMatchObject({ ok: true, effective: 'ultra', action: 'preserve' });
    expect(mapEffort('ultra', cellTarget(referenceTargetCell('general', 'codex')), { allowLossyEffort: false })).toMatchObject({ ok: true, effective: 'ultra' });
  });

  it('ultra loss: Luna, Claude, and OpenCode-Anthropic need allowLossyEffort for the bundled ultra → max rule', () => {
    const targets = [cellTarget(referenceTargetCell('economical', 'codex')), cellTarget(referenceTargetCell('complex', 'claude-code')), cellTarget(opencodeAnthropicTargetCell('complex', 'anthropic-direct'))];
    for (const t of targets) {
      expect(mapEffort('ultra', t, { allowLossyEffort: false }), t.model).toMatchObject({ ok: false, reason: 'lossy-effort-disallowed', detail: expect.stringContaining(CODING_V1_ULTRA_TO_MAX_RULE) });
      expect(mapEffort('ultra', t, { allowLossyEffort: true }), t.model).toEqual({
        ok: true,
        effective: 'max',
        action: 'remap',
        ruleId: CODING_V1_ULTRA_TO_MAX_RULE,
        loss: { requested: 'ultra', effective: 'max', direction: 'down' },
      });
    }
  });

  it('open-weight ultra → max is never automatic, even on class B with loss allowed', () => {
    const r = mapEffort('ultra', ow('minimax-m3.1-flash'), { allowLossyEffort: true });
    expect(r).toMatchObject({ ok: false, reason: 'unsupported-effort', detail: expect.stringMatching(/exact ultra → max rule/) });
    expect(mapEffort('ultra', ow('minimax-m3.1-flash'), { allowLossyEffort: true, rule: { id: 'r', effort: 'max' } })).toMatchObject({ ok: true, effective: 'max', loss: { direction: 'down' } });
  });

  it('upward remap: DeepSeek medium → high needs an exact rule and loss', () => {
    const t = ow('deepseek-v4.1-flash-1017');
    expect(mapEffort('medium', t, { allowLossyEffort: true })).toMatchObject({ ok: false, reason: 'unsupported-effort' });
    const rule = { id: 'sonnet-medium-to-deepseek-high', effort: 'high' as const };
    expect(mapEffort('medium', t, { allowLossyEffort: false, rule })).toMatchObject({ ok: false, reason: 'lossy-effort-disallowed' });
    expect(mapEffort('medium', t, { allowLossyEffort: true, rule })).toEqual({ ok: true, effective: 'high', action: 'remap', ruleId: rule.id, loss: { requested: 'medium', effective: 'high', direction: 'up' } });
  });

  it('downward remaps: GPT-OSS max → high and Nemotron high → medium', () => {
    expect(mapEffort('max', ow('gpt-oss-120b'), { allowLossyEffort: true })).toMatchObject({ ok: false, reason: 'unsupported-effort', detail: expect.stringMatching(/max → high/) });
    expect(mapEffort('max', ow('gpt-oss-120b'), { allowLossyEffort: true, rule: { id: 'oss-cap', effort: 'high' } })).toMatchObject({ ok: true, effective: 'high', loss: { direction: 'down' } });
    expect(mapEffort('high', ow('nemotron-3-super-120b-a12b'), { allowLossyEffort: true, rule: { id: 'nemo', effort: 'medium' } })).toMatchObject({ ok: true, effective: 'medium', loss: { direction: 'down' } });
  });

  it('a rule cannot remap to an undeclared level', () => {
    expect(mapEffort('medium', ow('deepseek-v4.1-flash-1017'), { allowLossyEffort: true, rule: { id: 'bad', effort: 'xhigh' } })).toMatchObject({ ok: false, reason: 'unsupported-effort' });
  });

  it('class E binds only through an exact omission rule, loss, and negotiated support', () => {
    const qwen = ow('qwen3-coder-next');
    const omit = { id: 'haiku-high-omit-qwen', effortAction: 'omit' as const };
    expect(mapEffort('high', qwen, { allowLossyEffort: true, omissionSupported: true })).toMatchObject({ ok: false, reason: 'unsupported-effort' });
    expect(mapEffort('high', qwen, { allowLossyEffort: false, rule: omit, omissionSupported: true })).toMatchObject({ ok: false, reason: 'lossy-effort-disallowed' });
    expect(mapEffort('high', qwen, { allowLossyEffort: true, rule: omit })).toMatchObject({ ok: false, reason: 'omission-unsupported' });
    expect(mapEffort('high', qwen, { allowLossyEffort: true, rule: omit, omissionSupported: true })).toEqual({
      ok: true,
      effective: null,
      action: 'omit',
      ruleId: omit.id,
      loss: { requested: 'high', effective: null, direction: 'omitted' },
    });
    expect(mapEffort('high', ow('minimax-m3.1-flash'), { allowLossyEffort: true, rule: omit, omissionSupported: true })).toMatchObject({ ok: false, reason: 'unsupported-effort' });
  });

  it('toggle and budget controls are not levels', () => {
    for (const kind of ['toggle', 'budget'] as const)
      expect(mapEffort('low', { runner: 'opencode', author: 'x', model: 'openrouter/x/y', effortControl: { kind } }, { allowLossyEffort: true })).toMatchObject({ ok: false, reason: 'unsupported-effort', detail: expect.stringMatching(/adapter mapping/) });
  });

  it('a level the runner rejects never binds, whatever the cell declares', () => {
    expect(mapEffort('ultra', { runner: 'opencode', author: 'anthropic', model: 'anthropic/claude-opus-5-5', effortControl: { kind: 'levels', levels: ['max', 'ultra'] } }, { allowLossyEffort: false })).toMatchObject({ ok: false });
  });
});

// Task 1.4 of provider-profile-equivalence: nested safe OpenCode model identifiers.
// See openspec/changes/provider-profile-equivalence/specs/model-selection "Model shape per kind" and
// specs/graph-import "Import preserves the provider request".
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, defaultConfig } from '../../src/config.js';
import { parseGraph } from '../../src/graph/load.js';
import { priceFor } from '../../src/health/budgets.js';
import { mapIssues } from '../../src/import/mapping.js';
import { CODING_V1_OPEN_WEIGHT } from '../../src/runner/coding-v1.js';
import { composeOpenCodeCommand } from '../../src/runner/opencode.js';
import { isRouteModelId, isTargetModelFor } from '../../src/runner/equivalence.js';
import { anyModelSchema, isAnyModelName, isModelName, isModelNameFor, modelSchemaFor, OPENCODE_MODEL_PATTERN, splitOpencodeModel } from '../../src/runner/selection.js';
import { makeHarness, type Harness } from '../loop/harness.js';
import { foldRunnerArgs, parseOverridePatch, parseSetFlags, reportOf, resolveLayers } from '../../src/runs/resolve.js';

const OPENROUTER = 'openrouter/deepseek/deepseek-v4.1-flash-1017';

/** Valid nested and one-slash selectors, including every coding-v1 OpenRouter cell. */
const VALID = ['opencode/a/b', OPENROUTER, 'openrouter/z-ai/glm-5.3', 'openrouter/qwen/qwen3-coder-30b-a3b-instruct', 'openrouter/qwen/qwen4-max:free', 'a/b/c/d', 'opencode/big-pickle', 'ollama/qwen3.6:35b-mlx', 'anthropic/claude-opus-5-5'];

/** Each unsafe class the spec names, plus the one-slash refusals that must not change. */
const UNSAFE: Array<[string, string]> = [
  ['empty segment', 'openrouter//model'],
  ['empty trailing segment', 'openrouter/deepseek/'],
  ['empty leading segment', '/openrouter/deepseek/m'],
  ['traversal segment', 'openrouter/../model'],
  ['current-dir segment', 'openrouter/./model'],
  ['traversal last', 'openrouter/deepseek/..'],
  ['inline hash variant', 'openrouter/deepseek/deepseek-v4.1-flash-1017#high'],
  ['hash segment', 'openrouter/deepseek/#high'],
  ['space', 'openrouter/deepseek/deepseek v4'],
  ['tab', 'openrouter/deepseek/\tm'],
  ['newline', 'openrouter/deepseek/m\nrm'],
  ['semicolon', 'openrouter/deepseek/m;rm -rf /'],
  ['command substitution', 'openrouter/$(id)/m'],
  ['backtick', 'openrouter/`id`/m'],
  ['pipe', 'openrouter/a|b/m'],
  ['ampersand', 'openrouter/a/m&&x'],
  ['quote', "openrouter/a/m'"],
  ['redirect', 'openrouter/a/m>out'],
  ['backslash', 'openrouter\\a/m'],
  ['segment starting with hyphen', 'openrouter/-a/m'],
  ['no slash', 'big-pickle'],
  ['empty', ''],
  ['one-slash hyphen start', 'a/-b'],
];

describe('the OpenCode shape takes nested safe segments', () => {
  it('accepts valid nested and one-slash selectors for opencode and for an unknown kind', () => {
    for (const ok of VALID) {
      expect(isModelNameFor('opencode', ok), ok).toBe(true);
      expect(isAnyModelName(ok), ok).toBe(true);
      expect(modelSchemaFor('opencode').safeParse(ok).success, ok).toBe(true);
    }
  });

  it('accepts every coding-v1 OpenRouter selector', () => {
    expect(CODING_V1_OPEN_WEIGHT).toHaveLength(12);
    for (const c of CODING_V1_OPEN_WEIGHT) {
      expect(isModelNameFor('opencode', c.selector), c.selector).toBe(true);
      expect(splitOpencodeModel(c.selector)).toEqual({ provider: 'openrouter', model: c.apiId });
    }
  });

  it.each(UNSAFE)('refuses %s', (_name, bad) => {
    expect(isModelNameFor('opencode', bad)).toBe(false);
    expect(modelSchemaFor('opencode').safeParse(bad).success).toBe(false);
    // A flat name stays valid for the other kinds; every other unsafe value fails any kind.
    if (bad !== 'big-pickle') {
      expect(isAnyModelName(bad)).toBe(false);
      expect(anyModelSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('splits the serving provider at the first slash and keeps the model ID whole', () => {
    expect(splitOpencodeModel(OPENROUTER)).toEqual({ provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1017' });
    expect(splitOpencodeModel('opencode/a/b')).toEqual({ provider: 'opencode', model: 'a/b' });
    expect(splitOpencodeModel('opencode/big-pickle')).toEqual({ provider: 'opencode', model: 'big-pickle' });
    expect(splitOpencodeModel('openrouter/../model')).toBeUndefined();
    expect(splitOpencodeModel('big-pickle')).toBeUndefined();
  });

  it('leaves the Claude Code and Codex shapes unchanged', () => {
    for (const kind of ['claude-code', 'codex'] as const) {
      for (const ok of ['claude-opus-5-5', 'gpt-6-astra', 'a.b:c_d-e']) expect(isModelNameFor(kind, ok)).toBe(true);
      for (const bad of [...VALID, 'opus; rm -rf /', '-x', '', 'm#high']) expect(isModelNameFor(kind, bad), bad).toBe(false);
    }
    expect(isModelName(OPENROUTER)).toBe(false);
  });

  it('inventory and policy data take exactly the selection shape', () => {
    for (const s of [...VALID, ...UNSAFE.map(([, b]) => b)]) {
      expect(isRouteModelId(s), s).toBe(OPENCODE_MODEL_PATTERN.test(s));
      expect(isTargetModelFor('opencode', s), s).toBe(isModelNameFor('opencode', s));
    }
  });
});

describe('graph and import', () => {
  it('a graph node keeps a nested selector whole, with or without runner opencode, and refuses it under another runner', () => {
    expect(parseGraph(`nodes:\n  - { id: A, deps: [], model: ${OPENROUTER} }`).nodes.get('A')?.payload).toEqual({ model: OPENROUTER });
    expect(parseGraph(`nodes:\n  - { id: A, deps: [], runner: opencode, model: ${OPENROUTER}, effort: high }`).nodes.get('A')?.payload).toEqual({ runner: 'opencode', model: OPENROUTER, effort: 'high' });
    expect(() => parseGraph(`nodes:\n  - { id: C, deps: [], runner: codex, model: ${OPENROUTER} }`)).toThrow(/C[\s\S]*model.*not a model for codex/);
    expect(() => parseGraph(`nodes:\n  - { id: C, deps: [], runner: claude-code, model: ${OPENROUTER} }`)).toThrow(/model.*not a model for claude-code/);
  });

  it.each(UNSAFE.filter(([, b]) => b !== ''))('a graph node refuses an unsafe selector naming the node and model: %s', (_name, bad) => {
    const graph = `nodes:\n  - { id: U, deps: [], runner: opencode, model: ${JSON.stringify(bad)} }`;
    expect(() => parseGraph(graph)).toThrow(/U[\s\S]*model/);
  });

  it('import retains the OpenRouter selector whole and ignores unsafe labels without normalizing them', () => {
    const task = (id: string, labels: string[]) => ({ id, parent: 'E', state: 'open', description: 'd\n\n## Acceptance criteria\n- x', blockedBy: [], labels });
    const unsafe = ['openrouter//model', 'openrouter/../model', 'openrouter/deepseek/m#high', 'openrouter/deepseek/m;rm', 'openrouter/deepseek/a b'];
    const r = mapIssues({
      root: 'E',
      issues: [
        { id: 'E', title: 'epic', state: 'open', blockedBy: [] },
        task('A', ['runner:opencode', `model:${OPENROUTER}`, 'effort:high']),
        task('B', [`model:${OPENROUTER}`]),
        task('C', ['runner:codex', `model:${OPENROUTER}`]),
        ...unsafe.map((m, i) => task(`U${i}`, ['runner:opencode', `model:${m}`])),
      ],
    });
    const nodes = parseGraph(r.content).nodes;
    expect(nodes.get('A')?.payload).toMatchObject({ runner: 'opencode', model: OPENROUTER, effort: 'high' });
    expect(nodes.get('A')?.payload['labels']).toEqual(['runner:opencode', `model:${OPENROUTER}`, 'effort:high']);
    expect(nodes.get('B')?.payload).toMatchObject({ model: OPENROUTER });
    expect(nodes.get('C')?.payload).not.toHaveProperty('model');
    unsafe.forEach((_, i) => expect(nodes.get(`U${i}`)?.payload).not.toHaveProperty('model'));
    expect(r.summary.ignoredLabels).toEqual([{ id: 'C', label: `model:${OPENROUTER}` }, ...unsafe.map((m, i) => ({ id: `U${i}`, label: `model:${m}` }))]);
  });
});

describe('configuration surfaces and price keys', () => {
  const price = { inputPerMTok: 1, outputPerMTok: 2 };

  it('the file takes a nested runner.opencode.model and price key, and refuses unsafe ones', () => {
    const c = configSchema.parse({ runner: { opencode: { model: OPENROUTER } }, budgets: { prices: { [OPENROUTER]: price } } });
    expect(c.runner.opencode.model).toBe(OPENROUTER);
    expect(priceFor(c, OPENROUTER)).toEqual(price);
    expect(priceFor(c, 'deepseek/deepseek-v4.1-flash-1017')).toBeUndefined();
    for (const [, bad] of UNSAFE) {
      expect(configSchema.safeParse({ runner: { opencode: { model: bad } } }).success, bad).toBe(false);
      if (bad !== 'big-pickle') expect(configSchema.safeParse({ budgets: { prices: { [bad]: price } } }).success, bad).toBe(false);
    }
    expect(configSchema.safeParse({ runner: { claude: { model: OPENROUTER } } }).success).toBe(false);
    expect(configSchema.safeParse({ runner: { codex: { model: OPENROUTER } } }).success).toBe(false);
  });

  it('daemon and orchestrator-ctl --set take a nested selector and bind a flat one only to opencode', () => {
    expect(parseSetFlags([`opencode.model=${OPENROUTER}`])).toEqual({ opencode: { model: OPENROUTER } });
    expect(parseSetFlags([`model=${OPENROUTER}`], 'opencode')).toEqual({ opencode: { model: OPENROUTER } });
    expect(() => parseSetFlags([`model=${OPENROUTER}`], 'claude-code')).toThrow(/^--set model/);
    expect(() => parseSetFlags([`codex.model=${OPENROUTER}`])).toThrow(/^--set codex\.model/);
    expect(() => parseSetFlags(['opencode.model=openrouter/../model'])).toThrow(/^--set opencode\.model/);
    expect(() => parseSetFlags(['opencode.model=openrouter/deepseek/m#high'])).toThrow(/^--set opencode\.model/);
    const r = resolveLayers({ base: defaultConfig() }, parseSetFlags(['runnerKind=opencode', `model=${OPENROUTER}`]));
    expect(r.config.runner.opencode.model).toBe(OPENROUTER);
  });

  it('the HTTP route and MCP configure take a nested selector, and refuse it for another kind or when unsafe', () => {
    expect(parseOverridePatch({ model: OPENROUTER }, 'opencode')).toEqual({ ok: true, patch: { opencode: { model: OPENROUTER } } });
    expect(parseOverridePatch({ opencode: { model: OPENROUTER } }, 'claude-code')).toEqual({ ok: true, patch: { opencode: { model: OPENROUTER } } });
    expect(parseOverridePatch({ runnerKind: 'claude-code', model: OPENROUTER })).toMatchObject({ ok: false, key: 'model' });
    expect(parseOverridePatch({ codex: { model: OPENROUTER } })).toMatchObject({ ok: false, key: 'codex.model' });
    for (const bad of ['openrouter//model', 'openrouter/../model', 'openrouter/deepseek/m#high', 'openrouter/a b/m', 'openrouter/$(id)/m']) {
      expect(parseOverridePatch({ opencode: { model: bad } }), bad).toMatchObject({ ok: false, key: 'opencode.model' });
      expect(parseOverridePatch({ model: bad }, 'opencode'), bad).toMatchObject({ ok: false, key: 'model' });
    }
    // MCP configure/start fold their arguments into the same patch.
    expect(parseOverridePatch(foldRunnerArgs({ opencode: { model: OPENROUTER }, dataDir: 'launch' }, 'claude-code'))).toEqual({ ok: true, patch: { opencode: { model: OPENROUTER, dataDir: 'launch' } } });
  });

  it('an unbound flat nested selector still follows runner-kind binding', () => {
    expect(reportOf(resolveLayers({ base: defaultConfig() }, { model: OPENROUTER }), 1).config.model).toEqual({ value: 'claude-opus-5-5', source: 'default', applied: true });
    expect(resolveLayers({ base: defaultConfig() }, { runnerKind: 'opencode', model: OPENROUTER }).config.runner.opencode.model).toBe(OPENROUTER);
  });
});

describe('launch preparation and command composition', () => {
  const open: Harness[] = [];
  afterEach(() => {
    for (const h of open.splice(0)) h.cleanup();
  });

  it('prepares a runner: opencode task with its nested selector whole, and gives a claude-code task its own default', async () => {
    const graph = `nodes:\n  - { id: O, deps: [], description: d, acceptanceCriteria: [a], runner: opencode, model: ${OPENROUTER}, effort: high }\n  - { id: P, deps: [], description: d, acceptanceCriteria: [a], model: ${OPENROUTER} }`;
    const h = makeHarness({ graph });
    open.push(h);
    await h.orch.tick();
    expect(h.launchOf('O')).toMatchObject({ runner: 'opencode', model: OPENROUTER, effort: 'high' });
    expect(h.launchOf('P')).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5' });
  });

  it('puts the nested selector into the opencode command whole, as one shell word', () => {
    const cmd = composeOpenCodeCommand({ worktree: '/w', launchId: 'L1', taskId: 'T1', model: OPENROUTER, effort: 'high' }, { settings: { pure: true } });
    expect(cmd).toContain(` ${OPENROUTER}`);
    expect(cmd).not.toMatch(/deepseek-v4\.1-flash-1017#/);
  });
});

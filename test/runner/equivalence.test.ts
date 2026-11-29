import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  contentDigest,
  defaultProfileEquivalence,
  isMutableModelId,
  isRouteModelId,
  parseExecutionProfile,
  parseProfileEquivalencePolicy,
  profileEquivalencePolicySchema,
} from '../../src/runner/equivalence.js';

// See openspec/changes/provider-profile-equivalence task 1.1, design §2–§4 and specs/model-selection "Profile equivalence policy".

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const fixture = (name: string): Json => JSON.parse(readFileSync(new URL(`../fixtures/equivalence/${name}`, import.meta.url), 'utf8'));
const policy = (): Json => fixture('policy.json');
const profile = (): Json => fixture('execution-profile.json');

/** Parse a mutated copy of the policy fixture and return its issues (empty when it parses). */
function policyIssues(mutate: (p: Json) => void): { path: string; message: string }[] {
  const p = policy();
  mutate(p);
  const r = parseProfileEquivalencePolicy(p);
  return r.ok ? [] : r.issues;
}

function profileIssues(mutate: (p: Json) => void): { path: string; message: string }[] {
  const p = profile();
  mutate(p);
  const r = parseExecutionProfile(p);
  return r.ok ? [] : r.issues;
}

/** Expect a refusal naming `path` with a message matching `message`. */
function expectIssue(issues: { path: string; message: string }[], path: string, message: RegExp): void {
  expect(issues, JSON.stringify(issues)).toContainEqual({ path, message: expect.stringMatching(message) });
}

describe('profile equivalence policy defaults', () => {
  it('an absent policy is mode off with no targets and lossy effort refused', () => {
    const r = parseProfileEquivalencePolicy(undefined);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.policy).toEqual(defaultProfileEquivalence());
    expect(r.value.policy).toMatchObject({ version: 1, mode: 'off', matrix: 'coding-v1', allowLossyEffort: false, allowedTargets: [], rules: [] });
    expect(r.value.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('accepts the fixture policy with separate author, serving provider, endpoint policy, and deployment identity', () => {
    const r = parseProfileEquivalencePolicy(policy());
    expect(r.ok, r.ok ? '' : JSON.stringify(r.issues)).toBe(true);
    if (!r.ok) return;
    const local = r.value.policy.targets.find((t) => t.id === 'general-local');
    expect(local).toMatchObject({ author: 'qwen', servingProvider: 'ollama', endpointPolicy: 'workstation', deployment: { checkpointRevision: 'abc123', quantization: 'q4_K_M', runtime: 'ollama-0.9' } });
    const gateway = r.value.policy.endpointPolicies.find((e) => e.id === 'team-openrouter');
    expect(gateway).toMatchObject({ route: 'gateway', fallback: 'none', requireParameters: true, localOnly: false });
    expect(r.value.policy.rules[0]?.target.effortAction).toBe('set');
  });

  it('refuses unknown fields and modes, naming the field', () => {
    expectIssue(policyIssues((p) => (p.mode = 'mixed-equivalent')), 'mode', /./);
    expect(policyIssues((p) => (p.bogus = true)).length).toBeGreaterThan(0);
    expect(policyIssues((p) => (p.version = 2)).map((i) => i.path)).toContain('version');
  });

  it('is embeddable: the schema reports every issue rather than a partial value', () => {
    const p = policy();
    p.aliases.push({ ...p.aliases[0], model: 'claude-opus-5-5' });
    p.rules.push({ ...p.rules[0] });
    const r = profileEquivalencePolicySchema.safeParse(p);
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.issues.length).toBeGreaterThanOrEqual(2);
  });
});

describe('the digest', () => {
  it('ignores key order and changes with content', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[1,{"y":2,"z":1}]},"b":1}');
    const a = parseProfileEquivalencePolicy(policy());
    const reordered = Object.fromEntries(Object.entries(policy()).reverse());
    const b = parseProfileEquivalencePolicy(reordered);
    const c = parseProfileEquivalencePolicy({ ...policy(), allowLossyEffort: true });
    expect(a.ok && b.ok && c.ok).toBe(true);
    if (!a.ok || !b.ok || !c.ok) return;
    expect(a.value.digest).toBe(b.value.digest);
    expect(c.value.digest).not.toBe(a.value.digest);
    expect(contentDigest({ x: 1, y: 2 })).toBe(contentDigest({ y: 2, x: 1 }));
  });
});

describe('ambiguous cells', () => {
  it('refuses two selected cells for one role on one route', () => {
    const issues = policyIssues((p) =>
      p.targets.push({ id: 'general-openrouter-deepseek', role: 'general', runner: 'opencode', author: 'deepseek', servingProvider: 'openrouter', endpointPolicy: 'team-openrouter', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017' }),
    );
    expectIssue(issues, 'targets.5', /ambiguous cell: general-openrouter and general-openrouter-deepseek/);
  });

  it('allows the same role on a different route', () => {
    expect(policyIssues(() => undefined)).toEqual([]);
  });

  it('refuses a duplicate cell id', () => {
    expectIssue(policyIssues((p) => p.targets.push({ ...p.targets[2], id: 'general-codex', role: 'economical' })), 'targets.5.id', /duplicate target cell general-codex/);
  });
});

describe('duplicate aliases and rules', () => {
  it('refuses one alias for two canonical models, naming the alias', () => {
    const issues = policyIssues((p) => p.aliases.push({ alias: 'sonnet', author: 'anthropic', model: 'claude-sonnet-5', runner: 'claude-code' }));
    expectIssue(issues, 'aliases.4.alias', /duplicate alias sonnet/);
    expectIssue(issues, 'aliases.4.alias', /alias sonnet is ambiguous: anthropic\/claude-sonnet-5-5 and anthropic\/claude-sonnet-5/);
  });

  it('refuses an exact repeated alias entry', () => {
    expectIssue(policyIssues((p) => p.aliases.push({ ...p.aliases[1] })), 'aliases.4.alias', /duplicate alias sonnet/);
  });

  it('refuses a harness ID that names another canonical model', () => {
    const issues = policyIssues((p) => p.aliases.push({ alias: 'gpt-6.2-astra', author: 'openai', model: 'gpt-6.2-astra', runner: 'codex', harnessIds: { codex: 'gpt-6-astra' } }));
    expectIssue(issues, 'aliases.4.harnessIds.codex', /alias gpt-6-astra is ambiguous/);
  });

  it('refuses a rule id used twice and two rules for one source on one route', () => {
    expectIssue(policyIssues((p) => p.rules.push({ ...p.rules[1], source: { model: 'claude-opus-5-5' } })), 'rules.2.id', /duplicate rule haiku-high-omit-qwen/);
    const issues = policyIssues((p) => p.rules.push({ ...p.rules[0], id: 'again' }));
    expectIssue(issues, 'rules.2', /duplicate rule: sonnet-medium-to-deepseek-high and again/);
  });

  it('refuses aliases of one canonical model that disagree on source runner or role', () => {
    expectIssue(
      policyIssues((p) => p.aliases.push({ alias: 'sonnet-5-5', author: 'anthropic', model: 'claude-sonnet-5-5', runner: 'claude-code', role: 'economical' })),
      'aliases.4.role',
      /anthropic\/claude-sonnet-5-5 is ambiguous: alias claude-sonnet-5-5 names role general, alias sonnet-5-5 names economical/,
    );
    expectIssue(
      policyIssues((p) => p.aliases.push({ alias: 'anthropic/claude-sonnet-5-5-x', author: 'anthropic', model: 'claude-sonnet-5-5', runner: 'opencode', role: 'general' })),
      'aliases.4.runner',
      /names source runner claude-code, alias anthropic\/claude-sonnet-5-5-x names opencode/,
    );
  });

  it('judges duplicate rules on the canonical source, so an alias and its model collide', () => {
    const issues = policyIssues((p) => p.rules.push({ ...p.rules[0], id: 'via-alias', source: { ...p.rules[0].source, model: 'sonnet' } }));
    expectIssue(issues, 'rules.2', /duplicate rule: sonnet-medium-to-deepseek-high and via-alias/);
  });

  it('lets rules that differ only in specificity coexist', () => {
    expect(policyIssues((p) => p.rules.push({ ...p.rules[0], id: 'any-runner', source: { model: 'claude-sonnet-5-5', effort: 'medium' } }))).toEqual([]);
  });

  it('refuses a duplicate allowed target and endpoint policy', () => {
    expectIssue(policyIssues((p) => p.allowedTargets.push({ ...p.allowedTargets[1] })), 'allowedTargets.6', /duplicate allowed target/);
    expectIssue(policyIssues((p) => p.endpointPolicies.push({ ...p.endpointPolicies[1] })), 'endpointPolicies.2.id', /duplicate endpoint policy workstation/);
  });
});

describe('unsupported controls', () => {
  it('refuses a level the target runner does not accept', () => {
    const issues = policyIssues((p) => (p.targets[1].effortControl = { kind: 'levels', levels: ['high', 'ultra'] }));
    expectIssue(issues, 'targets.1.effortControl.levels.1', /opencode does not accept effort ultra/);
    expectIssue(
      policyIssues((p) => p.rules.push({ id: 'to-claude-ultra', source: { model: 'gpt-6-astra' }, target: { runner: 'claude-code', author: 'anthropic', model: 'claude-opus-5-5', effort: 'ultra' } })),
      'rules.2.target.effort',
      /claude-code does not accept effort ultra/,
    );
  });

  it('refuses a preserved source level the target runner rejects, with no cell selected', () => {
    const issues = policyIssues((p) => p.rules.push({ id: 'astra-ultra-to-opus', source: { model: 'gpt-6-astra', effort: 'ultra' }, target: { runner: 'claude-code', author: 'anthropic', model: 'claude-opus-5-5' } }));
    expectIssue(issues, 'rules.2.target.effort', /claude-code does not accept effort ultra preserved from the source/);
  });

  it('refuses a rule effort the selected cell does not declare', () => {
    const issues = policyIssues((p) => (p.rules[0].target.effort = 'medium'));
    expectIssue(issues, 'rules.0.target.effort', /declares no medium level/);
  });

  it('refuses a preserved source level the cell lacks', () => {
    const issues = policyIssues((p) => delete p.rules[0].target.effort);
    expectIssue(issues, 'rules.0.target.effort', /declares no medium level/);
  });

  it('refuses a named level on an unadjustable target', () => {
    const issues = policyIssues((p) => {
      p.rules[1].target.effortAction = 'set';
      p.rules[1].target.effort = 'high';
    });
    expectIssue(issues, 'rules.1.target.effort', /unadjustable control, not named effort levels/);
  });

  it('refuses omission on a non-opencode runner, on an adjustable target, or with a level', () => {
    expectIssue(
      policyIssues((p) => p.rules.push({ id: 'omit-codex', source: { model: 'sonnet' }, target: { runner: 'codex', author: 'openai', model: 'gpt-6.2-sol', effortAction: 'omit' } })),
      'rules.2.target.effortAction',
      /only an opencode target can omit effort/,
    );
    expectIssue(
      policyIssues((p) => {
        p.rules[0].target.effortAction = 'omit';
        delete p.rules[0].target.effort;
      }),
      'rules.0.target.effortAction',
      /omits effort on a target with levels control/,
    );
    expectIssue(policyIssues((p) => (p.rules[1].target.effort = 'high')), 'rules.1.target.effort', /omits effort and cannot also set high/);
  });

  it('refuses reasoning-off, a repeated level, an empty ladder, and unknown required controls', () => {
    expect(policyIssues((p) => (p.targets[2].effortControl = { kind: 'levels', levels: ['none', 'high'] })).map((i) => i.path)).toContain('targets.2.effortControl.levels.0');
    expectIssue(policyIssues((p) => (p.targets[2].effortControl = { kind: 'levels', levels: ['high', 'high'] })), 'targets.2.effortControl.levels.1', /listed twice/);
    expect(policyIssues((p) => (p.targets[2].effortControl = { kind: 'levels', levels: [] })).map((i) => i.path)).toContain('targets.2.effortControl.levels');
    expect(policyIssues((p) => (p.endpointPolicies[0].requiredControls = ['vision'])).map((i) => i.path)).toContain('endpointPolicies.0.requiredControls.0');
  });

  it('treats a toggle or budget as metadata, not a level a rule can set', () => {
    const issues = policyIssues((p) => (p.targets[2].effortControl = { kind: 'toggle' }));
    expectIssue(issues, 'rules.0.target.effort', /toggle control, not named effort levels/);
  });
});

describe('malformed runner/route pairs', () => {
  it('refuses an opencode target without its serving provider or endpoint policy', () => {
    const issues = policyIssues((p) => {
      delete p.targets[1].servingProvider;
      delete p.targets[1].endpointPolicy;
    });
    expectIssue(issues, 'targets.1.servingProvider', /names its servingProvider/);
    expectIssue(issues, 'targets.1.endpointPolicy', /names its endpointPolicy/);
  });

  it('refuses a route on Claude Code or Codex, and the wrong author for them', () => {
    expectIssue(policyIssues((p) => (p.allowedTargets[1].servingProvider = 'openrouter')), 'allowedTargets.1.servingProvider', /codex has no serving route/);
    expectIssue(policyIssues((p) => (p.allowedTargets[0].provider = 'openai')), 'allowedTargets.0.provider', /claude-code executes anthropic models, not openai/);
    expectIssue(policyIssues((p) => (p.aliases[0].runner = 'codex')), 'aliases.0.runner', /codex executes openai models, not anthropic/);
    expectIssue(
      policyIssues((p) => (p.aliases[2].harnessIds = { 'claude-code': 'gpt-6-astra' })),
      'aliases.2.harnessIds.claude-code',
      /claude-code cannot run openai's gpt-6-astra/,
    );
  });

  it('refuses a gateway as author, in a target or an alias', () => {
    expectIssue(policyIssues((p) => (p.allowedTargets[2].provider = 'openrouter')), 'allowedTargets.2.provider', /openrouter is a serving gateway, never a model author/);
    expectIssue(policyIssues((p) => (p.aliases[3].author = 'openrouter')), 'aliases.3.author', /never a model author/);
  });

  it('refuses a dangling endpoint policy and one serving another provider', () => {
    expectIssue(policyIssues((p) => (p.allowedTargets[2].endpointPolicy = 'nowhere')), 'allowedTargets.2.endpointPolicy', /unknown endpoint policy nowhere/);
    expectIssue(policyIssues((p) => (p.allowedTargets[2].endpointPolicy = 'workstation')), 'allowedTargets.2.endpointPolicy', /serves ollama, not openrouter/);
  });

  it('refuses a model whose first segment is not its serving provider', () => {
    expectIssue(policyIssues((p) => (p.targets[1].model = 'minimax/minimax-m3.1-flash')), 'targets.1.model', /is not served by openrouter/);
  });

  it('refuses model shapes wrong for the runner and unsafe nested segments', () => {
    expectIssue(policyIssues((p) => (p.targets[0].model = 'openai/gpt-6.2-sol')), 'targets.0.model', /is not a codex model/);
    for (const bad of ['openrouter//model', 'openrouter/../model', 'openrouter/a b', 'openrouter/x;rm', 'openrouter/minimax/m#high', 'openrouter']) {
      expectIssue(policyIssues((p) => (p.targets[1].model = bad)), 'targets.1.model', /not an opencode provider\/model selector/);
    }
  });

  it('refuses mutable routing aliases as targets', () => {
    expectIssue(policyIssues((p) => (p.targets[1].model = 'openrouter/auto')), 'targets.1.model', /mutable routing alias/);
    expect(isMutableModelId('openrouter/minimax/latest')).toBe(true);
    expect(isMutableModelId('ollama/qwen3:latest')).toBe(true);
    expect(isMutableModelId('openrouter/minimax/minimax-m3.1-flash')).toBe(false);
  });

  it('refuses a selected cell or rule outside the allowed targets', () => {
    expectIssue(policyIssues((p) => p.allowedTargets.splice(3, 1)), 'targets.1', /not an allowed target/);
    expectIssue(policyIssues((p) => p.allowedTargets.splice(2, 1)), 'rules.0.target', /not an allowed target/);
  });

  it('pins deployment identity on local routes only', () => {
    expectIssue(policyIssues((p) => delete p.targets[4].deployment), 'targets.4.deployment', /local route names its checkpoint revision and runtime/);
    expectIssue(policyIssues((p) => (p.targets[1].deployment = { checkpointRevision: 'x', runtime: 'vllm' })), 'targets.1.deployment', /gateway route has no deployment identity/);
    expectIssue(policyIssues((p) => (p.targets[0].deployment = { checkpointRevision: 'x', runtime: 'vllm' })), 'targets.0.deployment', /only a local opencode route/);
  });

  it('constrains gateway and local endpoint policies', () => {
    expectIssue(policyIssues((p) => (p.endpointPolicies[0].endpoints = [])), 'endpointPolicies.0.endpoints', /nonempty endpoint allowlist/);
    expectIssue(policyIssues((p) => (p.endpointPolicies[0].requireParameters = false)), 'endpointPolicies.0.requireParameters', /must require parameter support/);
    expectIssue(policyIssues((p) => (p.endpointPolicies[0].localOnly = true)), 'endpointPolicies.0.localOnly', /cannot be local-only/);
    expectIssue(policyIssues((p) => (p.endpointPolicies[0].route = 'direct')), 'endpointPolicies.0.route', /openrouter is a gateway route/);
    expectIssue(policyIssues((p) => delete p.endpointPolicies[1].baseUrl), 'endpointPolicies.1.baseUrl', /pins its base URL/);
    expectIssue(policyIssues((p) => (p.endpointPolicies[1].fallback = 'within-allowlist')), 'endpointPolicies.1.fallback', /cannot fall back/);
  });
});

describe('route model IDs', () => {
  it('accepts nested OpenRouter selectors and refuses unsafe ones', () => {
    expect(isRouteModelId('openrouter/deepseek/deepseek-v4.1-flash-1017')).toBe(true);
    expect(isRouteModelId('ollama/qwen3.6:35b-mlx')).toBe(true);
    for (const bad of ['big-pickle', 'a//b', 'a/../b', 'a/./b', '/a', 'a/', 'a/b#high', 'a/b c', 'a/$(x)']) expect(isRouteModelId(bad), bad).toBe(false);
  });
});

describe('execution profiles', () => {
  it('accepts the fixture and computes a stable digest a client may send', () => {
    const r = parseExecutionProfile(profile());
    expect(r.ok, r.ok ? '' : JSON.stringify(r.issues)).toBe(true);
    if (!r.ok) return;
    expect(r.value.features.effortOmission).toBe(true);
    expect(r.value.inventory[0]).toMatchObject({ author: 'deepseek', servingProvider: 'openrouter', endpointPolicy: 'team-openrouter', tools: true });
    const again = parseExecutionProfile({ ...profile(), digest: r.value.digest });
    expect(again.ok && again.value.digest).toBe(r.value.digest);
    const wrong = parseExecutionProfile({ ...profile(), digest: `sha256:${'0'.repeat(64)}` });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expectIssue(wrong.issues, 'digest', /does not match/);
  });

  it('defaults omission support off', () => {
    const p = profile();
    delete p.features;
    const r = parseExecutionProfile(p);
    expect(r.ok && r.value.features.effortOmission).toBe(false);
  });

  it('refuses malformed runner/route pairs and mismatched entries', () => {
    expectIssue(profileIssues((p) => (p.inventory[0].runner = 'codex')), 'inventory.0.runner', /opencode worker cannot list a codex entry/);
    expectIssue(profileIssues((p) => delete p.inventory[0].endpointPolicyDigest), 'inventory.0.endpointPolicyDigest', /pins its endpoint policy digest/);
    expectIssue(profileIssues((p) => (p.inventory[1].author = 'openrouter')), 'inventory.1.author', /never a model author/);
    expectIssue(profileIssues((p) => (p.inventory[1].model = 'ollama/kimi')), 'inventory.1.model', /is not served by openrouter/);
    // Task 1.4: an inventory entry takes the same nested shape as every other surface.
    for (const bad of ['openrouter//model', 'openrouter/../model', 'openrouter/deepseek/deepseek-v4.1-flash-1017#high', 'openrouter/a b/m', 'openrouter/$(id)/m']) {
      expectIssue(profileIssues((p) => (p.inventory[0].model = bad)), 'inventory.0.model', /not an opencode provider\/model selector/);
    }
    const codex = { protocol: 1, runner: 'codex', inventory: [{ runner: 'codex', author: 'deepseek', model: 'gpt-6.2-sol', effortControl: { kind: 'levels', levels: ['high'] } }] };
    const r = parseExecutionProfile(codex);
    expect(r.ok).toBe(false);
    if (!r.ok) expectIssue(r.issues, 'inventory.0.author', /codex executes openai models, not deepseek/);
  });

  it('refuses duplicate entries, unsupported controls, and an empty inventory', () => {
    expectIssue(profileIssues((p) => p.inventory.push({ ...p.inventory[0] })), 'inventory.3.model', /duplicate inventory entry/);
    expectIssue(profileIssues((p) => (p.inventory[0].effortControl = { kind: 'levels', levels: ['ultra'] })), 'inventory.0.effortControl.levels.0', /does not accept effort ultra/);
    expect(profileIssues((p) => (p.inventory = [])).map((i) => i.path)).toContain('inventory');
    expect(profileIssues((p) => (p.protocol = 2)).map((i) => i.path)).toContain('protocol');
  });
});

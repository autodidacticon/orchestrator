import { afterEach, describe, expect, it, vi } from 'vitest';
import { refreshCatalog } from '../../src/runner/catalog.js';
import { CODING_V1_EFFORT_CLASSES, CODING_V1_OPEN_WEIGHT, codingV1Digest, openWeightTargetCell } from '../../src/runner/coding-v1.js';
import {
  checkRouteEligibility,
  checkServedBackend,
  endpointPolicyDigestOf,
  permitsFallback,
  remainingEndpoints,
  requiredEnforcement,
  routeDirective,
} from '../../src/runner/endpoint-policy.js';
import { profileEquivalenceConfigSchema } from '../../src/runner/equivalence-config.js';
import {
  endpointPolicySchema,
  inventoryEntrySchema,
  isLocalBaseUrl,
  parseExecutionProfile,
  parseProfileEquivalencePolicy,
  type EndpointPolicy,
  type ExecutionProfile,
  type ResolutionResult,
} from '../../src/runner/equivalence.js';
import { resolveProfile, type ProfileResolutionInput, type SourceDefault, type TaskSelectors } from '../../src/runner/resolve-profile.js';
import { DEFAULT_MODEL_BY_KIND, type RunnerKind } from '../../src/runner/selection.js';

// Task 2.5 of openspec/changes/provider-profile-equivalence: gateway and self-hosted endpoint policies. See design §2
// ("self-hosting"), §4 (`endpointPolicies`) and specs/model-selection "Gateway route constraints", "Self-hosted model
// identity" and "Catalog evidence and route accounting". Everything is offline; no gateway or model is called.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const OR = 'team-openrouter';
const OR_POLICY = { id: OR, route: 'gateway', servingProvider: 'openrouter', endpoints: ['deepinfra', 'together'] };
const LOCAL = 'workstation';
const LOCAL_POLICY = { id: LOCAL, route: 'local', servingProvider: 'vllm', baseUrl: 'http://127.0.0.1:8000/v1', localOnly: true };
const DEPLOYMENT = { checkpointRevision: 'a1b2c3d', quantization: 'fp8', runtime: 'vllm-0.12' };
const GATEWAY_ENFORCED = ['model-pin', 'provider-only', 'require-parameters', 'fallback-control'];
const LOCAL_ENFORCED = ['model-pin', 'base-url-pin'];
const BASE_ALLOWED = [
  { runner: 'claude-code', provider: 'anthropic' },
  { runner: 'codex', provider: 'openai' },
];
const orAllowed = (provider: string, endpointPolicy = OR) => ({ runner: 'opencode', provider, servingProvider: 'openrouter', endpointPolicy });
const localAllowed = (provider: string) => ({ runner: 'opencode', provider, servingProvider: 'vllm', endpointPolicy: LOCAL });

const ep = (p: Json): EndpointPolicy => endpointPolicySchema.parse(p);
const pd = (p: Json): string => endpointPolicyDigestOf(ep(p));
const A = CODING_V1_EFFORT_CLASSES.A.control;

const orEntry = (author: string, id: string, control: Json = A, extra: Json = {}) => ({
  runner: 'opencode',
  author,
  servingProvider: 'openrouter',
  endpointPolicy: OR,
  endpointPolicyDigest: pd(OR_POLICY),
  model: `openrouter/${author}/${id}`,
  effortControl: control,
  routeEnforcement: GATEWAY_ENFORCED,
  ...extra,
});
const localEntry = (extra: Json = {}) => ({
  runner: 'opencode',
  author: 'z-ai',
  servingProvider: 'vllm',
  endpointPolicy: LOCAL,
  endpointPolicyDigest: pd(LOCAL_POLICY),
  model: 'vllm/glm-5.3-flash',
  deployment: DEPLOYMENT,
  effortControl: { kind: 'levels', levels: ['low', 'medium'] },
  routeEnforcement: LOCAL_ENFORCED,
  ...extra,
});
const localCell = { id: 'economical-local', role: 'economical', runner: 'opencode', author: 'z-ai', servingProvider: 'vllm', endpointPolicy: LOCAL, model: 'vllm/glm-5.3-flash', deployment: DEPLOYMENT };

function policyOf(extra: Json): { policy: Json; digest: string } {
  const r = parseProfileEquivalencePolicy({ mode: 'pull-equivalent', allowedTargets: BASE_ALLOWED, ...extra });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
}
function refused(extra: Json): { path: string; message: string }[] {
  const r = parseProfileEquivalencePolicy({ mode: 'pull-equivalent', allowedTargets: BASE_ALLOWED, ...extra });
  if (r.ok) throw new Error('expected the policy to be refused');
  return r.issues;
}
function worker(inventory: Json[], features: Json = {}): ExecutionProfile {
  const r = parseExecutionProfile({ protocol: 1, runner: 'opencode', inventory, features });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
}
const DEFAULTS: Record<RunnerKind, SourceDefault> = {
  'claude-code': { model: DEFAULT_MODEL_BY_KIND['claude-code'], effort: 'medium', modelConfirmed: true, effortConfirmed: true },
  codex: { model: DEFAULT_MODEL_BY_KIND.codex, effort: 'medium', modelConfirmed: true, effortConfirmed: true },
  opencode: { model: DEFAULT_MODEL_BY_KIND.opencode, effort: 'medium', modelConfirmed: true, effortConfirmed: true },
  agy: { model: DEFAULT_MODEL_BY_KIND.agy, effort: 'medium', modelConfirmed: true, effortConfirmed: true },
};
function resolve(task: TaskSelectors, policy: Json, w: ExecutionProfile): ResolutionResult {
  const p = policyOf(policy);
  const input: ProfileResolutionInput = { mode: 'pull', policy: p.policy, policyDigest: p.digest, matrixDigest: codingV1Digest(), task, runKind: 'claude-code', defaults: DEFAULTS, worker: w };
  return resolveProfile(input);
}
const reasonOf = (r: ResolutionResult): string => (r.outcome === 'unavailable' ? r.reason : `bound:${r.outcome}`);

// A Sonnet task translated to DeepSeek V4.1 Flash on the team's OpenRouter policy.
const dsPolicy = { endpointPolicies: [OR_POLICY], allowedTargets: [...BASE_ALLOWED, orAllowed('deepseek')], targets: [openWeightTargetCell('deepseek-v4.1-flash-1017', OR)] };
const SONNET_HIGH = { model: 'sonnet', effort: 'high' };

describe('endpoint policy validation (criterion 1)', () => {
  it('a gateway needs a nonempty allowlist and required parameters; fallback may only be bounded to that allowlist', () => {
    expect(refused({ endpointPolicies: [{ ...OR_POLICY, endpoints: [] }] })).toContainEqual({ path: 'endpointPolicies.0.endpoints', message: expect.stringContaining('nonempty endpoint allowlist') });
    expect(refused({ endpointPolicies: [{ ...OR_POLICY, requireParameters: false }] })).toContainEqual({ path: 'endpointPolicies.0.requireParameters', message: expect.stringContaining('require parameter support') });
    expect(refused({ endpointPolicies: [{ ...OR_POLICY, fallback: 'anywhere' }] })[0]?.path).toBe('endpointPolicies.0.fallback');
    expect(ep(OR_POLICY)).toMatchObject({ fallback: 'none', requireParameters: true });
    expect(policyOf({ endpointPolicies: [{ ...OR_POLICY, fallback: 'within-allowlist' }] }).policy.endpointPolicies[0].fallback).toBe('within-allowlist');
  });

  it('openrouter is always a gateway route and never local-only or base-URL routed', () => {
    expect(refused({ endpointPolicies: [{ id: 'x', route: 'local', servingProvider: 'openrouter', baseUrl: 'http://127.0.0.1:1' }] })).toContainEqual({ path: 'endpointPolicies.0.route', message: 'openrouter is a gateway route' });
    const paths = refused({ endpointPolicies: [{ ...OR_POLICY, localOnly: true, baseUrl: 'https://openrouter.ai/api/v1' }] }).map((i) => i.path);
    expect(paths).toEqual(expect.arrayContaining(['endpointPolicies.0.localOnly', 'endpointPolicies.0.baseUrl']));
  });

  it('a local deployment policy pins an http(s) base URL, never falls back, and a local-only one stays on a local address', () => {
    expect(policyOf({ endpointPolicies: [LOCAL_POLICY] }).policy.endpointPolicies[0]).toMatchObject({ route: 'local', localOnly: true, fallback: 'none' });
    expect(refused({ endpointPolicies: [{ ...LOCAL_POLICY, baseUrl: undefined }] })).toContainEqual({ path: 'endpointPolicies.0.baseUrl', message: `local policy ${LOCAL} pins its base URL` });
    expect(refused({ endpointPolicies: [{ ...LOCAL_POLICY, fallback: 'within-allowlist' }] })[0]?.path).toBe('endpointPolicies.0.fallback');
    expect(refused({ endpointPolicies: [{ ...LOCAL_POLICY, endpoints: ['together'] }] })[0]?.path).toBe('endpointPolicies.0.endpoints');
    expect(refused({ endpointPolicies: [{ ...LOCAL_POLICY, baseUrl: 'ftp://127.0.0.1/v1' }] }).map((i) => i.message)).toContain(`local policy ${LOCAL} pins an http(s) base URL`);
    // The same weights on a public host are a cloud endpoint, so local-only refuses it.
    expect(refused({ endpointPolicies: [{ ...LOCAL_POLICY, baseUrl: 'https://openrouter.ai/api/v1' }] })).toContainEqual({ path: 'endpointPolicies.0.baseUrl', message: expect.stringContaining('not a loopback or private address') });
    // A non-local-only local route may name a LAN or remote server it is authorized for.
    expect(policyOf({ endpointPolicies: [{ ...LOCAL_POLICY, localOnly: false, baseUrl: 'https://gpu.example.com/v1' }] }).policy.endpointPolicies[0].localOnly).toBe(false);
  });

  it.each([
    ['http://127.0.0.1:8000/v1', true],
    ['http://localhost:11434', true],
    ['http://gpu-box.local:8000', true],
    ['http://[::1]:8000', true],
    ['http://10.0.0.5', true],
    ['http://172.20.1.1', true],
    ['http://192.168.1.10:8000', true],
    ['http://[fd12:3456::1]:8000', true],
    ['http://172.32.0.1', false],
    ['https://openrouter.ai/api/v1', false],
    ['https://8.8.8.8', false],
    ['file:///tmp/sock', false],
    ['not a url', false],
  ])('isLocalBaseUrl(%s) is %s', (url, local) => {
    expect(isLocalBaseUrl(url)).toBe(local);
  });

  it('the routing directive enforces provider.only and require_parameters, with fallback off unless bounded to the allowlist', () => {
    const d = routeDirective(ep({ ...OR_POLICY, constraints: ['data_collection: deny'] }), 'openrouter/deepseek/deepseek-v4.1-flash-1017');
    expect(d).toEqual({
      route: 'gateway',
      servingProvider: 'openrouter',
      model: 'openrouter/deepseek/deepseek-v4.1-flash-1017',
      provider: { only: ['deepinfra', 'together'], allow_fallbacks: false, require_parameters: true },
      constraints: ['data_collection: deny'],
      policyDigest: pd({ ...OR_POLICY, constraints: ['data_collection: deny'] }),
    });
    // No model-fallback list or auto-router: one bound model only.
    expect(d).not.toHaveProperty('models');
    const bounded = routeDirective(ep({ ...OR_POLICY, fallback: 'within-allowlist' }), 'openrouter/deepseek/deepseek-v4.1-flash-1017');
    expect(bounded.route === 'gateway' && bounded.provider).toEqual({ only: ['deepinfra', 'together'], allow_fallbacks: true, require_parameters: true });
  });

  it('a local directive pins its base URL and deployment and never falls back', () => {
    expect(routeDirective(ep(LOCAL_POLICY), 'vllm/glm-5.3-flash', DEPLOYMENT)).toEqual({
      route: 'local',
      servingProvider: 'vllm',
      model: 'vllm/glm-5.3-flash',
      baseUrl: 'http://127.0.0.1:8000/v1',
      localOnly: true,
      deployment: DEPLOYMENT,
      allowFallbacks: false,
      constraints: [],
      policyDigest: pd(LOCAL_POLICY),
    });
    expect(() => routeDirective(ep(LOCAL_POLICY), 'vllm/glm-5.3-flash')).toThrow(/deployment identity/);
  });

  it('each route kind requires the adapter enforcement that makes it hold', () => {
    expect(requiredEnforcement(ep(OR_POLICY))).toEqual(GATEWAY_ENFORCED);
    expect(requiredEnforcement(ep(LOCAL_POLICY))).toEqual(LOCAL_ENFORCED);
    expect(requiredEnforcement(ep({ id: 'd', route: 'direct', servingProvider: 'anthropic' }))).toEqual(['model-pin']);
  });

  it('the endpoint policy digest ignores key order and changes with any routing field', () => {
    expect(pd({ endpoints: ['deepinfra', 'together'], servingProvider: 'openrouter', route: 'gateway', id: OR })).toBe(pd(OR_POLICY));
    expect(pd({ ...OR_POLICY, endpoints: ['deepinfra'] })).not.toBe(pd(OR_POLICY));
    expect(pd({ ...OR_POLICY, fallback: 'within-allowlist' })).not.toBe(pd(OR_POLICY));
    expect(pd({ ...LOCAL_POLICY, baseUrl: 'http://127.0.0.1:8001/v1' })).not.toBe(pd(LOCAL_POLICY));
  });
});

describe('bounded same-model fallback and route exhaustion (criteria 1, 2)', () => {
  const model = 'openrouter/deepseek/deepseek-v4.1-flash-1017';
  const off = { policy: ep(OR_POLICY), model };
  const bounded = { policy: ep({ ...OR_POLICY, fallback: 'within-allowlist' }), model };
  const at = (endpoint: string, m = model) => ({ route: 'gateway' as const, model: m, endpoint });

  it('fallback is off by default', () => {
    expect(permitsFallback(off, at('deepinfra'), at('together'))).toEqual({ ok: false, detail: `policy ${OR} has provider fallback off` });
  });

  it('a bounded policy falls back only to another allowlisted endpoint for the same model', () => {
    expect(permitsFallback(bounded, at('deepinfra'), at('together'))).toEqual({ ok: true });
    expect(permitsFallback(bounded, at('deepinfra'), at('fireworks')).ok).toBe(false);
    expect(permitsFallback(bounded, at('deepinfra'), at('deepinfra')).ok).toBe(false);
    const other = permitsFallback(bounded, at('deepinfra'), at('together', 'openrouter/deepseek/deepseek-v4-pro-0813'));
    expect(other).toEqual({ ok: false, detail: expect.stringContaining('cross-model fallback is not permitted') });
  });

  it('exhausting the allowlist ends the route; nothing widens it', () => {
    expect(remainingEndpoints(bounded.policy, [])).toEqual(['deepinfra', 'together']);
    expect(remainingEndpoints(bounded.policy, ['deepinfra'])).toEqual(['together']);
    expect(remainingEndpoints(bounded.policy, ['deepinfra', 'together'])).toEqual([]);
    expect(remainingEndpoints(off.policy, ['deepinfra'])).toEqual([]);
    expect(remainingEndpoints(ep(LOCAL_POLICY), [])).toEqual([]);
  });

  it('a served backend outside the bound route is a violation even for the right model', () => {
    expect(checkServedBackend(off, at('deepinfra'))).toEqual({ ok: true });
    expect(checkServedBackend(off, at('fireworks'))).toEqual({ ok: false, detail: expect.stringContaining('outside policy') });
    expect(checkServedBackend(off, { route: 'gateway', model })).toEqual({ ok: false, detail: expect.stringContaining('reported no serving endpoint') });
    expect(checkServedBackend(off, at('deepinfra', 'openrouter/auto')).ok).toBe(false);
  });

  it('a local-only route never substitutes OpenRouter or another cloud endpoint', () => {
    const local = { policy: ep(LOCAL_POLICY), model: 'vllm/glm-5.3-flash' };
    const home = { route: 'local' as const, model: 'vllm/glm-5.3-flash', baseUrl: 'http://127.0.0.1:8000/v1/' };
    expect(checkServedBackend(local, home)).toEqual({ ok: true });
    const cloud = checkServedBackend(local, { route: 'gateway', model: 'vllm/glm-5.3-flash', endpoint: 'together' });
    expect(cloud).toEqual({ ok: false, detail: expect.stringContaining('local-only policy workstation never substitutes a cloud endpoint') });
    expect(checkServedBackend(local, { ...home, baseUrl: 'http://127.0.0.1:9000/v1' }).ok).toBe(false);
    expect(permitsFallback(local, home, { route: 'gateway', model: 'openrouter/z-ai/glm-5.3-flash', endpoint: 'together' })).toEqual({
      ok: false,
      detail: expect.stringContaining('local-only local policy workstation has no fallback'),
    });
    // Even with the same weights and a local address, another server is not the pinned deployment.
    expect(permitsFallback(local, home, { ...home, baseUrl: 'http://127.0.0.1:9000/v1' }).ok).toBe(false);
  });
});

describe('author authorization never authorizes a whole gateway (criterion 2)', () => {
  it('the gateway is never an allowed author', () => {
    expect(refused({ endpointPolicies: [OR_POLICY], allowedTargets: [...BASE_ALLOWED, orAllowed('openrouter')] }).map((i) => i.message)).toContain('openrouter is a serving gateway, never a model author');
  });

  it('an author label cannot claim another author’s model behind the gateway', () => {
    const kimi = 'openrouter/moonshotai/kimi-k3.1-pro';
    const t = { ...openWeightTargetCell('deepseek-v4.1-flash-1017', OR), id: 'mislabelled', model: kimi };
    expect(refused({ endpointPolicies: [OR_POLICY], allowedTargets: [...BASE_ALLOWED, orAllowed('deepseek')], targets: [t] })).toContainEqual({ path: 'targets.0.author', message: `${kimi} is moonshotai's model, not deepseek's` });
    const rule = { id: 'r', source: { model: 'sonnet' }, target: { runner: 'opencode', author: 'deepseek', servingProvider: 'openrouter', endpointPolicy: OR, model: kimi } };
    expect(refused({ ...dsPolicy, rules: [rule] })).toContainEqual({ path: 'rules.0.target.author', message: `${kimi} is moonshotai's model, not deepseek's` });
    const alias = { alias: kimi, author: 'deepseek', model: 'kimi-k3.1-pro', runner: 'opencode', role: 'complex' };
    expect(refused({ aliases: [alias] })).toContainEqual({ path: 'aliases.0.alias', message: `${kimi} is moonshotai's model, not deepseek's` });
    const harness = { alias: 'gpt-6-astra', author: 'openai', model: 'gpt-6-astra', runner: 'codex', role: 'complex', harnessIds: { opencode: [kimi] } };
    expect(refused({ aliases: [harness] })).toContainEqual({ path: 'aliases.0.harnessIds.opencode.0', message: `${kimi} is moonshotai's model, not openai's` });
    const r = parseExecutionProfile({ protocol: 1, runner: 'opencode', inventory: [orEntry('deepseek', 'x', A, { model: kimi })] });
    expect(r.ok ? [] : r.issues).toContainEqual({ path: 'inventory.0.author', message: `${kimi} is moonshotai's model, not deepseek's` });
  });

  it('allowing DeepSeek on OpenRouter does not make the worker’s Kimi entry eligible', () => {
    const p = { ...dsPolicy, targets: [] };
    // Only Kimi is listed: no DeepSeek entry, so nothing on the route is executable for this run.
    expect(reasonOf(resolve(SONNET_HIGH, p, worker([orEntry('moonshotai', 'kimi-k3.1-pro')])))).not.toBe('bound:translated');
    const withKimiCell = { ...dsPolicy, targets: [openWeightTargetCell('kimi-k3.1-pro', OR)] };
    expect(() => policyOf(withKimiCell)).toThrow(/not an allowed target/);
  });
});

describe('route eligibility at resolution (criterion 2)', () => {
  const ds = (extra: Json = {}) => orEntry('deepseek', 'deepseek-v4.1-flash-1017', A, extra);

  it('a capable adapter on the pinned policy binds, carrying the verified digest', () => {
    const r = resolve(SONNET_HIGH, dsPolicy, worker([ds()]));
    expect(r.outcome).toBe('translated');
    expect(r.outcome === 'translated' && r.effective).toMatchObject({ model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', endpointPolicy: OR, endpointPolicyDigest: pd(OR_POLICY), effort: 'high' });
  });

  it.each([
    ['declares no enforcement', { routeEnforcement: undefined }, 'cannot enforce model-pin, provider-only, require-parameters, fallback-control'],
    ['cannot control provider fallback', { routeEnforcement: ['model-pin', 'provider-only', 'require-parameters'] }, 'cannot enforce fallback-control'],
    ['cannot send require_parameters', { routeEnforcement: ['model-pin', 'provider-only', 'fallback-control'] }, 'cannot enforce require-parameters'],
    ['pins a stale endpoint policy', { endpointPolicyDigest: pd({ ...OR_POLICY, endpoints: ['deepinfra', 'together', 'fireworks'] }) }, "but the run's is"],
  ])('an adapter that %s makes the route ineligible', (_name, extra, detail) => {
    const r = resolve(SONNET_HIGH, dsPolicy, worker([ds(extra)]));
    expect(r).toMatchObject({ outcome: 'unavailable', reason: 'route-policy', detail: expect.stringContaining(detail) });
  });

  it('required tool and reasoning controls gate the route regardless of role', () => {
    const strict = { ...dsPolicy, endpointPolicies: [{ ...OR_POLICY, requiredControls: ['tools', 'reasoning'] }] };
    const digest = pd({ ...OR_POLICY, requiredControls: ['tools', 'reasoning'] });
    expect(resolve(SONNET_HIGH, strict, worker([ds({ endpointPolicyDigest: digest })])).outcome).toBe('translated');
    expect(resolve(SONNET_HIGH, strict, worker([ds({ endpointPolicyDigest: digest, tools: false })]))).toMatchObject({ reason: 'route-policy', detail: expect.stringContaining('lacks tool support') });
    // An omission binding cannot carry a required reasoning parameter.
    const qwenCell = openWeightTargetCell('qwen3-coder-next', OR);
    const omit = { id: 'omit', source: { model: 'claude-sonnet-5-5', effort: 'high' }, target: { runner: 'opencode', author: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR, model: 'openrouter/qwen/qwen3-coder-next', effortAction: 'omit' } };
    const q = { ...strict, allowedTargets: [...BASE_ALLOWED, orAllowed('qwen')], targets: [qwenCell], rules: [omit], allowLossyEffort: true };
    const qEntry = orEntry('qwen', 'qwen3-coder-next', { kind: 'unadjustable' }, { endpointPolicyDigest: digest });
    expect(resolve(SONNET_HIGH, q, worker([qEntry], { effortOmission: true }))).toMatchObject({ reason: 'route-policy', detail: expect.stringContaining('no reasoning control') });
    // Without the reasoning requirement the same omission binds.
    const loose = { ...q, endpointPolicies: [OR_POLICY] };
    expect(resolve(SONNET_HIGH, loose, worker([orEntry('qwen', 'qwen3-coder-next', { kind: 'unadjustable' })], { effortOmission: true })).outcome).toBe('translated');
  });

  it('a matching worker’s exact OpenCode binding is held to the same route policy', () => {
    const task = { runner: 'opencode', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'high' };
    expect(resolve(task, dsPolicy, worker([ds()]))).toMatchObject({ outcome: 'exact', basis: 'matching-worker' });
    expect(resolve(task, dsPolicy, worker([ds({ routeEnforcement: ['model-pin'] })]))).toMatchObject({ outcome: 'unavailable', reason: 'route-policy' });
  });
});

describe('self-hosted deployments (criteria 1, 2)', () => {
  const p = { endpointPolicies: [OR_POLICY, LOCAL_POLICY], allowedTargets: [...BASE_ALLOWED, localAllowed('z-ai'), orAllowed('z-ai')], targets: [localCell] };
  const HAIKU = (effort: string) => ({ model: 'haiku', effort });

  it('the reviewed deployment binds with its identity', () => {
    const r = resolve(HAIKU('medium'), p, worker([localEntry()]));
    expect(r.outcome === 'translated' && r.effective).toMatchObject({ model: 'vllm/glm-5.3-flash', servingProvider: 'vllm', endpointPolicy: LOCAL, endpointPolicyDigest: pd(LOCAL_POLICY), deployment: DEPLOYMENT, effort: 'medium' });
  });

  it.each([
    ['a changed quantization', { deployment: { ...DEPLOYMENT, quantization: 'q4_K_M' } }, 'not the reviewed'],
    ['a changed checkpoint', { deployment: { ...DEPLOYMENT, checkpointRevision: 'ffff' } }, 'not the reviewed'],
    ['a changed runtime', { deployment: { ...DEPLOYMENT, runtime: 'ollama-0.9' } }, 'not the reviewed'],
    ['no deployment identity', { deployment: undefined }, 'names no deployment identity'],
    ['an adapter that cannot pin the base URL', { routeEnforcement: ['model-pin'] }, 'cannot enforce base-url-pin'],
  ])('%s is not the reviewed cell', (_name, extra, detail) => {
    expect(resolve(HAIKU('medium'), p, worker([localEntry(extra)]))).toMatchObject({ outcome: 'unavailable', reason: 'route-policy', detail: expect.stringContaining(detail) });
  });

  it('gateway controls do not transfer to local serving: no high variant locally means no high binding', () => {
    // GLM 5.3 Flash is class A (low/high/max) on OpenRouter, but the local deployment declares low and medium.
    expect(reasonOf(resolve(HAIKU('high'), p, worker([localEntry()])))).toBe('unsupported-effort');
  });

  describe('a local-only target never falls to a cloud route at claim time', () => {
    // An exact rule sends Haiku/low to the local-only deployment; OpenRouter also has a selected economical cell (GLM 5.3
    // Flash, class A, which supports low). The rule outranks the cell, so the healthy worker binds locally.
    const toLocal = { id: 'haiku-low-local', source: { model: 'claude-haiku-5-5', effort: 'low' }, target: { runner: 'opencode', author: 'z-ai', servingProvider: 'vllm', endpointPolicy: LOCAL, model: 'vllm/glm-5.3-flash', deployment: DEPLOYMENT } };
    const both = { ...p, targets: [openWeightTargetCell('glm-5.3-flash', OR)], rules: [toLocal] };
    const glmOr = orEntry('z-ai', 'glm-5.3-flash');

    it('a healthy local-only route binds by its rule', () => {
      const r = resolve(HAIKU('low'), both, worker([localEntry(), glmOr]));
      expect(r.outcome === 'translated' && r.effective).toMatchObject({ model: 'vllm/glm-5.3-flash', endpointPolicy: LOCAL, deployment: DEPLOYMENT });
    });

    it('when the chosen local-only route fails, the same weights on OpenRouter are not substituted', () => {
      const r = resolve(HAIKU('low'), both, worker([localEntry({ deployment: { ...DEPLOYMENT, quantization: 'q4_K_M' } }), glmOr]));
      expect(r).toMatchObject({ outcome: 'unavailable', reason: 'route-policy', detail: expect.stringContaining('local-only') });
    });

    it('a local-only route that chose no target does not block a worker’s separately selected cloud cell', () => {
      const cloudOnly = { ...p, targets: [openWeightTargetCell('glm-5.3-flash', OR)] };
      const r = resolve(HAIKU('low'), cloudOnly, worker([localEntry(), glmOr]));
      expect(r.outcome === 'translated' && r.effective).toMatchObject({ model: 'openrouter/z-ai/glm-5.3-flash', endpointPolicy: OR });
    });

    it('without local-only the policy does not forbid the cloud cell', () => {
      const relaxed = { ...both, endpointPolicies: [OR_POLICY, { ...LOCAL_POLICY, localOnly: false }] };
      const entry = localEntry({ endpointPolicyDigest: pd({ ...LOCAL_POLICY, localOnly: false }), deployment: { ...DEPLOYMENT, quantization: 'q4_K_M' } });
      const r = resolve(HAIKU('low'), relaxed, worker([entry, glmOr]));
      expect(r.outcome === 'translated' && r.effective.model).toBe('openrouter/z-ai/glm-5.3-flash');
    });
  });

  it('an ineligible local route with no cloud cell selected binds nothing', () => {
    const glmOr = orEntry('z-ai', 'glm-5.3-flash');
    const r = resolve(HAIKU('medium'), p, worker([localEntry({ deployment: { ...DEPLOYMENT, quantization: 'q4_K_M' } }), glmOr]));
    // No binding: the local-only route chose its reviewed cell and fails its policy, so it alone is reported.
    expect(r).toMatchObject({ outcome: 'unavailable', reason: 'route-policy', detail: expect.stringContaining('not the reviewed') });
    expect(r.outcome === 'unavailable' && r.detail).toContain('local-only target; no cloud route is substituted');
  });

  it('inventory route enforcement is OpenCode-only and listed once', () => {
    const claude = parseExecutionProfile({ protocol: 1, runner: 'claude-code', inventory: [{ runner: 'claude-code', author: 'anthropic', model: 'claude-opus-5-5', effortControl: A, routeEnforcement: ['model-pin'] }] });
    expect(claude.ok ? [] : claude.issues.map((i) => i.path)).toContain('inventory.0.routeEnforcement');
    const twice = parseExecutionProfile({ protocol: 1, runner: 'opencode', inventory: [localEntry({ routeEnforcement: ['model-pin', 'model-pin', 'base-url-pin'] })] });
    expect(twice.ok ? [] : twice.issues.map((i) => i.path)).toContain('inventory.0.routeEnforcement.1');
    expect(inventoryEntrySchema.safeParse(localEntry({ routeEnforcement: ['send-anything'] })).success).toBe(false);
  });

  it('checkRouteEligibility refuses an unauthorized or mismatched policy', () => {
    const entry = inventoryEntrySchema.parse(localEntry());
    expect(checkRouteEligibility(entry, [])).toEqual({ ok: false, detail: `endpoint policy ${LOCAL} is not authorized by this run` });
    expect(checkRouteEligibility(entry, [ep({ ...LOCAL_POLICY, servingProvider: 'ollama' })]).ok).toBe(false);
    expect(checkRouteEligibility(entry, [ep(LOCAL_POLICY)])).toEqual({ ok: true });
  });
});

describe('configuration refuses an alias that conflicts with the bundled registry', () => {
  it('names the alias and applies nothing', () => {
    const r = profileEquivalenceConfigSchema.safeParse({ aliases: [{ alias: 'sonnet', author: 'anthropic', model: 'claude-opus-5-5', runner: 'claude-code', role: 'complex' }] });
    expect(r.success).toBe(false);
    expect(r.success ? [] : r.error.issues.map((i) => i.path.join('.'))).toContain('aliases.0.alias');
    expect(profileEquivalenceConfigSchema.safeParse({ aliases: [{ alias: 'sonnet', author: 'anthropic', model: 'claude-sonnet-5-5', runner: 'claude-code', role: 'general' }] }).success).toBe(true);
  });
});

describe('catalog refresh is an explicit versioned operation (criterion 2)', () => {
  const snapshotOf = (over: Record<string, Json> = {}, extra: Json[] = []) => ({
    source: 'openrouter',
    fetchedAt: '2026-12-15',
    models: [
      ...CODING_V1_OPEN_WEIGHT.map((c) => {
        const control = CODING_V1_EFFORT_CLASSES[c.effortClass].control;
        const base: Json = { id: c.apiId, tools: true, ...(control.kind === 'levels' ? { efforts: control.levels } : {}) };
        return c.apiId in over ? { ...base, ...over[c.apiId] } : base;
      }).filter((m: Json) => !m.drop),
      ...extra,
    ],
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('an unchanged snapshot reports all twelve candidates unchanged under a new, digested revision', () => {
    const r = refreshCatalog({ snapshot: snapshotOf(), revision: 'coding-v1-2026-12-15' });
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    expect(r.value.candidates).toHaveLength(12);
    expect(r.value.candidates.every((c) => c.status.join() === 'unchanged')).toBe(true);
    expect(r.value).toMatchObject({ revision: 'coding-v1-2026-12-15', basedOn: 'coding-v1', basedOnDigest: codingV1Digest(), fetchedAt: '2026-12-15', changed: false, unreviewed: [] });
    const again = refreshCatalog({ snapshot: { ...snapshotOf(), models: [...snapshotOf().models].reverse() }, revision: 'coding-v1-2026-12-15' });
    expect(again.ok && again.value.digest).toBe(r.value.digest);
  });

  it('drift is reported for review, never applied', () => {
    const before = codingV1Digest();
    const snapshot = snapshotOf(
      {
        'deepseek/deepseek-v4.1-flash-1017': { efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        'minimax/minimax-m3.1-flash': { efforts: null },
        'qwen/qwen3-coder-next': { tools: false },
        'z-ai/glm-5.3': { drop: true },
      },
      [{ id: 'deepseek/deepseek-v5-preview', tools: true, efforts: ['low', 'high'] }],
    );
    const r = refreshCatalog({ snapshot, revision: 'coding-v2-draft' });
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    const by = new Map(r.value.candidates.map((c) => [c.apiId, c]));
    expect(by.get('deepseek/deepseek-v4.1-flash-1017')).toMatchObject({ status: ['controls-changed'], bundledClass: 'A', observedClass: 'B' });
    expect(by.get('minimax/minimax-m3.1-flash')).toMatchObject({ status: ['controls-changed'], observedClass: 'gateway-wide' });
    expect(by.get('qwen/qwen3-coder-next')).toMatchObject({ status: ['tools-changed'], observedClass: 'E' });
    expect(by.get('z-ai/glm-5.3')?.status).toEqual(['missing']);
    expect(r.value.unreviewed).toEqual(['deepseek/deepseek-v5-preview']);
    expect(r.value.changed).toBe(true);
    // The bundled matrix and a claim's binding are untouched: the resolver never reads a refresh.
    expect(codingV1Digest()).toBe(before);
    const bound = resolve(SONNET_HIGH, dsPolicy, worker([orEntry('deepseek', 'deepseek-v4.1-flash-1017')]));
    expect(bound.outcome === 'translated' && bound.effective).toMatchObject({ model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'high' });
    expect(bound.outcome === 'translated' && bound.matrixDigest).toBe(before);
  });

  it('refuses a reused or unsafe revision name and unsafe or mutable catalog IDs', () => {
    const paths = (r: ReturnType<typeof refreshCatalog>) => (r.ok ? [] : r.issues.map((i) => `${i.path}: ${i.message}`));
    expect(paths(refreshCatalog({ snapshot: snapshotOf(), revision: 'coding-v1' }))).toEqual([expect.stringContaining('revision: coding-v1 is a bundled revision')]);
    expect(paths(refreshCatalog({ snapshot: snapshotOf(), revision: 'bad name' }))[0]).toMatch(/^revision:/);
    expect(paths(refreshCatalog({ snapshot: snapshotOf(), revision: 'x', basedOn: 'coding-v9' }))[0]).toMatch(/^basedOn:/);
    expect(paths(refreshCatalog({ snapshot: { ...snapshotOf(), fetchedAt: 'yesterday' }, revision: 'x' }))[0]).toMatch(/^snapshot.fetchedAt:/);
    const bad = (id: string) => paths(refreshCatalog({ snapshot: snapshotOf({}, [{ id, tools: true }]), revision: 'x' }));
    expect(bad('evil/model;rm -rf')[0]).toContain('not a safe author/model catalog ID');
    expect(bad('../etc/passwd')[0]).toContain('not a safe author/model catalog ID');
    expect(bad('openrouter/auto')[0]).toContain('mutable routing alias');
    expect(bad('deepseek/deepseek-v4.1-flash-1017')[0]).toContain('duplicate catalog ID');
  });

  it('neither resolution nor refresh makes a network call', () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('no live discovery at claim time');
    });
    vi.stubGlobal('fetch', fetchSpy);
    expect(resolve(SONNET_HIGH, dsPolicy, worker([orEntry('deepseek', 'deepseek-v4.1-flash-1017')])).outcome).toBe('translated');
    expect(refreshCatalog({ snapshot: snapshotOf(), revision: 'coding-v1-2026-12-15' }).ok).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

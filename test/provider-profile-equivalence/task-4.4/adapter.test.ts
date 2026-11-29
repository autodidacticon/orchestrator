/**
 * provider-profile-equivalence task 4.4: the bound OpenCode model, variant/options and endpoint policy carried through
 * the installed adapter (model-selection deltas "Explicit effort omission", "Gateway route constraints", "Self-hosted
 * model identity"; pull-runner "the generated settings carry the full model ID, effective effort action, enforced
 * endpoint-policy digest").
 *
 * Deterministic, no binary: the routes are rebuilt from cases.ts and checked against the recordings that
 * live-capture.test.ts made with the installed opencode 1.18.30 (captures/*.json). A recording whose provider block no
 * longer equals what the code generates fails here, so the captures cannot silently go stale.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_OPENCODE_COMMAND } from '../../../src/runner/command.js';
import { endpointPolicyDigestOf } from '../../../src/runner/endpoint-policy.js';
import {
  capturedRequestProblems,
  missingRequirements,
  OPENCODE_ADAPTER_REVISION,
  openCodeRoute,
  openCodeRouteForClaim,
  resolvedConfigProblems,
  routeCommandProblem,
  type OpenCodeRouteInput,
} from '../../../src/runner/opencode-policy.js';
import { composeOpenCodeCommand, openCodeConfig, OpenCodeRunner, verifyOpenCodeRoute, type OpenCodeSettings } from '../../../src/runner/opencode.js';
import type { Launch } from '../../../src/state/store.js';
import { CAPTURE_PORT, CASES, localVllm, policy, routeOf, teamOpenRouter, type CaptureCase, type Recording } from './cases.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const captures = path.resolve(here, '../../fixtures/opencode/profile-equivalence/captures');
const read = <T>(name: string): T => JSON.parse(readFileSync(path.join(captures, `${name}.json`), 'utf8')) as T;
const caseOf = (name: string): CaptureCase => CASES.find((c) => c.name === name) as CaptureCase;
const inputOf = (name: string, over: Partial<OpenCodeRouteInput> = {}): OpenCodeRouteInput => ({ ...caseOf(name).input(CAPTURE_PORT), ...over });
const refusal = (input: OpenCodeRouteInput): string => {
  const r = openCodeRoute(input);
  if (r.ok) throw new Error('expected a refusal');
  return r.detail;
};
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

describe('recorded captures from the installed opencode', () => {
  for (const c of CASES) {
    it(`${c.name}: the recording was made with the config this code generates`, () => {
      const rec = read<Recording>(c.name);
      const route = routeOf(c);
      expect(rec.opencode).toBe('1.18.30');
      expect(rec.provider).toEqual({ [route.servingProvider]: route.providerBlock });
      expect(rec.small_model).toBe(route.model);
      expect(rec.agent).toEqual({ title: { disable: true } });
      // The same resolved-config check the runner applies before spawning passes on the recorded clean worktree.
      expect(resolvedConfigProblems(rec.resolvedConfig, route)).toEqual([]);
    });
  }

  it('gateway, controlled high: every request is pinned to the model, routed, parameter-enforced and carries the variant', () => {
    const rec = read<Recording>('gateway-controlled-high');
    const route = routeOf(caseOf('gateway-controlled-high'));
    expect(rec.exitCode).toBe(0);
    expect(rec.command).toContain('-m openrouter/deepseek/deepseek-v4.1-flash-1017 --variant high');
    expect(rec.requests).toHaveLength(2);
    expect(capturedRequestProblems(rec.requests, route)).toEqual([]);
    for (const b of rec.requests) {
      expect(b['model']).toBe('deepseek/deepseek-v4.1-flash-1017');
      expect(b['provider']).toEqual({ only: ['deepinfra', 'novita'], allow_fallbacks: false, require_parameters: true });
      expect(b['reasoning']).toEqual({ effort: 'high' });
      expect(b['models']).toBeUndefined();
      // Required tools reach the endpoint (and require_parameters makes OpenRouter route only to backends honoring them).
      expect(b['tools']).toContain('glob');
      expect(JSON.stringify(b['messages'])).not.toContain('title generator');
    }
  });

  it('gateway, controlled high: reasoning continuation survives a tool call through the adapter', () => {
    const second = read<Recording>('gateway-controlled-high').requests[1] as { messages: Array<Record<string, unknown>> };
    const assistant = second.messages.find((m) => m['role'] === 'assistant') as Record<string, unknown>;
    expect(assistant['tool_calls']).toEqual([{ id: 'call_cap_1', type: 'function', function: { name: 'glob', arguments: '{"pattern":"*.md"}' } }]);
    expect(assistant['reasoning']).toBe('CONTINUATION-MARKER thinking');
    expect(assistant['reasoning_details']).toEqual([{ type: 'reasoning.text', text: 'CONTINUATION-MARKER thinking', signature: 'sig-continuation-1', format: 'unknown', index: 0 }]);
    expect(second.messages.some((m) => m['role'] === 'tool' && m['tool_call_id'] === 'call_cap_1')).toBe(true);
  });

  it('gateway, omission: no --variant and no reasoning or effort field in any request, routing intact', () => {
    const rec = read<Recording>('gateway-omit');
    const route = routeOf(caseOf('gateway-omit'));
    expect(route.variant).toBeUndefined();
    expect(rec.command).not.toContain('--variant');
    expect(rec.requests.length).toBeGreaterThan(0);
    expect(capturedRequestProblems(rec.requests, route)).toEqual([]);
    for (const b of rec.requests) {
      expect(Object.keys(b).filter((k) => /reasoning|effort|thinking/i.test(k))).toEqual([]);
      expect(b['provider']).toEqual({ only: ['deepinfra', 'novita'], allow_fallbacks: false, require_parameters: true });
    }
    expect((rec.provider['openrouter'] as { models: Record<string, Record<string, unknown>> }).models['qwen/qwen3-coder-next']).toMatchObject({ reasoning: false });
    expect(JSON.stringify(rec.provider)).not.toContain('variants');
  });

  it('local, controlled medium: requests go to the pinned base URL with the declared option and no gateway routing', () => {
    const rec = read<Recording>('local-controlled-medium');
    const route = routeOf(caseOf('local-controlled-medium'));
    expect(rec.exitCode).toBe(0);
    expect(capturedRequestProblems(rec.requests, route)).toEqual([]);
    for (const b of rec.requests) {
      expect(b['model']).toBe('openai/gpt-oss-20b');
      expect(b['provider']).toBeUndefined();
      // The OpenAI-compatible SDK sends the declared reasoningEffort as reasoning_effort.
      expect(b['reasoning_effort']).toBe('medium');
    }
    expect(rec.provider['vllm']).toMatchObject({ npm: '@ai-sdk/openai-compatible', options: { baseURL: `http://127.0.0.1:${CAPTURE_PORT}/v1` } });
  });

  it('local-only, server down: the run fails and nothing reaches another endpoint', () => {
    const rec = read<Recording>('local-unreachable');
    expect(rec.exitCode).not.toBe(0);
    expect(rec.strayRequests).toBe(0);
    expect(JSON.stringify(rec.resolvedConfig['provider'])).not.toContain('openrouter');
  });

  it('the production gateway shape (no pinned base URL) resolves unchanged, so the equality check admits it', () => {
    const rec = read<{ provider: Record<string, unknown>; resolvedConfig: Record<string, unknown>; problems: string[] }>('resolved-gateway-production');
    const { gatewayBaseUrl: _g, ...input } = inputOf('gateway-controlled-high');
    const r = openCodeRoute(input);
    if (!r.ok) throw new Error(r.detail);
    expect(rec.provider).toEqual({ openrouter: r.route.providerBlock });
    expect(rec.problems).toEqual([]);
    expect(resolvedConfigProblems(rec.resolvedConfig, r.route)).toEqual([]);
  });

  it('a repository config layer that widens routing, reintroduces effort or re-points an agent is refused', () => {
    const route = routeOf(caseOf('gateway-omit'));
    for (const name of ['widen', 'reintroduce', 'agent']) {
      const rec = read<{ resolvedConfig: Record<string, unknown>; problems: string[] }>(`layered-${name}`);
      expect(resolvedConfigProblems(rec.resolvedConfig, route), name).toEqual(rec.problems);
      expect(rec.problems.length, name).toBeGreaterThan(0);
    }
  });
});

describe('capturedRequestProblems catches what an endpoint must never see', () => {
  const base = read<Recording>('gateway-controlled-high').requests;
  const route = routeOf(caseOf('gateway-controlled-high'));
  const omit = routeOf(caseOf('gateway-omit'));
  const omitBase = read<Recording>('gateway-omit').requests;
  const mutate = (f: (b: Record<string, any>) => void, from = base) => from.map((b, i) => (i === 0 ? (() => { const c = clone(b); f(c); return c; })() : b));

  it.each([
    ['a widened allowlist', (b: Record<string, any>) => (b['provider'].only = ['deepinfra', 'novita', 'other']), 'provider routing'],
    ['provider fallback on', (b: Record<string, any>) => (b['provider'].allow_fallbacks = true), 'provider routing'],
    ['parameters not required', (b: Record<string, any>) => delete b['provider'].require_parameters, 'provider routing'],
    ['no routing at all', (b: Record<string, any>) => delete b['provider'], 'provider routing'],
    ['a model fallback list', (b: Record<string, any>) => (b['models'] = ['openrouter/auto']), 'fallback list'],
    ['another model', (b: Record<string, any>) => (b['model'] = 'google/gemini-nano-banana-2.1'), 'names model'],
    ['a dropped variant', (b: Record<string, any>) => delete b['reasoning'], 'reasoning is absent'],
    ['another level', (b: Record<string, any>) => (b['reasoning'] = { effort: 'low' }), 'reasoning is'],
  ])('%s', (_name, f, text) => {
    expect(capturedRequestProblems(mutate(f), route).join('\n')).toContain(text);
  });

  it.each([['reasoning', { effort: 'high' }], ['reasoning_effort', 'high'], ['reasoningEffort', 'low']])('an omission request carrying %s', (k, v) => {
    expect(capturedRequestProblems(mutate((b) => (b[k] = v), omitBase), omit).join('\n')).toContain(`sends ${k} on an omission route`);
  });

  it('no captured request is itself a problem', () => {
    expect(capturedRequestProblems([], route)).toEqual(['no request was captured']);
  });
});

describe('openCodeRoute: what the installed adapter can and cannot enforce', () => {
  it('generates the routing object from the policy: allowlist, fallback control, parameter enforcement', () => {
    const r = routeOf(caseOf('gateway-controlled-high'));
    expect(r.requestOptions).toEqual({ provider: { only: ['deepinfra', 'novita'], allow_fallbacks: false, require_parameters: true }, reasoning: { effort: 'high' } });
    const within = policy({ ...teamOpenRouter, id: 'or-fallback', fallback: 'within-allowlist' });
    const r2 = openCodeRoute(inputOf('gateway-controlled-high', { endpointPolicy: within, endpointPolicyDigest: endpointPolicyDigestOf(within) }));
    expect(r2.ok && r2.route.requestOptions['provider']).toEqual({ only: ['deepinfra', 'novita'], allow_fallbacks: true, require_parameters: true });
  });

  it('carries model metadata (tools, context, output) and the one bound variant only', () => {
    const r = routeOf(caseOf('gateway-controlled-high'));
    const m = (r.providerBlock['models'] as Record<string, Record<string, unknown>>)['deepseek/deepseek-v4.1-flash-1017'];
    expect(m).toMatchObject({ tool_call: true, reasoning: true, limit: { context: 128000, output: 8000 }, variants: { high: { reasoning: { effort: 'high' } } } });
    expect(Object.keys(m?.['variants'] as object)).toEqual(['high']);
  });

  it('pins an adapter/options digest that covers the revision, options, variant and route', () => {
    const r = routeOf(caseOf('gateway-controlled-high'));
    expect(r.adapterDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(OPENCODE_ADAPTER_REVISION).toBe('opencode-1.18.30/route-v1');
    expect(openCodeRoute(inputOf('gateway-controlled-high', { adapterDigest: r.adapterDigest })).ok).toBe(true);
    const other = openCodeRoute(inputOf('gateway-controlled-high', { variantOptions: { high: { reasoning: { effort: 'high', max_tokens: 4000 } } } }));
    expect(other.ok && other.route.adapterDigest).not.toBe(r.adapterDigest);
    expect(refusal(inputOf('gateway-controlled-high', { adapterDigest: `sha256:${'0'.repeat(64)}` }))).toContain('adapter/options digest');
  });

  it.each<[string, Partial<OpenCodeRouteInput>, string]>([
    ['a stale policy digest', { endpointPolicyDigest: `sha256:${'1'.repeat(64)}` }, 'digest'],
    ['a policy of another serving provider', { model: 'vllm/deepseek/deepseek-v4.1-flash-1017' }, 'serves openrouter, not vllm'],
    ['a mutable auto-router', { model: 'openrouter/openrouter/auto' }, 'mutable routing alias'],
    ['a flat model name', { model: 'deepseek-v4' }, 'not an OpenCode provider/model selector'],
    ['an inline #variant', { model: 'openrouter/deepseek/deepseek-v4.1-flash-1017#high' }, 'not an OpenCode provider/model selector'],
    ['no tool support under a tools policy', { capabilities: { tools: false, context: 128000 } }, 'lacks tool support'],
    ['too small a context', { requirements: { minContext: 200000 } }, 'context of 200000'],
    ['a missing modality', { requirements: { inputModalities: ['image'] } }, 'image input'],
    ['an omission with a level', { effortAction: 'omit' }, 'effort high with effort action omit'],
    ['a level without a reasoning control', { variantOptions: { high: { temperature: 0.2 } } }, 'no reasoning control'],
    ['a gateway base URL off a gateway route', {}, ''],
  ])('refuses %s', (name, over, text) => {
    if (name.startsWith('a gateway base URL')) {
      expect(refusal(inputOf('local-controlled-medium', { gatewayBaseUrl: 'http://127.0.0.1:1/v1' }))).toContain('only to a gateway route');
      return;
    }
    expect(refusal(inputOf('gateway-controlled-high', over))).toContain(text);
  });

  it('refuses an omission under a policy that requires reasoning', () => {
    const p = policy({ ...teamOpenRouter, id: 'or-reasoning', requiredControls: ['tools', 'reasoning'] });
    expect(refusal(inputOf('gateway-omit', { endpointPolicy: p, endpointPolicyDigest: endpointPolicyDigestOf(p) }))).toContain('cannot omit effort');
  });

  it('gateway controls never transfer to a local route: a level needs explicitly declared options', () => {
    const { variantOptions: _v, ...input } = inputOf('local-controlled-medium');
    expect(refusal(input)).toContain('declares no request options for effort medium; gateway controls do not transfer');
  });

  it('a local route binds its deployment identity and pinned base URL', () => {
    const { deployment: _d, ...input } = inputOf('local-controlled-medium');
    expect(refusal(input)).toContain('binds a deployment identity');
    const r = routeOf(caseOf('local-controlled-medium'));
    expect(r.directive).toMatchObject({ route: 'local', baseUrl: `http://127.0.0.1:${CAPTURE_PORT}/v1`, localOnly: true, allowFallbacks: false, deployment: { quantization: 'mxfp4' } });
    expect(JSON.stringify(r.providerBlock)).not.toContain('openrouter');
  });

  it('missingRequirements lists every gap', () => {
    expect(missingRequirements({ tools: false, context: 1000 }, { tools: true, minContext: 2000, inputModalities: ['image', 'text'] })).toEqual(['tool calling', 'a context of 2000 tokens (declared 1000)', 'image input']);
    expect(missingRequirements({ tools: true }, undefined)).toEqual([]);
  });
});

describe('openCodeRouteForClaim: the worker-held policy must be the bound one', () => {
  const worker = { endpointPolicies: [teamOpenRouter, localVllm(CAPTURE_PORT)], capabilities: { tools: true, context: 128000, output: 8000 }, gatewayBaseUrl: `http://127.0.0.1:${CAPTURE_PORT}/api/v1` };
  const profile = { model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'high' as const, effortAction: 'preserve' as const, endpointPolicy: 'team-openrouter', endpointPolicyDigest: endpointPolicyDigestOf(teamOpenRouter) };

  it('builds the route from the claim profile and the worker policy', () => {
    const r = openCodeRouteForClaim(profile, worker);
    expect(r.ok && r.route.requestOptions).toEqual(routeOf(caseOf('gateway-controlled-high')).requestOptions);
  });

  it('refuses a claim without a bound policy, an unknown policy, and an edited local copy', () => {
    const { endpointPolicy: _e, ...noPolicy } = profile;
    expect(openCodeRouteForClaim(noPolicy, worker)).toMatchObject({ ok: false, detail: expect.stringContaining('binds no endpoint policy') });
    expect(openCodeRouteForClaim({ ...profile, endpointPolicy: 'elsewhere' }, worker)).toMatchObject({ ok: false, detail: expect.stringContaining('no endpoint policy elsewhere') });
    const edited = { ...worker, endpointPolicies: [policy({ ...teamOpenRouter, endpoints: ['deepinfra', 'novita', 'other'] })] };
    expect(openCodeRouteForClaim(profile, edited)).toMatchObject({ ok: false, detail: expect.stringContaining('digest') });
  });
});

describe('the launch command carries the route', () => {
  const launch = { worktree: '/w', launchId: 'L', taskId: 'T', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'high' as const };
  const route = routeOf(caseOf('gateway-controlled-high'));
  const omit = routeOf(caseOf('gateway-omit'));
  const settings = { pure: true };

  it('composes the bound model and variant through the default template', () => {
    expect(composeOpenCodeCommand(launch, { settings, route })).toContain('-m openrouter/deepseek/deepseek-v4.1-flash-1017 --variant high <');
    const omitted = composeOpenCodeCommand({ ...launch, model: omit.model, effort: undefined }, { settings, route: omit });
    expect(omitted).toContain('-m openrouter/qwen/qwen3-coder-next  <');
    expect(omitted).not.toContain('--variant');
  });

  it.each<[string, Parameters<typeof routeCommandProblem>[1], string, string]>([
    ['another model', { ...launch, model: 'openrouter/z-ai/glm-5.3' }, DEFAULT_OPENCODE_COMMAND, 'not the bound'],
    ['another level', { ...launch, effort: 'low' }, DEFAULT_OPENCODE_COMMAND, 'not the bound variant high'],
    ['a hard-coded model', launch, 'opencode run {pure} -m openrouter/z-ai/glm-5.3 {variant} < {brief}', '{model} slot'],
    ['a literal variant', launch, 'opencode run {pure} -m {model} --variant max < {brief}', 'sets the variant itself'],
    ['a template that drops the variant', launch, 'opencode run {pure} -m {model} < {brief}', 'no {variant} slot'],
    ['a template that drops --pure', launch, 'opencode run -m {model} {variant} < {brief}', 'would not run --pure'],
  ])('refuses %s', (_n, l, template, text) => {
    expect(routeCommandProblem(route, l, template, true)).toContain(text);
    expect(() => composeOpenCodeCommand(l as typeof launch, { settings, route, template })).toThrow(text);
  });

  it('{pure} counts only with runner.opencode.pure on; a literal --pure always counts', () => {
    expect(routeCommandProblem(route, launch, DEFAULT_OPENCODE_COMMAND, false)).toContain('would not run --pure');
    expect(() => composeOpenCodeCommand(launch, { settings: { pure: false }, route })).toThrow('would not run --pure');
    expect(routeCommandProblem(route, launch, 'opencode run --pure -m {model} {variant} < {brief}', false)).toBeUndefined();
  });

  it('an omission route refuses a level and a template that would send one', () => {
    const l = { ...launch, model: omit.model, effort: undefined };
    expect(routeCommandProblem(omit, { ...l, effort: 'high' }, DEFAULT_OPENCODE_COMMAND, true)).toContain('cannot run with effort high');
    expect(routeCommandProblem(omit, l, 'opencode run {pure} -m {model} --variant high < {brief}', true)).toContain('literal --variant');
    expect(routeCommandProblem(omit, l, 'opencode run {pure} -m {model}#{effort} < {brief}', true)).toBeDefined();
    expect(routeCommandProblem(omit, l, DEFAULT_OPENCODE_COMMAND, true)).toBeUndefined();
    // An omission route needs no {variant} slot.
    expect(routeCommandProblem(omit, l, 'opencode run {pure} -m {model} < {brief}', true)).toBeUndefined();
  });
});

describe('a direct route', () => {
  const direct = policy({ id: 'anthropic-direct', route: 'direct', servingProvider: 'anthropic' });
  const input: OpenCodeRouteInput = {
    model: 'anthropic/claude-sonnet-5-5',
    effort: 'high',
    effortAction: 'preserve',
    endpointPolicy: direct,
    endpointPolicyDigest: endpointPolicyDigestOf(direct),
    capabilities: { tools: true, context: 200000, output: 32000 },
    variantOptions: { high: { thinking: { type: 'enabled', budgetTokens: 16000 } } },
  };

  it('pins the model with the declared options, no gateway routing and no base URL', () => {
    const r = openCodeRoute(input);
    if (!r.ok) throw new Error(r.detail);
    expect(r.route.directive).toMatchObject({ route: 'direct', allowFallbacks: false });
    expect(r.route.requestOptions).toEqual({ thinking: { type: 'enabled', budgetTokens: 16000 } });
    expect(r.route.providerBlock).toEqual({ models: { 'claude-sonnet-5-5': expect.objectContaining({ options: {}, variants: { high: { thinking: { type: 'enabled', budgetTokens: 16000 } } } }) } });
  });

  it('has no default request options for a level', () => {
    const { variantOptions: _v, ...rest } = input;
    expect(refusal(rest)).toContain('direct policy anthropic-direct declares no request options for effort high');
  });
});

describe('without a route nothing changes (equivalence off, exact, legacy, spawn, mixed)', () => {
  const settings: OpenCodeSettings = { permission: 'allow', dataDir: 'launch', ignoreUserConfig: false, pure: false, snapshots: false };

  it('openCodeConfig has no provider, small_model or agent block and keeps its key order', () => {
    const shim = { command: 'node', args: ['shim.js'] };
    const cfg = openCodeConfig(settings, [], 60_000, shim);
    expect(Object.keys(cfg)).toEqual(['$schema', 'mcp', 'snapshots', 'share', 'permission']);
    expect(JSON.stringify(openCodeConfig(settings, [], 60_000, shim, undefined, undefined))).toBe(JSON.stringify(cfg));
  });

  it('composeOpenCodeCommand is the template substitution it always was', () => {
    const l = { worktree: '/w', launchId: 'L', taskId: 'T', model: 'opencode/big-pickle', effort: 'high' as const };
    expect(composeOpenCodeCommand(l, { settings })).toBe('opencode run --format json  --print-logs --log-level WARN -m opencode/big-pickle --variant high < /w/.orchestrator/brief.md');
    // A route-less launch keeps any template, including ones a route would refuse.
    expect(composeOpenCodeCommand(l, { settings, template: 'opencode run -m x --variant max < {brief}' })).toBe('opencode run -m x --variant max < /w/.orchestrator/brief.md');
  });
});

describe('OpenCodeRunner with a bound route', () => {
  const settings: OpenCodeSettings = { permission: 'derived', dataDir: 'launch', ignoreUserConfig: true, pure: true, snapshots: false };
  const route = routeOf(caseOf('gateway-controlled-high'));

  function setup(): { worktree: string; logDir: string; launch: Launch } {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-oc-route-'));
    scratch.push(dir);
    const worktree = path.join(dir, 'wt');
    mkdirSync(path.join(worktree, '.orchestrator'), { recursive: true });
    writeFileSync(path.join(worktree, '.orchestrator', 'brief.md'), 'do the task\n');
    const launch = { launchId: 'L1', taskId: 'T1', attempt: 1, launchNo: 1, status: 'launching', token: 't', branch: 'b', worktree, baseSha: 'b', graphRev: 'r', createdAt: 1, runner: 'opencode', model: route.model, effort: 'high' } as Launch;
    return { worktree, logDir: path.join(dir, 'logs'), launch };
  }
  const runner = (logDir: string, over: Partial<ConstructorParameters<typeof OpenCodeRunner>[0]>) =>
    new OpenCodeRunner({ command: "printf '%s\\n' {pure} {model} {variant} > {worktree}/argv.txt", settings: () => settings, maxWaitMs: 60_000, retryWindowMs: 5000, logDir, shim: { command: 'node', args: ['shim.js'] }, route: () => route, ...over });

  it('writes the route into the launch config and spawns only after the resolved config equals it', async () => {
    const { worktree, logDir, launch } = setup();
    const seen: Array<Record<string, string | undefined>> = [];
    const r = runner(logDir, {
      resolveConfig: async (cwd, env) => {
        seen.push(env);
        expect(cwd).toBe(worktree);
        const content = JSON.parse(env['OPENCODE_CONFIG_CONTENT'] as string) as Record<string, unknown>;
        return { ...content, agent: { title: { disable: true, options: {}, permission: {} } }, plugin: [] };
      },
    });
    await r.spawn(launch, { ORCH_API: 'http://127.0.0.1:9' });
    const cfg = JSON.parse(readFileSync(path.join(worktree, '.orchestrator', 'opencode.json'), 'utf8')) as Record<string, unknown>;
    expect(cfg['provider']).toEqual({ openrouter: route.providerBlock });
    expect(cfg['small_model']).toBe(route.model);
    expect(cfg['agent']).toEqual({ title: { disable: true } });
    expect(seen).toHaveLength(1);
    for (let i = 0; i < 300 && !readFileSafe(path.join(worktree, 'argv.txt')).endsWith('high\n'); i++) await new Promise((res) => setTimeout(res, 50));
    expect(readFileSafe(path.join(worktree, 'argv.txt'))).toBe(`--pure\n${route.model}\n--variant\nhigh\n`);
  }, 30_000);

  it('verifyOpenCodeRoute is the same check for a worker loop that composes the command itself', async () => {
    const config = openCodeConfig(settings, [], 60_000, { command: 'node', args: ['shim.js'] }, undefined, route);
    const env = { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
    const clean = async (_c: string, e: Record<string, string | undefined>) => ({ ...(JSON.parse(e['OPENCODE_CONFIG_CONTENT'] as string) as object), plugin: [] });
    await expect(verifyOpenCodeRoute({ worktree: '/w', env, settings, route, resolveConfig: clean })).resolves.toBeUndefined();
    await expect(verifyOpenCodeRoute({ worktree: '/w', env, settings: { pure: false }, route, resolveConfig: clean })).rejects.toThrow('runs only under runner.opencode.pure');
    const agent = async () => ({ ...config, agent: { title: { disable: true }, build: { variant: 'max' } } });
    await expect(verifyOpenCodeRoute({ worktree: '/w', env, settings, route, resolveConfig: agent })).rejects.toThrow('agent.build.variant is max');
  });

  it('refuses to spawn when another layer changes the resolved config, when it cannot be read, or without pure', async () => {
    const { logDir, launch, worktree } = setup();
    const widened = runner(logDir, {
      resolveConfig: async (_c, env) => {
        const content = JSON.parse(env['OPENCODE_CONFIG_CONTENT'] as string) as Record<string, any>;
        content.provider.openrouter.models['deepseek/deepseek-v4.1-flash-1017'].options.models = ['openrouter/auto'];
        return content;
      },
    });
    await expect(widened.spawn(launch, {})).rejects.toThrow('provider.openrouter differs from the bound route');
    const unreadable = runner(logDir, { resolveConfig: async () => Promise.reject(new Error('opencode: not found')) });
    await expect(unreadable.spawn(launch, {})).rejects.toThrow('the resolved configuration could not be read (opencode: not found)');
    const impure = runner(logDir, { settings: () => ({ ...settings, pure: false }), resolveConfig: async () => ({}) });
    await expect(impure.spawn(launch, {})).rejects.toThrow('runs only under runner.opencode.pure');
    expect(readFileSafe(path.join(worktree, 'argv.txt'))).toBe('');
  });
});

function readFileSafe(f: string): string {
  try {
    return readFileSync(f, 'utf8');
  } catch {
    return '';
  }
}

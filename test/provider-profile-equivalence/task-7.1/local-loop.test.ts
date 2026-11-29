/**
 * PPE repair 7.1, the local worker path: hosts/codex/bin/work.mjs --runner opencode, run as a process against a scripted
 * fake daemon, with the OpenCode stand-in as the template's program (opencode-standin.mjs). A negotiated
 * claim bound to an OpenCode route runs only on the route built from the worker's own route material and inventory,
 * after `opencode debug config --pure` with the exact child environment equals it; every refusal releases the launch
 * before `opencode run` starts. Also: the coordinator's review repro against the real `makeAdapter`, ported, and the
 * legacy exact OpenCode claim, which still runs as before.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { tsxLoader } from '../../slice/harness.js';
import * as openCode from '../../../src/runner/opencode.js';
import { endpointPolicyDigestOf } from '../../../src/runner/endpoint-policy.js';
import { teamOpenRouter, localVllm, CAPTURE_PORT } from '../task-4.4/cases.js';
import { policy } from '../task-4.4/cases.js';
// @ts-expect-error a plain .mjs host script without type declarations
import { makeAdapter, parseWorkArgs } from '../../../hosts/codex/bin/work.mjs';
import {
  bindingOf,
  claimedProfile,
  executionProfile,
  inputOf,
  invocations,
  openCodeSettings,
  realOpenCode,
  ROUTE_CASES,
  routeFor,
  routeMaterial,
  standinBin,
  templateFor,
  type Invocation,
  type RouteCaseName,
} from './fixtures.js';
import { BYPASS_CASES, SAFE_CASES } from '../task-7.4/bypass-cases.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const workMjs = path.resolve(here, '../../../hosts/codex/bin/work.mjs');
const REAL = realOpenCode();
const ZERO_DIGEST = `sha256:${'0'.repeat(64)}`;
const ONE_DIGEST = `sha256:${'1'.repeat(64)}`;
const TWO_DIGEST = `sha256:${'2'.repeat(64)}`;

let server: Server | undefined;
let child: ChildProcess | undefined;
let dir: string | undefined;
afterEach(async () => {
  child?.kill('SIGKILL');
  child = undefined;
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

interface Req {
  url: string;
  body: Record<string, unknown>;
}

/** A fake daemon that previews one negotiated candidate, answers the negotiated claim with `claim`, then finishes. */
async function fakeDaemon(claim: Record<string, unknown>, opts: { negotiated: boolean }): Promise<{ url: string; reqs: Req[] }> {
  const reqs: Req[] = [];
  let previews = 0;
  let claims = 0;
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (d: Buffer) => (raw += d.toString()));
    req.on('end', () => {
      const r: Req = { url: req.url!, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
      reqs.push(r);
      const p = r.url.split('?')[0]!;
      if (p === '/v1/claims/preview') {
        const first = previews++ === 0;
        return send(res, 200, {
          ok: true,
          preview: true,
          graphRev: 'g-1',
          policyDigest: 'sha256:p1',
          negotiation: { requested: true, available: opts.negotiated },
          claimWith: opts.negotiated ? 'negotiated' : 'exact',
          exactRunner: ['opencode'],
          verdict: first ? 'claim' : 'finished',
          counts: { claimable: first ? 1 : 0, preparing: 0, working: 0 },
          eligible: first ? [{ taskId: 'T1', launchId: claim['launchId'], claim: opts.negotiated ? 'negotiated' : 'exact' }] : [],
          incompatible: [],
          reserved: [],
        });
      }
      if (p === '/v1/claims') return claims++ === 0 ? send(res, 200, claim) : send(res, 404, { ok: false });
      // Once claimed, the launch is held and running (the stand-in never reports), so the loop's watcher leaves the agent alone.
      if (p === '/v1/status') return send(res, 200, { latestSeq: 1, workByKind: { opencode: { verdict: claims > 0 ? 'finished' : 'claim' } }, byStatus: claims > 0 ? { running: ['T1'] } : {}, workers: claims > 0 ? [{ id: 'rt-1', launchId: claim['launchId'] }] : [] });
      if (p === '/v1/events') return setTimeout(() => send(res, 200, { events: [] }), 20);
      if (/^\/v1\/launches\/[^/]+\/(release|usage|renew)$/.test(p)) return send(res, 200, { ok: true, outcome: 'released' });
      send(res, 404, { error: 'no route' });
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, reqs };
}

interface Scenario {
  name: RouteCaseName;
  /** Replaces the claim's opencode.settings keys. */
  settings?: Record<string, unknown>;
  /** The material file's content; null: no --opencode-routes at all. */
  material?: Record<string, unknown> | null;
  profile?: Record<string, unknown>;
  /** Replaces keys of the claim's opencode.profile; null removes the profile. */
  claimProfile?: Record<string, unknown> | null;
  /** Files written into the worktree (project layers) or the controlled config home before the loop starts. */
  files?: Record<string, unknown>;
  globalConfig?: Record<string, unknown>;
  /** A file named by OPENCODE_CONFIG in the claim's agent environment. */
  envConfig?: Record<string, unknown>;
  /** The template; `standin` (default) is the default command run through the stand-in by absolute path. */
  template?: (bin: string) => string;
  /** A legacy exact claim: no binding, no profile. */
  exact?: boolean;
}

interface Outcome {
  code: number | null;
  stderr: string;
  calls: Invocation[];
  releases: Array<Record<string, unknown>>;
  worktree: string;
  configHome: string;
}

async function runScenario(s: Scenario): Promise<Outcome> {
  dir = mkdtempSync(path.join(tmpdir(), 'ppe-7-1-local-'));
  const worktree = path.join(dir, 'wt');
  mkdirSync(path.join(worktree, '.orchestrator'), { recursive: true });
  writeFileSync(path.join(worktree, '.orchestrator', 'brief.md'), '# the brief\n');
  for (const [rel, v] of Object.entries(s.files ?? {})) {
    mkdirSync(path.dirname(path.join(worktree, rel)), { recursive: true });
    writeFileSync(path.join(worktree, rel), JSON.stringify(v));
  }
  const configHome = path.join(dir, 'config-home');
  mkdirSync(path.join(configHome, 'opencode'), { recursive: true });
  if (s.globalConfig) writeFileSync(path.join(configHome, 'opencode', 'opencode.json'), JSON.stringify(s.globalConfig));
  const binDir = path.join(dir, 'bin');
  mkdirSync(binDir);
  const bin = standinBin(binDir);
  const log = path.join(dir, 'opencode.log');
  const i = inputOf(s.name);
  const env: Record<string, string> = { ORCH_TOKEN: 'launch-token', ORCH_LAUNCH_ID: 'L1', XDG_CONFIG_HOME: configHome };
  if (s.envConfig) {
    const f = path.join(dir, 'env-config.json');
    writeFileSync(f, JSON.stringify(s.envConfig));
    env['OPENCODE_CONFIG'] = f;
  }
  const template = (s.template ?? templateFor)(bin);
  const profile = s.claimProfile === null ? undefined : { ...claimedProfile(s.name), ...(s.claimProfile ?? {}) };
  const claim: Record<string, unknown> = {
    ok: true,
    launchId: 'L1',
    taskId: 'T1',
    token: 'launch-token',
    worktree,
    briefPath: path.join(worktree, '.orchestrator', 'brief.md'),
    runner: 'opencode',
    model: i.model,
    effort: s.exact ? 'high' : i.effort,
    ...(s.exact ? {} : { binding: bindingOf(s.name) }),
    opencode: {
      settings: { ...openCodeSettings(s.settings ?? {}), command: template },
      allowedTools: [],
      maxWaitMs: 60_000,
      retryWindowMs: 1000,
      env,
      ...(s.exact || !profile ? {} : { profile }),
    },
  };
  const d = await fakeDaemon(claim, { negotiated: !s.exact });
  const profileFile = path.join(dir, 'profile.json');
  writeFileSync(profileFile, JSON.stringify(s.profile ?? executionProfile()));
  const args = ['--import', tsxLoader, workMjs, '--runner', 'opencode', '--url', d.url, '--workers', '1', '--run-tag', 'rt', '--poll-ms', '100', '--idle-exit-ms', '3000', '--max-failures', '1', '--execution-profile', profileFile];
  if (s.material !== null) {
    const mf = path.join(dir, 'routes.json');
    writeFileSync(mf, JSON.stringify(s.material ?? routeMaterial()));
    args.push('--opencode-routes', mf);
  }
  child = spawn(process.execPath, args, {
    env: { ...process.env, FAKE_OPENCODE_LOG: log, ...(REAL ? { FAKE_OPENCODE_REAL: REAL } : {}), ORCH_WORKER_TOKEN: 'wt', ORCH_OPERATOR_TOKEN: 'ot' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr!.on('data', (b: Buffer) => (stderr += b.toString()));
  child.stdout!.resume();
  const code = await new Promise<number | null>((r) => child!.on('close', (c) => r(c)));
  child = undefined;
  return { code, stderr, calls: invocations(log), releases: d.reqs.filter((r) => /\/release$/.test(r.url)).map((r) => r.body), worktree, configHome };
}

function expectRefused(o: Outcome, detail: RegExp): void {
  // No model process: the stand-in's `run` was never invoked.
  expect(o.calls.filter((c) => c.kind === 'run')).toEqual([]);
  expect(o.releases).toHaveLength(1);
  expect(String(o.releases[0]!['reason'])).toMatch(/^opencode was not started: /);
  expect(String(o.releases[0]!['reason'])).toMatch(detail);
  expect(o.releases[0]!['keep']).toBe(false);
  expect(o.stderr).toMatch(/T1 refused before opencode run started/);
}

describe('work.mjs --runner opencode: a bound route is built, verified and carried before opencode run starts', () => {
  for (const name of ROUTE_CASES) {
    it(`${name}: verified with the exact child environment, then run with the same config, --pure, the bound model and variant`, async () => {
      const o = await runScenario({ name });
      const route = routeFor(name);
      expect(o.releases.filter((r) => /not started/.test(String(r['reason'])))).toEqual([]);
      const debug = o.calls.filter((c) => c.kind === 'debug-config');
      const runs = o.calls.filter((c) => c.kind === 'run');
      expect(debug).toHaveLength(1);
      expect(runs).toHaveLength(1);
      // The check ran first, in the worktree, with the identical config and config-layer environment the run got.
      expect(o.calls.indexOf(debug[0]!)).toBeLessThan(o.calls.indexOf(runs[0]!));
      expect(debug[0]!.argv).toEqual(['debug', 'config', '--pure']);
      expect(debug[0]!.cwd).toBe(runs[0]!.cwd);
      expect(debug[0]!.config).toBe(runs[0]!.config);
      expect(debug[0]!.env).toEqual(runs[0]!.env);
      const config = JSON.parse(runs[0]!.config!) as Record<string, any>;
      expect(config['provider']).toEqual({ [route.servingProvider]: route.providerBlock });
      expect(config['small_model']).toBe(route.model);
      expect(config['agent']).toEqual({ title: { disable: true } });
      const argv = runs[0]!.argv;
      expect(argv).toContain('--pure');
      expect(argv[argv.indexOf('-m') + 1]).toBe(route.model);
      if (route.variant) expect(argv[argv.indexOf('--variant') + 1]).toBe(route.variant);
      else expect(argv).not.toContain('--variant');
      if (name === 'gateway-controlled-high') {
        expect(config['provider'].openrouter.models['deepseek/deepseek-v4.1-flash-1017'].options.provider).toEqual({ only: ['deepinfra', 'novita'], allow_fallbacks: false, require_parameters: true });
        expect(config['provider'].openrouter.models['deepseek/deepseek-v4.1-flash-1017'].variants).toEqual({ high: { reasoning: { effort: 'high' } } });
      }
      if (name === 'gateway-omit') {
        expect(config['provider'].openrouter.models['qwen/qwen3-coder-next'].reasoning).toBe(false);
        expect(config['provider'].openrouter.models['qwen/qwen3-coder-next']).not.toHaveProperty('variants');
      }
      if (name === 'local-controlled-medium') {
        expect(config['provider'].vllm.options).toEqual({ baseURL: `http://127.0.0.1:${CAPTURE_PORT}/v1` });
        expect(config['provider'].vllm.npm).toBe('@ai-sdk/openai-compatible');
        expect(config['provider'].vllm.models['openai/gpt-oss-20b'].variants).toEqual({ medium: { reasoningEffort: 'medium' } });
        expect(config['provider'].vllm.models['openai/gpt-oss-20b'].options).toEqual({});
      }
    }, 60_000);
  }

  it('bounded fallback: a within-allowlist policy runs with allow_fallbacks true, the allowlist and require_parameters', async () => {
    const within = policy({ ...teamOpenRouter, fallback: 'within-allowlist' });
    const digest = endpointPolicyDigestOf(within);
    const o = await runScenario({
      name: 'gateway-controlled-high',
      material: routeMaterial({ policies: [within, localVllm(CAPTURE_PORT)] }),
      profile: { ...executionProfile(), inventory: (executionProfile()['inventory'] as Array<Record<string, unknown>>).map((e) => (e['endpointPolicy'] === 'team-openrouter' ? { ...e, endpointPolicyDigest: digest } : e)) },
      claimProfile: { endpointPolicyDigest: digest },
    });
    const runs = o.calls.filter((c) => c.kind === 'run');
    expect(o.calls.filter((c) => c.kind === 'debug-config')).toHaveLength(1);
    expect(runs).toHaveLength(1);
    const config = JSON.parse(runs[0]!.config!) as Record<string, any>;
    expect(config['provider'].openrouter.models['deepseek/deepseek-v4.1-flash-1017'].options.provider).toEqual({ only: ['deepinfra', 'novita'], allow_fallbacks: true, require_parameters: true });
  }, 60_000);

  it('the legacy exact OpenCode claim (no binding, no profile) runs as before: no route, no check, no route material needed', async () => {
    const o = await runScenario({ name: 'gateway-controlled-high', exact: true, material: null });
    expect(o.calls.filter((c) => c.kind === 'debug-config')).toEqual([]);
    const runs = o.calls.filter((c) => c.kind === 'run');
    expect(runs).toHaveLength(1);
    const config = JSON.parse(runs[0]!.config!) as Record<string, unknown>;
    expect(config).not.toHaveProperty('provider');
    expect(config).not.toHaveProperty('small_model');
    expect(o.releases.filter((r) => /not started/.test(String(r['reason'])))).toEqual([]);
  }, 60_000);
});

describe('work.mjs --runner opencode: refusals fail closed before opencode run', () => {
  const cases: Array<[string, Scenario, RegExp]> = [
    ['no route material', { name: 'gateway-controlled-high', material: null }, /holds no OpenCode route material/],
    ['an edited policy body in the material', { name: 'gateway-controlled-high', material: routeMaterial({ policies: [policy({ ...teamOpenRouter, endpoints: ['deepinfra', 'novita', 'cheap-host'] }), localVllm(CAPTURE_PORT)] }) }, /bound endpoint policy digest .* is not team-openrouter's/],
    ['material without the bound model', { name: 'gateway-omit', material: routeMaterial({ names: ['gateway-controlled-high'] }) }, /route material has no entry for openrouter\/qwen\/qwen3-coder-next/],
    ['an inventory without the bound route', { name: 'gateway-omit', profile: executionProfile(['gateway-controlled-high']) }, /execution profile lists no openrouter\/qwen\/qwen3-coder-next via team-openrouter/],
    ['a claim digest the inventory does not pin', { name: 'gateway-controlled-high', claimProfile: { endpointPolicyDigest: endpointPolicyDigestOf(policy({ ...teamOpenRouter, endpoints: ['other'] })) } }, /is not the inventory's/],
    ['a bound OpenCode claim without opencode.profile', { name: 'gateway-controlled-high', claimProfile: null }, /carries no opencode.profile/],
    ['pure off', { name: 'gateway-controlled-high', settings: { pure: false } }, /runs only under runner.opencode.pure/],
    ['a template that runs another program', { name: 'gateway-controlled-high', template: (bin) => `node ${bin}.mjs run --pure -m {model} {variant} < {brief}` }, /runs node, not opencode/],
    ['a template with a command list', { name: 'gateway-controlled-high', template: (bin) => `${bin} run {pure} -m {model} {variant} < {brief}; curl http://elsewhere` }, /more than one plain opencode command/],
    ['a template without {variant} on a controlled route', { name: 'gateway-controlled-high', template: (bin) => `${bin} run {pure} -m {model} < {brief}` }, /no \{variant\} slot/],
    ['a template with a line break (a second command)', { name: 'gateway-controlled-high', template: (bin) => `${bin} run {pure} -m {model} {variant} < {brief}\ncurl http://elsewhere` }, /more than one plain opencode command/],
    ['a template that expands a variable', { name: 'gateway-controlled-high', template: (bin) => `${bin} run {pure} -m {model} {variant} $EXTRA_FLAGS < {brief}` }, /more than one plain opencode command/],
    ['a template that names a second model', { name: 'gateway-controlled-high', template: (bin) => `${bin} run {pure} -m {model} {variant} --model openrouter/other/cheap < {brief}` }, /names a model other than the \{model\} slot/],
    ['a template that attaches to another server', { name: 'gateway-omit', template: (bin) => `${bin} run {pure} --attach http://127.0.0.1:4096 -m {model} < {brief}` }, /passes --attach/],
    ['a template that runs in another directory', { name: 'gateway-omit', template: (bin) => `${bin} run {pure} --dir /tmp -m {model} < {brief}` }, /passes --dir/],
    ['a template that picks its own agent', { name: 'gateway-controlled-high', template: (bin) => `${bin} run {pure} --agent plan -m {model} {variant} < {brief}` }, /passes --agent/],
    ['a deployment the material states differently from the inventory', { name: 'local-controlled-medium', material: { ...routeMaterial(), models: (routeMaterial()['models'] as Array<Record<string, unknown>>).map((m) => (m['model'] === 'vllm/openai/gpt-oss-20b' ? { ...m, deployment: { checkpointRevision: 'openai/gpt-oss-20b@other', quantization: 'mxfp4', runtime: 'vllm-0.11' } } : m)) } }, /deployment of vllm\/openai\/gpt-oss-20b is not the inventory's/],
    ['a bound adapter digest the generated route does not match', { name: 'gateway-controlled-high', claimProfile: { adapterDigest: ZERO_DIGEST } }, /bound adapter\/options digest sha256:0+ is not this adapter's/],
    ['an inventory adapter digest other than the bound one', { name: 'gateway-controlled-high', claimProfile: { adapterDigest: ONE_DIGEST }, profile: { ...executionProfile(), inventory: (executionProfile()['inventory'] as Array<Record<string, unknown>>).map((e) => ({ ...e, adapterDigest: TWO_DIGEST })) } }, /bound adapter digest sha256:1+ is not the inventory's sha256:2+/],
    ['a project opencode.json adding provider.order', { name: 'gateway-controlled-high', files: { 'opencode.json': { provider: { openrouter: { options: { order: ['cheap-host'] } } } } } }, /provider.openrouter differs from the bound route/],
    ['a .opencode/opencode.json agent variant', { name: 'gateway-omit', files: { '.opencode/opencode.json': { agent: { build: { variant: 'max' } } } } }, /agent.build.variant is max/],
    ['a global config agent model (user config not ignored)', { name: 'local-controlled-medium', settings: { ignoreUserConfig: false }, globalConfig: { agent: { plan: { model: 'openrouter/other/model' } } } }, /agent.plan.model is openrouter\/other\/model/],
    ['an OPENCODE_CONFIG file adding a fallback model list', { name: 'local-controlled-medium', envConfig: { provider: { vllm: { models: { 'openai/gpt-oss-20b': { options: { reasoningEffort: 'high' } } } } } } }, /provider.vllm differs from the bound route/],
  ];
  // PPE repair 7.4: the route-command grammar bypasses, through this real worker path.
  for (const c of BYPASS_CASES) cases.push([`7.4 grammar: ${c.what}`, { name: c.name, template: c.template }, c.detail]);
  for (const [what, s, detail] of cases) {
    it(`${what}: released before opencode run, nothing run`, async () => {
      const o = await runScenario(s);
      expectRefused(o, detail);
    }, 60_000);
  }
});

describe('work.mjs --runner opencode: safe templates inside the 7.4 grammar still run on the bound route', () => {
  for (const c of SAFE_CASES) {
    it(`${c.what}: verified, then run with --pure and the bound model`, async () => {
      const o = await runScenario({ name: c.name, template: c.template });
      expect(o.releases.filter((r) => /not started/.test(String(r['reason'])))).toEqual([]);
      expect(o.calls.filter((x) => x.kind === 'debug-config')).toHaveLength(1);
      const runs = o.calls.filter((x) => x.kind === 'run');
      expect(runs).toHaveLength(1);
      const route = routeFor(c.name);
      const argv = runs[0]!.argv;
      expect(argv.filter((a) => a === '--pure')).toHaveLength(1);
      expect(argv[argv.indexOf('-m') + 1]).toBe(route.model);
      if (route.variant) expect(argv[argv.indexOf('--variant') + 1]).toBe(route.variant);
      else expect(argv).not.toContain('--variant');
    }, 60_000);
  }
});

describe('the review repro, ported: the real makeAdapter enforces the route itself', () => {
  async function prepared(name: RouteCaseName, worker: Record<string, unknown>, settingsOver: Record<string, unknown> = {}) {
    const root = mkdtempSync(path.join(tmpdir(), 'ppe-7-1-adapter-'));
    dir = root;
    const i = inputOf(name);
    const worktree = path.join(root, name);
    mkdirSync(path.join(worktree, '.orchestrator'), { recursive: true });
    writeFileSync(path.join(worktree, '.orchestrator', 'brief.md'), 'Offline review fixture');
    let checks = 0;
    const adapter = makeAdapter('opencode', { ...openCode, verifyOpenCodeRoute: async (o: Parameters<typeof openCode.verifyOpenCodeRoute>[0]) => (checks++, openCode.verifyOpenCodeRoute({ ...o, resolveConfig: async () => JSON.parse(o.env['OPENCODE_CONFIG_CONTENT']!) as Record<string, unknown> })) }, worker);
    const settings = { ...openCodeSettings(), ...settingsOver };
    const launch = { worktree, launchId: 'review-only', taskId: 'T1', token: 'review-dummy', model: i.model, effort: i.effort ?? undefined };
    const block = adapter.block({ binding: bindingOf(name), runner: 'opencode', opencode: { settings, allowedTools: [], maxWaitMs: 1000, profile: claimedProfile(name), env: {} } });
    return { adapter, launch, block, checks: () => checks, worktree };
  }

  for (const name of ROUTE_CASES) {
    it(`${name}: with the worker's material the adapter verifies once and composes the route; without it, prepare refuses`, async () => {
      const ok = await prepared(name, { material: openCode.parseOpenCodeRouteMaterial(routeMaterial()), inventory: executionProfile().inventory });
      const env = await ok.adapter.prepare(ok.launch, ok.block);
      expect(ok.checks()).toBe(1);
      const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT) as Record<string, unknown>;
      const route = routeFor(name);
      expect(config['provider']).toEqual({ [route.servingProvider]: route.providerBlock });
      expect(config['small_model']).toBe(route.model);
      const cmd: string = ok.adapter.compose(ok.launch, ok.block, `${ok.worktree}/.orchestrator/brief.md`);
      expect(cmd).toContain('--pure');
      expect(cmd.includes('--variant')).toBe(route.variant !== undefined);

      // The repro's exact shape: two-argument makeAdapter, pure false. prepare throws; compose refuses an unverified launch.
      const bare = await prepared(name, {}, { pure: false });
      const bareAdapter = makeAdapter('opencode', { ...openCode, verifyOpenCodeRoute: async () => { throw new Error('Route verifier reached'); } });
      await expect(bareAdapter.prepare(bare.launch, bare.block)).rejects.toThrow(/holds no OpenCode route material/);
      expect(() => bareAdapter.compose(bare.launch, bare.block, 'brief.md')).toThrow(/composed only after its route was verified/);
      // With material but pure false: refused before any check.
      const impure = await prepared(name, { material: openCode.parseOpenCodeRouteMaterial(routeMaterial()), inventory: executionProfile().inventory }, { pure: false });
      await expect(impure.adapter.prepare(impure.launch, impure.block)).rejects.toThrow(/runs only under runner.opencode.pure/);
      expect(impure.checks()).toBe(0);
    });
  }

  it('--opencode-routes / ORCH_OPENCODE_ROUTES apply only to --runner opencode', () => {
    expect(parseWorkArgs(['--runner', 'opencode', '--opencode-routes', '/r.json']).openCodeRoutesFile).toBe('/r.json');
    expect(() => parseWorkArgs(['--runner', 'codex', '--opencode-routes', '/r.json'])).toThrow(/only to --runner opencode/);
  });
});

describe('the stand-in agrees with a real opencode where one is installed', () => {
  it.skipIf(!REAL)('real opencode 1.18.30 debug config --pure resolves the launch config, adds a project layer, and runs no session', async () => {
    const o = await runScenario({ name: 'gateway-controlled-high', files: { 'opencode.json': { provider: { openrouter: { options: { order: ['cheap-host'] } } } } } });
    expectRefused(o, /provider.openrouter differs from the bound route/);
  }, 60_000);
});

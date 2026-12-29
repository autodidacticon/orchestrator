/**
 * PPE repair 7.1, the remote worker path: `runWorkerLoop` (src/worker/loop.ts, the orchestrator-worker entry's loop)
 * with a command agent, a negotiated claim bound to an OpenCode route, a real clone of a local repository, and the
 * OpenCode stand-in as the template's program. The bound launch runs only through `opencode run` composed with the
 * route, with OPENCODE_CONFIG_CONTENT carrying it and the shim's remote settings in the inherited environment, after
 * `opencode debug config --pure` in the clone with that exact environment equals the route. A worker without route
 * material, a custom command that cannot carry or verify the route, and a conflicting committed config layer are
 * released before the agent starts (`route-refused`, no `agent-start`, no `run`). A legacy claim runs as before.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resetEnvPolicy, setEnvPolicy } from '../../../src/runs/childEnv.js';
import { parseExecutionProfile } from '../../../src/runner/equivalence.js';
import { parseOpenCodeRouteMaterial } from '../../../src/runner/opencode.js';
import { runWorkerLoop, workerSettings, type WorkerSettings } from '../../../src/worker/loop.js';
import { gitIn, makeRepo, makeSlice, type SliceHarness } from '../../slice/harness.js';
import { CAPTURE_PORT } from '../task-4.4/cases.js';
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

const REAL = realOpenCode();
const saved = { ...process.env };
let dir: string | undefined;
afterEach(() => {
  resetEnvPolicy();
  for (const k of ['FAKE_OPENCODE_LOG', 'FAKE_OPENCODE_REAL', 'XDG_CONFIG_HOME']) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

interface Scenario {
  name: RouteCaseName;
  material?: Record<string, unknown> | null;
  /** The worker's command template, given the stand-in's path; default: the default OpenCode command run through it. */
  template?: (bin: string) => string;
  settings?: Record<string, unknown>;
  /** Files committed into the repository the worker clones. */
  files?: Record<string, unknown>;
  exact?: boolean;
  /** How many launches the daemon hands out (and the loop works) before it stops; default 1. */
  launches?: number;
  /** What the daemon answers the first-start receipt with; undefined is a lost reply. Default: a 200 spawn. */
  /** A status answer other than the usual 200 (the loop then cannot read who holds the launch). */
  statusCode?: number;
  emptyStatus?: boolean;
  successorStatus?: boolean | 'confirmed';
  receipt?: { status: number; body: Record<string, unknown> } | 'lost';
  /** A real daemon holding the claim: the receipt and release calls reach it, and a 'lost' receipt loses only the reply it already recorded. */
  daemon?: { base: string; launchId: string; token: string };
}

interface Outcome {
  code: number;
  out: string[];
  err: string;
  calls: Invocation[];
  releases: Array<Record<string, unknown>>;
  releaseHeaders: Array<string | null>;
  begins: Array<Record<string, unknown>>;
  /** The daemon's own answer to each forwarded receipt, whether or not the worker read it. */
  granted: unknown[];
  clone: string;
  /** Every pause the loop took, in ms. */
  sleeps: number[];
}

async function runScenario(s: Scenario): Promise<Outcome> {
  dir = mkdtempSync(path.join(tmpdir(), 'ppe-7-1-remote-'));
  const repo = path.join(dir, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'README.md'), '# fixture\n');
  for (const [rel, v] of Object.entries(s.files ?? {})) {
    mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    writeFileSync(path.join(repo, rel), JSON.stringify(v));
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'fixture');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  const binDir = path.join(dir, 'bin');
  mkdirSync(binDir);
  const bin = standinBin(binDir);
  const log = path.join(dir, 'opencode.log');
  const configHome = path.join(dir, 'config-home');
  mkdirSync(configHome);
  process.env['FAKE_OPENCODE_LOG'] = log;
  if (REAL) process.env['FAKE_OPENCODE_REAL'] = REAL;
  process.env['XDG_CONFIG_HOME'] = configHome;
  // The operator lets the stand-in's own variables and the controlled config home through the runner allowlist.
  setEnvPolicy({ runner: ['FAKE_OPENCODE_*', 'XDG_CONFIG_HOME'] });

  const i = inputOf(s.name);
  const claim: Record<string, unknown> = {
    ok: true,
    access: 'remote',
    launchId: s.daemon?.launchId ?? 'L1',
    taskId: 'T1',
    token: s.daemon?.token ?? 'launch-token',
    repoUrl: repo,
    branch: 'task/T1/l1',
    baseSha,
    integrationBranch: 'main',
    runner: 'opencode',
    model: i.model,
    effort: s.exact ? 'high' : i.effort,
    brief: { taskId: 'T1', acceptanceCriteria: ['c'] },
    briefMarkdown: '# the brief\n',
    ...(s.exact ? {} : { binding: bindingOf(s.name) }),
    opencode: { settings: openCodeSettings(s.settings ?? {}), allowedTools: [], maxWaitMs: 60_000, retryWindowMs: 1000, env: {}, ...(s.exact ? {} : { profile: claimedProfile(s.name) }) },
  };
  const releases: Array<Record<string, unknown>> = [];
  const releaseHeaders: Array<string | null> = [];
  const begins: Array<Record<string, unknown>> = [];
  const granted: unknown[] = [];
  let claims = 0;
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const route = String(url).replace('http://daemon.test', '').split('?')[0]!;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
    if (route === '/v1/claims/preview')
      return json(200, {
        ok: true,
        preview: true,
        graphRev: 'g1',
        policyDigest: 'sha256:p',
        negotiation: { requested: true, available: !s.exact },
        claimWith: s.exact ? 'exact' : 'negotiated',
        exactRunner: ['opencode'],
        verdict: claims < (s.launches ?? 1) ? 'claim' : 'finished',
        eligible: claims < (s.launches ?? 1) ? [{ taskId: 'T1', launchId: 'L1', claim: s.exact ? 'exact' : 'negotiated' }] : [],
        incompatible: [],
        reserved: [],
      });
    if (route === '/v1/claims') return claims++ < (s.launches ?? 1) ? json(200, claim) : json(404, { ok: false });
    if (route === '/v1/status' && s.statusCode) return json(s.statusCode, { error: 'unavailable' });
    if (route === '/v1/status' && s.emptyStatus) return json(200, { workers: [], byStatus: {} });
    if (route === '/v1/status' && s.successorStatus) return json(200, { workers: [], liveLaunches: s.successorStatus === 'confirmed' ? [{ launchId: 'L2', taskId: 'T1' }] : [], byStatus: { running: ['T1'], waiting: [], submitted: [], done: [] } });
    if (route === '/v1/status') return json(200, { byStatus: { running: ['T1'] }, workers: [{ id: 'w-1', launchId: 'L1', taskId: 'T1' }] });
    if (s.daemon && /\/v1\/launches\/[^/]+\/(dispatch-receipt|release)$/.test(route)) {
      const real = await fetch(`${s.daemon.base}${route}`, init);
      if (route.endsWith('/dispatch-receipt')) {
        begins.push(body);
        granted.push(await real.clone().json());
        if (s.receipt === 'lost') throw new TypeError('fetch failed');
      } else {
        releases.push(body);
        releaseHeaders.push(new Headers(init?.headers).get('x-orch-launch-token'));
      }
      return real;
    }
    if (route.endsWith('/dispatch-receipt')) {
      begins.push(body);
      if (s.receipt === 'lost') throw new TypeError('fetch failed');
      return s.receipt ? json(s.receipt.status, s.receipt.body) : json(200, { ok: true, action: 'spawn' });
    }
    if (route.endsWith('/release')) {
      releases.push(body);
      releaseHeaders.push(new Headers(init?.headers).get('x-orch-launch-token'));
      return json(200, { ok: true, outcome: 'released' });
    }
    return json(200, { ok: true });
  }) as typeof fetch;

  const profile = parseExecutionProfile(executionProfile());
  if (!profile.ok) throw new Error('fixture profile');
  const settings: WorkerSettings = {
    api: 'http://daemon.test',
    workerId: 'w-1',
    cache: path.join(dir, 'cache'),
    agent: 'command',
    command: (s.template ?? templateFor)(bin),
    idleExitMs: 0,
    retryWindowMs: 1000,
    backoffMs: 7,
    backoffMaxMs: 100,
    maxLaunches: s.launches ?? 1,
    runnerKinds: ['opencode'],
    executionProfile: profile.value,
    ...(s.material === null ? {} : { openCodeRoutes: parseOpenCodeRouteMaterial(s.material ?? routeMaterial()) }),
  };
  const out: string[] = [];
  let err = '';
  const sleeps: number[] = [];
  const sleep = (ms: number) => (sleeps.push(ms), new Promise<void>((r) => setTimeout(r, 1)));
  const code = await runWorkerLoop(settings, { fetch: fetchFn, sleep, out: (l) => out.push(l), err: (t) => void (err += t), claimKey: 'remote-claim-key-0123456789' });
  const clone = out.find((l) => / checkout /.test(l)) ? (err.match(/checkout: (\S+) on /)?.[1] ?? '') : '';
  return { code, out, err, calls: invocations(log), releases, releaseHeaders, begins, granted, clone, sleeps };
}

describe('orchestrator-worker (runWorkerLoop): a bound OpenCode route is enforced in the clone before the agent starts', () => {
  for (const name of ROUTE_CASES) {
    it(`${name}: debug config in the clone with the exact environment, then opencode run with the route, --pure, model and variant`, async () => {
      const o = await runScenario({ name });
      expect(o.code).toBe(0);
      expect(o.out.some((l) => / route-refused /.test(l))).toBe(false);
      expect(o.out.some((l) => / agent-start /.test(l))).toBe(true);
      const debug = o.calls.filter((c) => c.kind === 'debug-config');
      const runs = o.calls.filter((c) => c.kind === 'run');
      expect(debug).toHaveLength(1);
      expect(runs).toHaveLength(1);
      expect(o.calls.indexOf(debug[0]!)).toBeLessThan(o.calls.indexOf(runs[0]!));
      expect(debug[0]!.cwd).toBe(runs[0]!.cwd);
      // process.cwd() is the real path (/private/var on macOS).
      expect(runs[0]!.cwd).toBe(realpathSync(o.clone));
      expect(debug[0]!.config).toBe(runs[0]!.config);
      expect(debug[0]!.env).toEqual(runs[0]!.env);
      // The OpenCode MCP child inherits this environment: the launch identity and the shim's remote settings.
      expect(runs[0]!.env).toMatchObject({ ORCH_ACCESS: 'remote', ORCH_BRANCH: 'task/T1/l1', ORCH_LAUNCH_ID: 'L1', ORCH_TOKEN: 'launch-token', ORCH_WORKTREE: o.clone, ORCH_API: 'http://daemon.test' });
      const route = routeFor(name);
      const config = JSON.parse(runs[0]!.config!) as Record<string, any>;
      expect(config['provider']).toEqual({ [route.servingProvider]: route.providerBlock });
      expect(config['small_model']).toBe(route.model);
      expect(config['agent']).toEqual({ title: { disable: true } });
      expect(Object.keys(config['mcp'])).toEqual(['orchestrator']);
      const argv = runs[0]!.argv;
      expect(argv).toContain('--pure');
      expect(argv[argv.indexOf('-m') + 1]).toBe(route.model);
      if (route.variant) expect(argv[argv.indexOf('--variant') + 1]).toBe(route.variant);
      else expect(argv).not.toContain('--variant');
      if (name === 'local-controlled-medium') expect(config['provider'].vllm.options).toEqual({ baseURL: `http://127.0.0.1:${CAPTURE_PORT}/v1` });
      if (name === 'gateway-controlled-high') expect(config['provider'].openrouter.models['deepseek/deepseek-v4.1-flash-1017'].options.provider).toEqual({ only: ['deepinfra', 'novita'], allow_fallbacks: false, require_parameters: true });
      // The agent exited without a report: the ordinary release, not a route refusal.
      expect(o.releases.map((r) => String(r['reason']))).toEqual(['the agent exited without a report']);
    }, 60_000);
  }

  it('a legacy exact claim runs the custom command as before: no route, no check, no material', async () => {
    const o = await runScenario({ name: 'gateway-controlled-high', exact: true, material: null, template: (bin) => `${bin} run --model {model} --effort {effort} < {brief}` });
    expect(o.calls.filter((c) => c.kind === 'debug-config')).toEqual([]);
    const runs = o.calls.filter((c) => c.kind === 'run');
    expect(runs).toHaveLength(1);
    expect(runs[0]!.config).toBeUndefined();
    expect(runs[0]!.argv).toEqual(['run', '--model', 'openrouter/deepseek/deepseek-v4.1-flash-1017', '--effort', 'high']);
  }, 60_000);
});

describe('orchestrator-worker (runWorkerLoop): the first-start receipt after setup decides the start', () => {
  const cases: Array<[string, Scenario['receipt'], boolean, boolean]> = [
    ['a hold', { status: 200, body: { action: 'hold' } }, false, false],
    ['a lost reply', 'lost', false, true],
    ['a 401', { status: 401, body: {} }, false, true],
    ['a 503', { status: 503, body: {} }, false, true],
    ['an older daemon with no route (404)', { status: 404, body: {} }, true, false],
    ['a reconcile answer (a start already authorized to another consumer)', { status: 200, body: { action: 'reconcile' } }, false, false],
    ['an observe answer (an already-bound worker)', { status: 200, body: { action: 'observe' } }, false, false],
  ];
  for (const [name, receipt, starts, releases] of cases) {
    it(`${name}: ${starts ? 'starts the agent' : 'starts no agent'}${releases ? ' and hands the launch back' : ''}`, async () => {
      const o = await runScenario({ name: 'gateway-controlled-high', receipt });
      expect(o.out.some((l) => / agent-start /.test(l))).toBe(starts);
      expect(o.calls.filter((c) => c.kind === 'run')).toHaveLength(starts ? 1 : 0);
      const reasons = o.releases.map((r) => String(r['reason']));
      expect(reasons.includes('the daemon did not confirm that the launch may start')).toBe(releases);
      if (!starts && !releases) expect(reasons).toEqual([]);
      if (releases) expect(o.releaseHeaders).toEqual(['launch-token']);
      if (releases) expect(o.releases[0]).toMatchObject({ unstarted: true, attempt: o.begins[0]!['attempt'] });
      if (releases) expect(String(o.begins[0]!['attempt'])).toMatch(/^[A-Za-z0-9._:-]{8,100}$/);
    }, 60_000);
  }
});

describe('orchestrator-worker (runWorkerLoop): a lost reply to a first start the daemon granted', () => {
  let slice: SliceHarness | undefined;
  afterEach(async () => {
    await slice?.cleanup();
    slice = undefined;
  });
  it('hands the grant back unstarted with its own attempt, and the daemon returns the task uncharged', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'ppe-7-1-daemon-'));
    const repo = makeRepo(root);
    const bare = path.join(root, 'origin.git');
    gitIn(root, 'clone', '-q', '--bare', repo, bare);
    slice = await makeSlice({
      graph: 'nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }\n',
      dir: root,
      repo,
      config: {
        leaseTtlMs: 60_000,
        apiBaseUrl: 'http://orchestrator.example:8080',
        runner: { mode: 'pull', access: 'remote', claimWindowMs: 60_000 },
        git: { pushIntegration: true, originUrl: bare, fetchIntervalMs: 0 },
        health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 },
      } as never,
    });
    slice.store.setKv('run.destination', JSON.stringify({ value: 'remote-pool', source: 'file' }));
    await slice.orch.tick();
    const base = slice.orch.apiBaseUrl;
    const res = await fetch(`${base}/v1/claims`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workerId: 'w-1', access: 'remote', runner: 'claude-code', receiptKey: 'remote-receipt-key-0123456789' }) });
    const real = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(200);
    const o = await runScenario({ name: 'gateway-controlled-high', receipt: 'lost', daemon: { base, launchId: String(real['launchId']), token: String(real['token']) } });
    expect(o.granted.length).toBeGreaterThan(0);
    expect(o.granted.every((g) => (g as Record<string, unknown>)['action'] === 'spawn')).toBe(true);
    expect(new Set(o.begins.map((b) => b['attempt'])).size).toBe(1);
    expect(o.calls.filter((c) => c.kind === 'run')).toEqual([]);
    expect(o.releases).toHaveLength(1);
    expect(o.releases[0]).toMatchObject({ unstarted: true, attempt: o.begins[0]!['attempt'] });
    expect(slice.orch.entry('T1')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });
    expect(slice.store.getLaunch(String(real['launchId']))).toMatchObject({ status: 'ended' });
  }, 60_000);
});

describe('orchestrator-worker (runWorkerLoop): a verified provider limit when the status cannot be read', () => {
  const limited = (bin: string) => `${bin} run --model {model} --effort {effort} < {brief} | cat >/dev/null; printf '%s\\n' '{"type":"error","error":{"name":"APIError","data":{"statusCode":429,"message":"Rate limit reached. Please try again in 20s"}}}'`;
  it('still sends the scoped limit release, with the reset the message names', async () => {
    const o = await runScenario({ name: 'gateway-controlled-high', exact: true, material: null, statusCode: 503, template: limited });
    expect(o.releases).toHaveLength(1);
    expect(o.releases[0]).toMatchObject({ limit: { detail: expect.stringContaining('Rate limit reached') } });
    expect(o.releases[0]!['limit']).toMatchObject({ resetAfterMs: 20_000 });
    expect(o.releaseHeaders).toEqual(['launch-token']);
  }, 60_000);
  it('treats a 200 status with no worker or status data as unknown, not as an ended launch', async () => {
    const o = await runScenario({ name: 'gateway-controlled-high', exact: true, material: null, emptyStatus: true, template: limited });
    expect(o.releases).toHaveLength(1);
    expect(o.releases[0]!['limit']).toMatchObject({ resetAfterMs: 20_000 });
  }, 60_000);
  it('hands a verified limit to the daemon when the task runs with no launch listed for it, but sends nothing for another exit', async () => {
    const limit = await runScenario({ name: 'gateway-controlled-high', exact: true, material: null, successorStatus: true, template: limited });
    expect(limit.releases).toHaveLength(1);
    expect(limit.releases[0]!['limit']).toMatchObject({ resetAfterMs: 20_000 });
    const plain = await runScenario({ name: 'gateway-controlled-high', exact: true, material: null, successorStatus: true });
    expect(plain.releases).toEqual([]);
    const confirmed = await runScenario({ name: 'gateway-controlled-high', exact: true, material: null, successorStatus: 'confirmed', template: limited });
    expect(confirmed.releases).toEqual([]);
  }, 60_000);
  it('sends nothing for an exit that is no limit', async () => {
    const o = await runScenario({ name: 'gateway-controlled-high', exact: true, material: null, statusCode: 503 });
    expect(o.releases).toEqual([]);
  }, 60_000);
});

describe('orchestrator-worker (runWorkerLoop): refusals release the launch before the agent starts', () => {
  const cases: Array<[string, Scenario, RegExp]> = [
    ['no route material', { name: 'gateway-controlled-high', material: null }, /holds no OpenCode route material/],
    ['a custom command that is not opencode', { name: 'gateway-controlled-high', template: () => 'claude -p --model {model} < {brief}' }, /runs claude, not opencode/],
    ['a wrapper that changes the environment', { name: 'gateway-controlled-high', template: (bin) => `env OPENCODE_CONFIG=/tmp/x.json ${bin} run --pure -m {model} {variant} < {brief}` }, /runs env, not opencode/],
    ['a command without --pure', { name: 'gateway-omit', template: (bin) => `${bin} run -m {model} < {brief}` }, /would not run --pure/],
    ['a fixed model instead of {model}', { name: 'gateway-controlled-high', template: (bin) => `${bin} run --pure -m openrouter/deepseek/deepseek-v4.1-flash-1017 {variant} < {brief}` }, /names a model other than the \{model\} slot/],
    ['a command that sends an effort on an omission route', { name: 'gateway-omit', template: (bin) => `${bin} run --pure -m {model} --variant high < {brief}` }, /variant|effort/],
    ['pure off in the run settings', { name: 'local-controlled-medium', settings: { pure: false } }, /runs only under runner.opencode.pure/],
    ['a committed opencode.json that adds a fallback provider order', { name: 'gateway-controlled-high', files: { 'opencode.json': { provider: { openrouter: { options: { order: ['cheap-host'], allow_fallbacks: true } } } } } }, /provider.openrouter differs from the bound route/],
    ['a committed .opencode agent that sets reasoning options', { name: 'local-controlled-medium', files: { '.opencode/opencode.json': { agent: { build: { options: { reasoningEffort: 'high' } } } } } }, /agent.build.options adds request options/],
  ];
  // PPE repair 7.4: the route-command grammar bypasses, through this real worker path.
  for (const c of BYPASS_CASES) cases.push([`7.4 grammar: ${c.what}`, { name: c.name, template: c.template }, c.detail]);
  for (const [what, s, detail] of cases) {
    it(`${what}: route-refused, released, no agent-start and no opencode run`, async () => {
      const o = await runScenario(s);
      expect(o.code).toBe(0);
      expect(o.calls.filter((c) => c.kind === 'run')).toEqual([]);
      expect(o.out.some((l) => / route-refused L1 T1$/.test(l))).toBe(true);
      expect(o.out.some((l) => / agent-start /.test(l))).toBe(false);
      expect(o.releases).toHaveLength(1);
      expect(String(o.releases[0]!['reason'])).toMatch(/^the worker cannot enforce the bound OpenCode route: /);
      expect(String(o.releases[0]!['reason'])).toMatch(detail);
      expect(o.err).toMatch(detail);
    }, 60_000);
  }
});

describe('orchestrator-worker (runWorkerLoop): safe templates inside the 7.4 grammar still run on the bound route', () => {
  for (const c of SAFE_CASES) {
    it(`${c.what}: debug config, then opencode run with --pure and the bound model`, async () => {
      const o = await runScenario({ name: c.name, template: c.template });
      expect(o.out.some((l) => / route-refused /.test(l))).toBe(false);
      expect(o.out.some((l) => / agent-start /.test(l))).toBe(true);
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

describe('orchestrator-worker (runWorkerLoop): a worker that keeps refusing backs off between claims', () => {
  it('three refused launches: each released before the agent starts, with a growing backoff pause before each next claim', async () => {
    const o = await runScenario({ name: 'gateway-controlled-high', material: null, launches: 3 });
    expect(o.calls.filter((c) => c.kind === 'run')).toEqual([]);
    expect(o.out.filter((l) => / route-refused L1 T1$/.test(l))).toHaveLength(3);
    expect(o.releases).toHaveLength(3);
    // The pause after the first and second refusal (backoffMs 7, doubling); the third launch ends the loop (maxLaunches).
    expect(o.sleeps).toEqual([7, 14]);
  }, 60_000);

  it('a launch that ran is followed by the next claim with no pause', async () => {
    const o = await runScenario({ name: 'gateway-omit', launches: 2 });
    expect(o.calls.filter((c) => c.kind === 'run')).toHaveLength(2);
    expect(o.sleeps).toEqual([]);
  }, 60_000);
});

describe('orchestrator-worker settings: ORCH_WORKER_OPENCODE_ROUTES', () => {
  it('is parsed and validated (inline or _FILE, not both); unset leaves the settings unchanged', () => {
    const base = { ORCH_API: 'http://d', ORCH_WORKER_AGENT: 'scripted' };
    expect(workerSettings(base, () => 'h')).not.toHaveProperty('openCodeRoutes');
    expect(workerSettings({ ...base, ORCH_WORKER_OPENCODE_ROUTES: JSON.stringify(routeMaterial()) }, () => 'h').openCodeRoutes?.models).toHaveLength(3);
    expect(() => workerSettings({ ...base, ORCH_WORKER_OPENCODE_ROUTES: '{' })).toThrow(/ORCH_WORKER_OPENCODE_ROUTES: OpenCode route material is not JSON/);
    expect(() => workerSettings({ ...base, ORCH_WORKER_OPENCODE_ROUTES: JSON.stringify({ ...routeMaterial(), protocol: 2 }) })).toThrow(/route material is invalid/);
    expect(() => workerSettings({ ...base, ORCH_WORKER_OPENCODE_ROUTES: '{}', ORCH_WORKER_OPENCODE_ROUTES_FILE: '/r' })).toThrow(/not both/);
    const dangling = { ...routeMaterial(), models: [{ ...(routeMaterial()['models'] as Array<Record<string, unknown>>)[0]!, endpointPolicy: 'nowhere' }] };
    expect(() => workerSettings({ ...base, ORCH_WORKER_OPENCODE_ROUTES: JSON.stringify(dangling) })).toThrow(/names endpoint policy nowhere/);
  });
});

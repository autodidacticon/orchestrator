/**
 * The remote worker loop (`orchestrator-worker`) against a real daemon over HTTP, with a bare origin: loops run as
 * subprocesses, clone origin into their caches, and work remote launches with the scripted agent or a command-mode
 * agent. See specs/worker-pool.
 */
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { recordDestination } from '../fixtures/destinations/evidence.js';
import { repoRunId } from '../../src/runs/runDir.js';
import { setRunId } from '../../src/state/store.js';
import { cloneDirFor, gitOut } from '../../src/worker/clone.js';
import { gitIn, makeRepo, makeSlice, type SliceHarness, tsxCommand, tsxLoader } from './harness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const loopTs = path.resolve(here, '../../src/worker/loop.ts');
const fallbackAgent = path.resolve(here, '../agents/fallback-agent.ts');
const checkpointAgent = path.resolve(here, '../agents/checkpoint-agent.ts');
const shimSource = path.resolve(here, '../../src/agent/mcp-shim.ts');
const resumeAgent = path.resolve(here, '../agents/resume-agent.ts');

const harnesses: SliceHarness[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  for (const h of harnesses.splice(0)) await h.cleanup();
});

function fixture(): { dir: string; repo: string; bare: string } {
  // The real path: the agent's process.cwd() resolves symlinks (macOS /var -> /private/var).
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-worker-loop-')));
  const repo = makeRepo(dir);
  const bare = path.join(dir, 'origin.git');
  gitIn(dir, 'clone', '-q', '--bare', repo, bare);
  return { dir, repo, bare };
}

const remoteRun = (bare: string) => ({
  leaseTtlMs: 60_000,
  apiBaseUrl: 'http://orchestrator.example:8080',
  runner: { mode: 'pull' as const, access: 'remote' as const, claimWindowMs: 60_000 },
  git: { pushIntegration: true, originUrl: bare, fetchIntervalMs: 0 },
  health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 },
});

const node = (id: string, deps: string[] = []) => `  - { id: ${id}, deps: [${deps.join(', ')}], description: d, acceptanceCriteria: [a] }`;

interface LoopRun {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<number | null>;
  done: () => boolean;
}

function startLoop(h: SliceHarness, env: Record<string, string>): LoopRun {
  const child = spawn(process.execPath, ['--import', tsxLoader, loopTs], {
    env: { ...process.env, ORCH_API: h.orch.apiBaseUrl, ORCH_WORKER_BACKOFF_MS: '50', ORCH_WORKER_BACKOFF_MAX_MS: '400', ORCH_RETRY_WINDOW_MS: '5000', POD_NAME: '', ORCH_WORKER_ID: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let out = '';
  let err = '';
  let finished = false;
  child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr!.on('data', (d: Buffer) => (err += d.toString()));
  const exited = new Promise<number | null>((resolve) =>
    child.on('close', (code) => {
      finished = true;
      resolve(code);
    }),
  );
  return { child, stdout: () => out, stderr: () => err, exited, done: () => finished };
}

/** Tick the daemon until every loop has exited (the loops do the work over HTTP meanwhile). */
async function tickUntilExited(h: SliceHarness, loops: LoopRun[], timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!loops.every((l) => l.done())) {
    if (Date.now() > deadline) throw new Error(`loops did not exit:\n${loops.map((l) => `${l.stdout()}\n${l.stderr()}`).join('\n---\n')}`);
    await h.orch.tick();
    await new Promise((r) => setTimeout(r, 80));
  }
}

const lines = (text: string, event: string) => text.split('\n').filter((l) => l.split(' ').slice(2, 2 + event.split(' ').length).join(' ') === event);
const trailers = (bare: string) => gitIn(bare, 'log', '--first-parent', '--format=%(trailers:key=Orchestrator-Task,valueonly)', 'main').split('\n').map((s) => s.trim()).filter(Boolean);

describe('slice: the remote worker loop', () => {
  it('a relaunch after an accepted prerequisite starts the worker clone at the kept commit, so the saved diff is on disk', async () => {
    const f = fixture();
    const h = await makeSlice({ graph: `nodes:\n${node('T1')}`, dir: f.dir, repo: f.repo, fileGraph: true, config: remoteRun(f.bare) });
    harnesses.push(h);
    await h.orch.tick();
    const claim = await h.orch.claim({ workerId: 'w0', access: 'remote' });
    const first = h.store.getLaunch(String(claim.body['launchId']))!;
    const clone = path.join(f.dir, 'first-worker');
    gitIn(f.dir, 'clone', '-q', f.bare, clone);
    gitIn(clone, 'checkout', '-q', '-b', first.branch, first.baseSha);
    writeFileSync(path.join(clone, 'work.txt'), 'kept diff\n');
    gitIn(clone, 'add', 'work.txt');
    gitIn(clone, 'commit', '-q', '-m', 'work');
    const sealedSha = gitIn(clone, 'rev-parse', 'HEAD').trim();
    gitIn(clone, 'push', '-q', 'origin', `HEAD:refs/heads/${first.branch}`);
    expect(await h.orch.agentCall(first.launchId, first.token, 'prerequisite', { seq: 1, prerequisite: { kind: 'issue', ref: 'GH-7' }, message: 'waits on GH-7', sealedSha })).toMatchObject({ status: 200, body: { accepted: true } });
    expect((await fetch(`${h.orch.apiBaseUrl}/v1/proposals/T1-p1/accept`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(200);
    const closed = `${readFileSync(h.graphPath, 'utf8').trimEnd()}\n  - { id: GH-7, kind: external, issue: GH-7, done: true, deps: [] }\n`;
    expect((await fetch(`${h.orch.apiBaseUrl}/v1/graph`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: closed }) })).status).toBe(200);
    await h.orch.loadGraph();
    await h.orch.tick();

    const agentLog = path.join(f.dir, 'agent.log');
    const w = startLoop(h, {
      POD_NAME: 'w-1',
      ORCH_WORKER_AGENT: 'command',
      ORCH_WORKER_COMMAND: `${tsxCommand(resumeAgent)} {briefJson} {taskId} {launchId}`,
      ORCH_WORKER_CACHE: path.join(f.dir, 'cache'),
      ORCH_WORKER_MAX_LAUNCHES: '1',
      AGENT_LOG: agentLog,
      ORCH_RUNNER_ENV: 'AGENT_LOG',
    });
    await w.exited;
    const runs = readFileSync(agentLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(runs, w.stderr()).toEqual([expect.objectContaining({ taskId: 'T1', head: sealedSha, work: 'kept diff\n' })]);
  }, 90_000);

  it('two scripted loops work a three-task chain to done, publish each task once to origin, and exit 0 when the run is finished', async () => {
    const f = fixture();
    const tokens = { operator: randomUUID(), worker: randomUUID() };
    const operator = { headers: { authorization: `Bearer ${tokens.operator}` } };
    const h = await makeSlice({ graph: `nodes:\n${node('T1')}\n${node('T2', ['T1'])}\n${node('T3', ['T2'])}`, dir: f.dir, repo: f.repo, realVerifier: true, tokens, config: remoteRun(f.bare) });
    harnesses.push(h);
    setRunId(h.store, repoRunId(f.repo).runId);
    const cli = path.resolve(here, '../../src/operator/cli.ts');
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', tsxLoader, cli, 'run', '--url', h.orch.apiBaseUrl, '--repo', f.repo, '--destination', 'remote-pool'], { env: { ...process.env, ORCH_OPERATOR_TOKEN: tokens.operator } });
    expect(JSON.parse(stdout)).toMatchObject({ destination: { value: 'remote-pool' }, workspaceAccess: 'remote' });
    // A resumed run can still have an old coordinator-wide advertisement on disk.
    h.store.setKv('dispatch.capacity', '0');
    h.store.setKv('dispatch.profile', JSON.stringify({ runner: 'codex' }));
    const noCapacity = await fetch(`${h.orch.apiBaseUrl}/v1/dispatch/ready`, { method: 'POST',
      headers: { authorization: `Bearer ${tokens.worker}`, 'content-type': 'application/json' },
      body: JSON.stringify({ access: 'remote', capacity: 0, runner: 'codex' }) });
    expect(noCapacity.status).toBe(200);
    await h.orch.tick();
    const metrics = await (await fetch(`${h.orch.apiBaseUrl}/v1/metrics`, operator)).text();
    expect(metrics).toContain('orch_worker_demand{runner="claude-code",access="remote"} 1');
    const queued = await (await fetch(`${h.orch.apiBaseUrl}/v1/status`, operator)).json();
    expect(queued).toMatchObject({ destination: { queuedReason: expect.stringContaining('remote pool worker') } });
    expect((await h.orch.claim({ access: 'local', workerId: 'local' })).status).toBe(409);
    expect((await h.orch.claim({ access: 'remote', native: true, workerId: 'native' })).status).toBe(409);

    const cache = (n: number) => path.join(f.dir, `cache-${n}`);
    const w1 = startLoop(h, { ORCH_WORKER_TOKEN: tokens.worker, POD_NAME: 'w-1', ORCH_WORKER_TASK: 'T1', ORCH_WORKER_MAX_LAUNCHES: '1', ORCH_WORKER_AGENT: 'scripted', ORCH_WORKER_CACHE: cache(1) });
    await expect.poll(() => lines(w1.stdout(), 'claimed').length, { timeout: 10_000 }).toBe(1);
    const w2 = startLoop(h, { ORCH_WORKER_TOKEN: tokens.worker, POD_NAME: 'w-2', ORCH_WORKER_AGENT: 'scripted', ORCH_WORKER_CACHE: cache(2) });
    await tickUntilExited(h, [w1, w2]);
    expect(await w1.exited, w1.stderr()).toBe(0);
    expect(await w2.exited, w2.stderr()).toBe(0);

    for (const id of ['T1', 'T2', 'T3']) expect(h.orch.entry(id).status.kind).toBe('done');
    const status = (await (await fetch(`${h.orch.apiBaseUrl}/v1/status`, operator)).json()) as Record<string, unknown>;
    expect(status['finished']).toBe(true);
    // One trailer per task on origin's integration branch, each task once.
    expect(trailers(f.bare)).toEqual(['T3', 'T2', 'T1']);
    for (const id of ['T1', 'T2', 'T3']) {
      expect(h.store.listEvents({ kind: 'launch.claimed', taskId: id })).toHaveLength(1);
      const [launch] = h.store.listLaunches({ taskId: id });
      expect(launch?.usageUnavailableReason).toBe('No final worker usage received');
      expect(launch?.costUsd).toBeUndefined();
    }
    // Each README line the scripted agent appended is on origin's main.
    const readme = gitIn(f.bare, 'show', 'main:README.md');
    for (const id of ['T1', 'T2', 'T3']) expect(readme).toMatch(new RegExp(`^- ${id} by worker w-[12]$`, 'm'));

    // Exactly one `report accepted` line per task a loop worked; three in all.
    const accepted = [w1, w2].map((w) => lines(w.stdout(), 'report accepted'));
    const claimed = [w1, w2].map((w) => lines(w.stdout(), 'claimed'));
    for (let i = 0; i < 2; i++) {
      const workedTasks = claimed[i]!.map((l) => l.split(' ').at(-1));
      expect(new Set(workedTasks).size).toBe(workedTasks.length);
      expect(accepted[i]!.map((l) => l.split(' ').at(-1)).sort()).toEqual([...workedTasks].sort());
    }
    expect(accepted[0]!.length + accepted[1]!.length).toBe(3);
    expect([...accepted[0]!, ...accepted[1]!].map((l) => l.split(' ').at(-1)).sort()).toEqual(['T1', 'T2', 'T3']);
    // Every stdout line has the form `worker <id> <event> <launchId> <taskId>`.
    for (const [w, id] of [
      [w1, 'w-1'],
      [w2, 'w-2'],
    ] as const) {
      for (const l of w.stdout().trim().split('\n')) expect(l.startsWith(`worker ${id} `), l).toBe(true);
      expect(lines(w.stdout(), id === 'w-1' ? 'max-launches' : 'finished')).toHaveLength(1);
      expect(existsSync(cloneDirFor(cache(id === 'w-1' ? 1 : 2), f.bare))).toBe(true);
    }
  }, 120_000);

  it('runs independent A and B on remote replicas and publishes C after both', async () => {
    const f = fixture();
    // The scripted agents each append their own line. Retain both independent results.
    writeFileSync(path.join(f.repo, '.gitattributes'), 'README.md merge=union\n');
    gitIn(f.repo, 'add', '.gitattributes');
    gitIn(f.repo, 'commit', '-qm', 'Merge concurrent fixture records');
    gitIn(f.repo, 'push', f.bare, 'main');
    const tokens = { operator: randomUUID(), worker: randomUUID() };
    const h = await makeSlice({ graph: `nodes:\n${node('A')}\n${node('B')}\n${node('C', ['A', 'B'])}`,
      dir: f.dir, repo: f.repo, realVerifier: true, tokens, config: { ...remoteRun(f.bare), capacity: 2 } });
    harnesses.push(h);
    setRunId(h.store, repoRunId(f.repo).runId);
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', tsxLoader,
      path.resolve(here, '../../src/operator/cli.ts'), 'run', '--url', h.orch.apiBaseUrl,
      '--repo', f.repo, '--destination', 'remote-pool'], { env: { ...process.env, ORCH_OPERATOR_TOKEN: tokens.operator } });
    expect(JSON.parse(stdout)).toMatchObject({ destination: { value: 'remote-pool' }, workspaceAccess: 'remote' });
    // The issuing CLI has exited. Give one replica a single A and let the other take B and C.
    const loop = (id: string, extra = {}) => startLoop(h, { ORCH_WORKER_TOKEN: tokens.worker, POD_NAME: id,
      ORCH_WORKER_AGENT: 'scripted', ORCH_WORKER_CACHE: path.join(f.dir, id), ...extra });
    const a = loop('pool-a', { ORCH_WORKER_TASK: 'A', ORCH_WORKER_MAX_LAUNCHES: '1' });
    await h.orch.tick();
    await expect.poll(() => lines(a.stdout(), 'claimed').length, { timeout: 10000 }).toBe(1);
    const b = loop('pool-b');
    await tickUntilExited(h, [a, b]);
    expect(await a.exited, a.stderr()).toBe(0);
    expect(await b.exited, b.stderr()).toBe(0);
    const publications = trailers(f.bare);
    expect(publications[0]).toBe('C');
    expect(publications.sort()).toEqual(['A', 'B', 'C']);
    const workspace = (_task: string, worker: string) => cloneDirFor(path.join(f.dir, worker), f.bare);
    for (const id of ['A', 'B', 'C']) {
      expect(h.orch.entry(id).status.kind).toBe('done');
      const [l] = h.store.listLaunches({ taskId: id });
      expect(h.store.listEvents({ kind: 'launch.claimed', taskId: id })).toHaveLength(1);
      expect(existsSync(workspace(id, l!.worker!.id))).toBe(true);
      expect(l!.usageUnavailableReason).toBe('No final worker usage received');
    }
    recordDestination('remote-pool', h.store, workspace);
  }, 120_000);

  it('delivers private pool origins and launch credentials only with the owning receipt', async () => {
    const f = fixture();
    const operator = randomUUID();
    const worker = randomUUID();
    const privateOrigin = `https://fixture:${randomUUID()}@example.invalid/repo.git`;
    const config = remoteRun(f.bare);
    const h = await makeSlice({ dir: f.dir, repo: f.repo, graph: `nodes:\n${node('A')}\n${node('B')}\n${node('C')}`, tokens: { operator, worker },
      config: { ...config, capacity: 2, git: { ...config.git, workerOriginUrl: privateOrigin } } });
    harnesses.push(h);
    setRunId(h.store, 'private-pool');
    const post = async (route: string, body: Record<string, unknown>, bearer: string) => {
      const response = await fetch(h.orch.apiBaseUrl + route, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
        body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    expect((await post('/v1/run', { repo: f.repo, runId: 'private-pool', destination: 'remote-pool' }, operator)).status).toBe(200);
    await h.orch.tick();
    const inventory = { protocol: 1, runner: 'claude-code', inventory: [{ runner: 'claude-code', author: 'anthropic', model: 'claude-sonnet-4-6', effortControl: { kind: 'levels', levels: ['medium'] } }] };
    const preview = await post('/v1/claims/preview', { workerId: 'replica-a', access: 'remote', executionProfile: inventory }, worker);
    expect(preview.status).toBe(200);
    expect(preview.body.eligible).toEqual([]);
    const request = { workerId: 'replica-a', access: 'remote', receiptKey: randomUUID() };
    expect((await post('/v1/claims', request, '')).status).toBe(401);
    const own = await post('/v1/claims', request, worker);
    expect(own.status).toBe(200);
    const sibling = await post('/v1/claims', { ...request, workerId: 'replica-b', receiptKey: randomUUID() }, worker);
    expect(sibling.status).toBe(200);
    const excess = await post('/v1/claims', { ...request, workerId: 'replica-c', receiptKey: randomUUID() }, worker);
    expect(excess.status).toBe(409);
    expect(h.store.listLaunches({ status: ['live'] })).toHaveLength(2);
    expect(h.orch.entry('C').status.kind).toBe('unstarted');
    expect(own.body.repoUrl === privateOrigin).toBe(true);
    const brief = own.body.brief as Record<string, unknown>;
    expect(typeof brief.token).toBe('string');
    expect(brief.token === own.body.token).toBe(true);
    const repeat = await post('/v1/claims', request, worker);
    expect(repeat.body.token === own.body.token).toBe(true);
    const foreign = await post('/v1/claims', { ...request, receiptKey: randomUUID() }, worker);
    expect(foreign.status).toBe(409);
    const publicEvidence = JSON.stringify([h.store.listEvents(), h.orch.status(), foreign.body]);
    const assigned = JSON.stringify([brief, own.body.briefMarkdown]);
    for (const secret of [worker, operator, request.receiptKey, privateOrigin, String(sibling.body.token)]) {
      expect(assigned.includes(secret)).toBe(false);
      expect(publicEvidence.includes(secret)).toBe(false);
    }
    expect(assigned.includes(f.dir)).toBe(false);
    expect(publicEvidence.includes(String(own.body.token))).toBe(false);
    // Exercise a Git diagnostic containing the configured URL without contacting that origin.
    const error = await gitOut(f.repo, ['remote', 'get-url', privateOrigin]).then(() => '', (e: Error) => e.message);
    expect(error).toContain('[remote URL]');
    expect(error.includes(new URL(privateOrigin).password)).toBe(false);
    const release = await post(`/v1/launches/${own.body.launchId}/release`, { workerId: request.workerId }, worker);
    expect(release.status).toBe(403);
  });

  it('starts the branch of a launch whose claim carries carry.interrupted.headSha at that sha', async () => {
    const f = fixture();
    const h = await makeSlice({ graph: `nodes:\n${node('T1')}`, dir: f.dir, repo: f.repo, realVerifier: true, config: remoteRun(f.bare) });
    harnesses.push(h);
    await h.orch.tick();
    // An earlier worker claims T1, commits on the claimed branch, pushes it, and releases with keep through the API.
    const post = async (route: string, body: Record<string, unknown>) => {
      const res = await fetch(`${h.orch.apiBaseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const first = await post('/v1/claims', { workerId: 'w-0', access: 'remote' });
    expect(first.status).toBe(200);
    const priorLaunchId = String(first.body['launchId']);
    const priorBranch = String(first.body['branch']);
    const prior = path.join(f.dir, 'prior');
    gitIn(f.dir, 'clone', '-q', f.bare, prior);
    gitIn(prior, 'checkout', '-q', '-b', priorBranch, String(first.body['baseSha']));
    gitIn(prior, 'commit', '-q', '--allow-empty', '-m', 'work in progress');
    const headSha = gitIn(prior, 'rev-parse', 'HEAD');
    gitIn(prior, 'push', '-q', 'origin', `HEAD:refs/heads/${priorBranch}`);
    const released = await post(`/v1/launches/${priorLaunchId}/release`, { workerId: 'w-0', reason: 'pod stopping', keep: true, headSha });
    expect(released).toMatchObject({ status: 200, body: { ok: true, outcome: 'unstarted' } });
    expect(h.orch.entry('T1').status.kind).toBe('unstarted');
    if (released.body['kept'] !== true) {
      // A kept release of a remote launch is ORC-23: until it lands, the release above keeps nothing, so the interrupted
      // context is seeded as that release stores it, from the real launch, branch and pushed head.
      const interrupted = { priorLaunchId, priorBranch, headSha, reason: 'pod stopping', interruptions: 1 };
      h.store.setEntry('T1', { ...h.orch.entry('T1'), carry: { interrupted }, interruptions: 1 });
    }
    await h.orch.tick();

    const w = startLoop(h, { POD_NAME: 'w-1', ORCH_WORKER_AGENT: 'scripted', ORCH_WORKER_CACHE: path.join(f.dir, 'cache') });
    await tickUntilExited(h, [w]);
    expect(await w.exited, w.stderr()).toBe(0);
    const launch = h.store.listLaunches({ taskId: 'T1' }).find((l) => l.launchId !== priorLaunchId);
    expect(launch!.briefJson?.['context']).toMatchObject({ interrupted: { headSha, priorBranch } });
    expect(lines(w.stdout(), 'claimed').map((l) => l.split(' ')[3])).toEqual([launch!.launchId]);
    // The worker's commit on the launch branch has the interrupted head as its parent.
    expect(gitIn(f.bare, 'rev-parse', `refs/heads/${launch!.branch}^`)).toBe(headSha);
    expect(h.orch.entry('T1').status.kind).toBe('done');
    expect(lines(w.stdout(), 'report accepted')).toHaveLength(1);
  }, 120_000);

  describe('a fallback submit after the real shim asked for a prerequisite', () => {
    /** Forwards to the daemon; with `dropAccepted`, a prerequisite call that carries a sealed commit is answered by closing the connection after the daemon has handled it. */
    async function proxy(target: string, dropAccepted: boolean): Promise<{ url: string; close: () => Promise<void> }> {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = Buffer.concat(chunks);
          void fetch(`${target}${req.url}`, { method: req.method, headers: { 'content-type': 'application/json', ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) }, body: req.method === 'GET' ? undefined : body })
            .then(async (r) => {
              const text = await r.text();
              if (dropAccepted && req.url?.endsWith('/prerequisite') && body.toString().includes('"sealedSha"')) return req.socket.destroy();
              res.writeHead(r.status, { 'content-type': 'application/json' }).end(text);
            })
            .catch(() => req.socket.destroy());
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
    }

    async function run(mode: string) {
      const f = fixture();
      const h = await makeSlice({ graph: `nodes:\n${node('T1')}`, dir: f.dir, repo: f.repo, config: remoteRun(f.bare) });
      harnesses.push(h);
      await h.orch.tick();
      const via = await proxy(h.orch.apiBaseUrl, mode === 'lost');
      try {
        const w = startLoop(h, {
          POD_NAME: 'w-1',
          ORCH_WORKER_AGENT: 'command',
          ORCH_WORKER_COMMAND: `${tsxCommand(checkpointAgent)} {briefJson} {taskId} {launchId}`,
          ORCH_WORKER_CACHE: path.join(f.dir, 'cache'),
          ORCH_WORKER_MAX_LAUNCHES: '1',
          AGENT_MODE: mode,
          AGENT_SHIM_API: via.url,
          AGENT_SHIM_SOURCE: shimSource,
          ORCH_RUNNER_ENV: 'AGENT_MODE,AGENT_SHIM_API,AGENT_SHIM_SOURCE',
        });
        expect(await w.exited, w.stderr()).toBe(0);
        const [launch] = h.store.listLaunches({ taskId: 'T1' });
        const submitted = h.store.listEvents({ kind: 'agent.report', launchId: launch!.launchId }).filter((e) => e.payload?.['kind'] === 'submit');
        const clone = cloneDirFor(path.join(f.dir, 'cache'), f.bare);
        return { h, submitted, tip: gitIn(f.bare, 'rev-parse', `refs/heads/${launch!.branch}`).trim(), head: gitIn(clone, 'rev-parse', 'HEAD').trim(), kept: gitIn(clone, 'rev-parse', 'HEAD~1').trim() };
      } finally {
        await via.close();
      }
    }

    it('submits and publishes the newest commit after the daemon definitely refused the prerequisite', async () => {
      const r = await run('refused');
      expect(r.submitted).toHaveLength(1);
      expect(r.submitted[0]!.payload).toMatchObject({ sealedSha: r.head });
      expect(r.tip).toBe(r.head);
      expect(r.tip).not.toBe(r.kept);
      expect(r.h.store.listProposals({})).toHaveLength(0);
    }, 120_000);

    it('keeps the origin tip at the checkpoint, the typed block and no submit after the daemon accepted a prerequisite whose reply was lost', async () => {
      const r = await run('lost');
      expect(r.tip).toBe(r.kept);
      expect(r.tip).not.toBe(r.head);
      expect(r.h.orch.entry('T1').status).toMatchObject({ kind: 'blocked', reason: { kind: 'needsPrerequisite', prerequisite: { kind: 'issue', ref: 'GH-7' } } });
      expect(r.submitted).toHaveLength(0);
    }, 120_000);

    it.each(['other', 'none'])('pushes and submits the newest commit when the clone holds no checkpoint record for this launch (%s)', async (mode) => {
      const r = await run(mode);
      expect(r.submitted[0]!.payload).toMatchObject({ sealedSha: r.head });
      expect(r.tip).toBe(r.head);
    }, 120_000);
  });

  it('relays a fallback report.json the agent left, deletes it, and the task becomes submitted', async () => {
    const f = fixture();
    const h = await makeSlice({ graph: `nodes:\n${node('T1')}`, dir: f.dir, repo: f.repo, config: remoteRun(f.bare) });
    harnesses.push(h);
    await h.orch.tick();
    const cache = path.join(f.dir, 'cache');
    const w = startLoop(h, {
      POD_NAME: 'w-1',
      ORCH_WORKER_AGENT: 'command',
      ORCH_WORKER_COMMAND: `${tsxCommand(fallbackAgent)} {briefJson} {taskId} {launchId}`,
      ORCH_WORKER_CACHE: cache,
      ORCH_WORKER_MAX_LAUNCHES: '1',
      AGENT_LOG: path.join(f.dir, 'agent.log'),
      ORCH_RUNNER_ENV: 'AGENT_LOG',
    });
    // No tick while the loop runs: the verifier does not start, so the task stays submitted. A task under verification
    // holds the idle limit off, so the loop ends after its one launch.
    expect(await w.exited, w.stderr()).toBe(0);
    expect(h.orch.entry('T1').status.kind).toBe('submitted');
    const [launch] = h.store.listLaunches({ taskId: 'T1' });
    const report = h.store.listEvents({ kind: 'agent.report', launchId: launch!.launchId });
    expect(report).toHaveLength(1);
    // The loop pushed the branch and reported its HEAD as sealedSha.
    const tip = gitIn(f.bare, 'rev-parse', `refs/heads/${launch!.branch}`);
    expect(report[0]!.payload).toMatchObject({ kind: 'submit', seq: 1, sealedSha: tip });
    expect(existsSync(path.join(cloneDirFor(cache, f.bare), '.orchestrator', 'report.json'))).toBe(false);
    expect(lines(w.stdout(), 'relayed')).toHaveLength(1);
    expect(lines(w.stdout(), 'report accepted')).toHaveLength(1);
    expect(lines(w.stdout(), 'max-launches')).toHaveLength(1);
  }, 120_000);

  it('exits 0 with idle-exit after ORCH_WORKER_IDLE_EXIT_MS when nothing for its kinds is claimable, prepared, worked or verified', async () => {
    const f = fixture();
    // The one launch is for opencode; the loop claims claude-code only, and nothing is under verification.
    const h = await makeSlice({ graph: `nodes:\n${node('T1')}`, dir: f.dir, repo: f.repo, config: { ...remoteRun(f.bare), runner: { ...remoteRun(f.bare).runner, kind: 'opencode' as const } } });
    harnesses.push(h);
    await h.orch.tick();
    const [oc] = h.store.listLaunches({ taskId: 'T1' });
    expect(oc).toMatchObject({ status: 'claimable', runner: 'opencode' });
    const w = startLoop(h, { POD_NAME: 'w-1', ORCH_WORKER_AGENT: 'scripted', ORCH_WORKER_CACHE: path.join(f.dir, 'cache'), ORCH_WORKER_RUNNER: 'claude-code', ORCH_WORKER_IDLE_EXIT_MS: '1000' });
    expect(await w.exited, w.stderr()).toBe(0);
    expect(lines(w.stdout(), 'claimed')).toHaveLength(0);
    expect(lines(w.stdout(), 'idle-exit')).toHaveLength(1);
    expect(h.store.getLaunch(oc!.launchId)?.status).toBe('claimable');
  }, 120_000);

  it('reuses one clone for two launches in a row, and the second starts with a clean tree', async () => {
    const f = fixture();
    const h = await makeSlice({ graph: `nodes:\n${node('T1')}\n${node('T2')}`, dir: f.dir, repo: f.repo, config: remoteRun(f.bare) });
    harnesses.push(h);
    await h.orch.tick();
    const agentLog = path.join(f.dir, 'agent.log');
    const cache = path.join(f.dir, 'cache');
    const w = startLoop(h, {
      POD_NAME: 'w-1',
      ORCH_WORKER_AGENT: 'command',
      ORCH_WORKER_COMMAND: `${tsxCommand(fallbackAgent)} {briefJson} {taskId} {launchId}`,
      ORCH_WORKER_CACHE: cache,
      // Both tasks stay submitted, which holds the idle limit off: the loop ends after its two launches.
      ORCH_WORKER_MAX_LAUNCHES: '2',
      AGENT_LOG: agentLog,
      ORCH_RUNNER_ENV: 'AGENT_LOG',
    });
    expect(await w.exited, w.stderr()).toBe(0);
    const runs = readFileSync(agentLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(runs).toHaveLength(2);
    const clone = cloneDirFor(cache, f.bare);
    for (const r of runs) {
      expect(r['cwd']).toBe(clone);
      // The substituted {briefJson} is the clone's brief, whose worktree is the clone.
      expect(r['briefWorktree']).toBe(clone);
      expect(r['briefLaunchId']).toBe(r['launchId']);
      expect(r['env']).toEqual({ ORCH_LAUNCH_ID: r['launchId'], ORCH_WORKTREE: clone });
      const launch = h.store.getLaunch(String(r['launchId']))!;
      expect(r['branch']).toBe(launch.branch);
      expect(r['head']).toBe(launch.baseSha);
    }
    // The first agent left an untracked file, an untracked directory and an uncommitted change; the second saw none of it.
    // Only `.orchestrator/` is there besides the tracked files, ignored through the clone's .git/info/exclude.
    expect(runs[0]!['status']).toBe('!! .orchestrator/');
    expect(runs[1]!['status']).toBe('!! .orchestrator/');
    expect(readFileSync(path.join(clone, '.git', 'info', 'exclude'), 'utf8').split('\n')).toContain('/.orchestrator/');
    expect(existsSync(path.join(clone, `junk-${String(runs[0]!['taskId'])}.txt`))).toBe(false);
    expect(lines(w.stdout(), 'report accepted')).toHaveLength(2);
    for (const id of ['T1', 'T2']) expect(h.orch.entry(id).status.kind).toBe('submitted');
  }, 120_000);
});

describe('slice: the remote worker loop against a daemon with API tokens (GH-34)', () => {
  const tokens = { operator: 'op-token-0123456789', worker: 'wk-token-0123456789' };

  it('criterion 3: with ORCH_WORKER_TOKEN a scripted loop claims, reports with the launch token, reads the status and finishes; without it the claim is 401 and the loop exits 1', async () => {
    const f = fixture();
    const h = await makeSlice({ graph: `nodes:\n${node('T1')}`, dir: f.dir, repo: f.repo, realVerifier: true, config: remoteRun(f.bare), tokens });
    harnesses.push(h);
    await h.orch.tick();
    const denied = startLoop(h, { POD_NAME: 'w-0', ORCH_WORKER_AGENT: 'scripted', ORCH_WORKER_CACHE: path.join(f.dir, 'cache-0'), ORCH_WORKER_TOKEN: '' });
    expect(await denied.exited).toBe(1);
    expect(lines(denied.stdout(), 'claim-refused')).toHaveLength(1);
    const w = startLoop(h, { POD_NAME: 'w-1', ORCH_WORKER_AGENT: 'scripted', ORCH_WORKER_CACHE: path.join(f.dir, 'cache-1'), ORCH_WORKER_TOKEN: tokens.worker });
    await tickUntilExited(h, [w]);
    expect(await w.exited, w.stderr()).toBe(0);
    expect(h.orch.entry('T1').status.kind).toBe('done');
    expect(lines(w.stdout(), 'report accepted')).toHaveLength(1);
    expect(lines(w.stdout(), 'finished')).toHaveLength(1);
  }, 120_000);

  it('criterion 3: a command agent sees neither token in its environment; the loop releases its launch with the worker token', async () => {
    const f = fixture();
    const h = await makeSlice({ graph: `nodes:\n${node('T1')}`, dir: f.dir, repo: f.repo, config: remoteRun(f.bare), tokens });
    harnesses.push(h);
    await h.orch.tick();
    const envFile = path.join(f.dir, 'agent-env.txt');
    const w = startLoop(h, {
      POD_NAME: 'w-1',
      ORCH_WORKER_AGENT: 'command',
      ORCH_WORKER_COMMAND: `env > ${envFile}`,
      ORCH_WORKER_CACHE: path.join(f.dir, 'cache'),
      ORCH_WORKER_MAX_LAUNCHES: '1',
      ORCH_WORKER_TOKEN: tokens.worker,
      ORCH_OPERATOR_TOKEN: tokens.operator,
    });
    await tickUntilExited(h, [w]);
    expect(await w.exited, w.stderr()).toBe(0);
    const env = readFileSync(envFile, 'utf8');
    expect(env).toMatch(/^ORCH_TOKEN=/m);
    expect(env).not.toMatch(/^ORCH_WORKER_TOKEN=/m);
    expect(env).not.toMatch(/^ORCH_OPERATOR_TOKEN=/m);
    expect(env).not.toContain(tokens.worker);
    expect(env).not.toContain(tokens.operator);
    // The agent exited without a report: the loop read the status and released the launch, both with the worker token.
    expect(w.stderr()).not.toMatch(/\b401\b/);
    const launch = h.store.listLaunches({ taskId: 'T1' })[0]!;
    expect(launch.status).not.toBe('live');
    expect(h.store.listEvents({ kinds: ['operator.release'] }).map((e) => e.launchId)).toContain(launch.launchId);
  }, 120_000);
});

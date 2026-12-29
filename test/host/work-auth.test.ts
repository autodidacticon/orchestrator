import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { agentFailuresFile, fakeCodexCommand, loopDiagnostics, makeSlice, type SliceHarness, tsxCommand, tsxLoader } from '../slice/harness.js';
// @ts-expect-error a plain .mjs host script without type declarations
import { authHeaders, ownershipDetail, ownershipOf, RELEASE_GONE_REASON, usableStatus } from '../../hosts/codex/bin/work.mjs';

/**
 * GH-244: the local work loop (hosts/codex/bin/work.mjs) against a daemon with API tokens. The loop reads
 * GET /v1/status with its worker token, so a missing or stale ORCH_OPERATOR_TOKEN neither hides its launch nor makes
 * it run the same held launch again; an unreadable status is "unknown", never "gone"; and the operator-only event
 * stream answering 401 makes idle loops wait a poll interval, not spin. The fake opencode appends one line per start
 * to FAKE_STARTS, so a repeated execution of one launch id is counted, not overwritten.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const workMjs = path.resolve(here, '../../hosts/codex/bin/work.mjs');
const scripted = path.resolve(here, '../agents/scripted.ts');
const events = path.resolve(here, '../fixtures/opencode/events');

const WORKER = 'worker-token-0123456789abcdef';
const OPERATOR = 'operator-token-0123456789abcdef';
const STALE = 'stale-operator-token-0123456789';
const tokens = { worker: WORKER, operator: OPERATOR };

let h: SliceHarness | undefined;
let child: ChildProcess | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let proxyServer: http.Server | undefined;
afterEach(async () => {
  if (timer) clearInterval(timer);
  timer = undefined;
  child?.kill('SIGKILL');
  child = undefined;
  if (proxyServer) await new Promise((r) => proxyServer!.close(r));
  proxyServer = undefined;
  await h?.cleanup();
  h = undefined;
});

const FAKE = `import { appendFileSync, readFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
readFileSync(0, 'utf8');
const briefPath = path.join(process.cwd(), '.orchestrator', 'brief.json');
const brief = JSON.parse(readFileSync(briefPath, 'utf8'));
appendFileSync(process.env.FAKE_STARTS, JSON.stringify({ launchId: process.env.ORCH_LAUNCH_ID, taskId: brief.taskId, operatorToken: process.env.ORCH_OPERATOR_TOKEN ?? null, workerToken: process.env.ORCH_WORKER_TOKEN ?? null }) + '\\n');
const mode = brief.task.opencodeMode;
// locked: the recorded 'database is locked' startup failure (nothing of the agent ran).
if (mode === 'locked') {
  process.stderr.write(readFileSync(${JSON.stringify(path.join(events, 'K2.err'))}, 'utf8'));
  process.exit(1);
}
const lines = readFileSync(${JSON.stringify(path.join(events, 'H1.jsonl'))}, 'utf8').trimEnd().split('\\n');
writeSync(1, lines[0] + '\\n');
// noReport: the agent ran a turn and exited 0 without reporting.
if (mode === 'noReport') {
  for (const l of lines.slice(1)) writeSync(1, l + '\\n');
  process.exit(0);
}
// slow: a silent step first, so the loop's watcher reads status while the agent runs.
if (mode === 'slow') await new Promise((r) => setTimeout(r, 1500));
process.argv = [process.argv[0], ${JSON.stringify(scripted)}, briefPath];
const { finished } = await import(pathToFileURL(${JSON.stringify(scripted)}).href);
await finished;
for (const l of lines.slice(1)) writeSync(1, l + '\\n');
`;

function binDir(h: SliceHarness): string {
  const dir = path.join(h.dir, 'bin');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'fake-opencode.mjs'), FAKE);
  writeFileSync(path.join(dir, 'opencode'), `#!/bin/sh\nexec ${tsxCommand(path.join(dir, 'fake-opencode.mjs'))} "$@"\n`, { mode: 0o755 });
  return dir;
}

const startsFile = (h: SliceHarness) => path.join(h.dir, 'starts.jsonl');
function starts(h: SliceHarness): Array<{ launchId: string; taskId: string; operatorToken: string | null; workerToken: string | null }> {
  const f = startsFile(h);
  return existsSync(f) ? readFileSync(f, 'utf8').trimEnd().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}
/** How many times each launch id was started. */
function startCounts(h: SliceHarness): Map<string, number> {
  const m = new Map<string, number>();
  for (const s of starts(h)) m.set(s.launchId, (m.get(s.launchId) ?? 0) + 1);
  return m;
}

/** The loop's credentials, set explicitly: `undefined` removes the variable the test process may carry. */
function credEnv(c: { worker?: string; operator?: string }): Record<string, string | undefined> {
  return { ORCH_WORKER_TOKEN: c.worker, ORCH_OPERATOR_TOKEN: c.operator };
}

let loopStderr = '';
function startLoop(h: SliceHarness, url: string, args: string[], env: Record<string, string | undefined>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  loopStderr = '';
  const full: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${binDir(h)}${path.delimiter}${process.env['PATH'] ?? ''}`,
    FAKE_STARTS: startsFile(h),
    FAKE_AGENT_FAILURES: agentFailuresFile(h),
    ORCH_EXECUTION_PROFILE: '',
    ...env,
  };
  for (const [k, v] of Object.entries(full)) if (v === undefined) delete full[k];
  child = spawn(process.execPath, ['--import', tsxLoader, workMjs, '--url', url, ...args], { env: full as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout!.on('data', (d: Buffer) => (stdout += d.toString()));
  child.stderr!.on('data', (d: Buffer) => {
    stderr += d.toString();
    loopStderr = stderr;
  });
  const c = child;
  return new Promise((resolve) => c.on('close', (code) => resolve({ code, stdout, stderr })));
}

/**
 * A pass-through proxy in front of the daemon that answers `fail(method, path)` (a status code) instead of forwarding
 * when it returns one, and counts the requests by "METHOD path".
 */
async function proxy(target: string, fail: (method: string, p: string) => number | { status: number; body: string } | undefined): Promise<{ url: string; count: (key: string) => number }> {
  const counts = new Map<string, number>();
  proxyServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const p = (req.url ?? '/').split('?')[0]!;
    const key = `${req.method} ${p}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const injected = fail(req.method ?? 'GET', p);
    if (injected) {
      const answer = typeof injected === 'number' ? { status: injected, body: JSON.stringify({ error: `injected ${injected}` }) } : injected;
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(answer.body);
      return;
    }
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (req.headers.authorization) headers['authorization'] = req.headers.authorization;
      const r = await fetch(`${target}${req.url}`, { method: req.method, headers, body: req.method === 'GET' ? undefined : Buffer.concat(chunks) });
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch {
      res.writeHead(502);
      res.end('{}');
    }
  });
  await new Promise<void>((r) => proxyServer!.listen(0, '127.0.0.1', r));
  const port = (proxyServer.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, count: (key) => counts.get(key) ?? 0 };
}

const node = (mode?: string) => `nodes:\n  - { id: T1, title: One, description: d, acceptanceCriteria: [a], deps: [], behavior: commitAndSubmit${mode ? `, opencodeMode: ${mode}` : ''} }`;
const opencodePull = { runner: { mode: 'pull' as const, kind: 'opencode' as const } };
const ocArgs = (extra: string[]) => ['--runner', 'opencode', '--workers', '1', '--run-tag', 'oc', '--poll-ms', '300', ...extra];
const resultOf = (stdout: string) => JSON.parse(stdout.trim().split('\n').pop()!) as { outcomes: Array<{ launchId: string; result: string }> };
const releases = (h: SliceHarness) => h.store.listEvents({ kind: 'operator.release' }).map((e) => e.payload as { launchId?: string; keep?: boolean; reason?: string });

describe('work.mjs credentials and ownership (GH-244), units', () => {
  it('status takes the worker token when it is set, else the operator token; the event stream stays an operator route', () => {
    const both = { ORCH_WORKER_TOKEN: WORKER, ORCH_OPERATOR_TOKEN: STALE };
    expect(authHeaders('/v1/status', both)).toEqual({ authorization: `Bearer ${WORKER}` });
    expect(authHeaders('/v1/status', { ORCH_OPERATOR_TOKEN: OPERATOR })).toEqual({ authorization: `Bearer ${OPERATOR}` });
    expect(authHeaders('/v1/status', {})).toEqual({});
    expect(authHeaders('/v1/claims', both)).toEqual({ authorization: `Bearer ${WORKER}` });
    expect(authHeaders('/v1/launches/x/release', both)).toEqual({ authorization: `Bearer ${WORKER}` });
    expect(authHeaders('/v1/events?after=1', both)).toEqual({ authorization: `Bearer ${STALE}` });
    expect(authHeaders('/v1/events?after=1', { ORCH_WORKER_TOKEN: WORKER })).toEqual({});
  });

  it('ownership: an unreadable or unusable status is unknown, never gone', () => {
    const c = { launchId: 'L1', taskId: 'T1' };
    const body = (workers: unknown[], running: string[]) => ({ workers, byStatus: { running, waiting: [], submitted: [], done: [] } });
    expect(ownershipOf({ status: 200, body: body([{ id: 'w', launchId: 'L1', taskId: 'T1' }], ['T1']) }, 'w', c)).toBe('held');
    expect(ownershipOf({ status: 200, body: body([], ['T1']) }, 'w', c)).toBe('gone');
    expect(ownershipDetail({ status: 200, body: body([], ['T1']) }, 'w', c).open).toBe(true);
    expect(ownershipDetail({ status: 200, body: body([{ id: 'x', launchId: 'L2', taskId: 'T1' }], ['T1']) }, 'w', c).open).toBe(false);
    expect(ownershipDetail({ status: 200, body: { ...body([], ['T1']), liveLaunches: [{ launchId: 'L2', taskId: 'T1' }] } }, 'w', c).open).toBe(false);
    expect(ownershipDetail({ status: 200, body: { ...body([], ['T1']), liveLaunches: [{ taskId: 'T1' }] } }, 'w', c).open).toBe(true);
    expect(ownershipOf({ status: 200, body: body([{ id: 'w', launchId: 'L1', taskId: 'T1' }], []) }, 'w', c)).toBe('unknown');
    expect(ownershipOf({ status: 401, body: {} }, 'w', c)).toBe('unknown');
    expect(ownershipOf({ status: 500, body: {} }, 'w', c)).toBe('unknown');
    expect(ownershipOf(undefined, 'w', c)).toBe('unknown');
    // A 200 whose body is not JSON (the client reads it as {}) or lacks the lists is no evidence the launch ended.
    expect(ownershipOf({ status: 200, body: {} }, 'w', c)).toBe('unknown');
    expect(ownershipOf({ status: 200, body: { workers: [] } }, 'w', c)).toBe('unknown');
    expect(ownershipOf({ status: 200, body: { workers: [], byStatus: { running: 'T1' } } }, 'w', c)).toBe('unknown');
    expect(ownershipOf({ status: 200, body: { workers: {}, byStatus: {} } }, 'w', c)).toBe('unknown');
    // A list the body leaves out is empty, as the loop has always read it.
    expect(ownershipOf({ status: 200, body: { workers: [], byStatus: { running: [] } } }, 'w', c)).toBe('unknown');
    expect(ownershipOf({ status: 200, body: body([{ id: 'w' }], ['T1']) }, 'w', c)).toBe('unknown');
    expect(ownershipOf({ status: 200, body: { workers: [{ id: 'w', launchId: 'L1', taskId: 'T1' }], byStatus: { running: [], waiting: [], submitted: [], done: [], blocked: ['T1'] } } }, 'w', c)).toBe('unknown');
    expect(usableStatus(body([], []))).toBe(true);
    expect(usableStatus(null)).toBe(false);
  });

  it("only the daemon's own not-held 409 reasons confirm a released launch is gone", () => {
    // The texts of Orchestrator.release (src/loop/orchestrator.ts).
    expect(RELEASE_GONE_REASON.test('launch 0b6e-x is not a live claimed launch')).toBe(true);
    expect(RELEASE_GONE_REASON.test('launch 0b6e-x is superseded; task is running')).toBe(true);
    expect(RELEASE_GONE_REASON.test('injected 409')).toBe(false);
    expect(RELEASE_GONE_REASON.test('')).toBe(false);
  });
});

const CREDS = [
  ['no operator token', { worker: WORKER }],
  ['a stale operator token', { worker: WORKER, operator: STALE }],
] as const;

describe('work.mjs against a daemon with API tokens (GH-244)', () => {
  it('the daemon keeps the event stream operator-only and serves status to the worker token', async () => {
    h = await makeSlice({ graph: node(), config: opencodePull, tokens });
    const get = (p: string, t?: string) => fetch(`${h!.orch.apiBaseUrl}${p}`, { headers: t ? { authorization: `Bearer ${t}` } : {} }).then((r) => r.status);
    expect(await get('/v1/status', WORKER)).toBe(200);
    expect(await get('/v1/status', STALE)).toBe(401);
    expect(await get('/v1/events?after=0&limit=1', WORKER)).toBe(401);
    expect(await get('/v1/events?after=0&limit=1', STALE)).toBe(401);
    expect(await get('/v1/events?after=0&limit=1', OPERATOR)).toBe(200);
  });

  it.each(CREDS)('%s: the launch runs once and completes, and the loop stops by the status stop rule', async (_name, cred) => {
    h = await makeSlice({ graph: node(), config: opencodePull, tokens });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    timer = setInterval(() => void h?.orch.tick(), 100);
    const loop = startLoop(h, h.orch.apiBaseUrl!, ocArgs(['--idle-exit-ms', '20000', '--max-failures', '1']), credEnv(cred));
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000, loopDiagnostics(h, () => loopStderr, ['T1']));
    const out = await loop;
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(/stops: (the run is finished|nothing is claimable for opencode and the run waits on a human)/);
    expect([...startCounts(h).values()]).toEqual([1]);
    expect(resultOf(out.stdout).outcomes.map((o) => o.result)).toEqual(['started']);
    // Neither token reaches the agent.
    expect(starts(h).every((s) => s.workerToken === null && s.operatorToken === null)).toBe(true);
  }, 90_000);

  it.each(CREDS)('%s and a child that exits without a report: one execution, released without keep, the loop stops at --max-failures 1', async (_name, cred) => {
    h = await makeSlice({ graph: node('noReport'), config: opencodePull, tokens });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    timer = setInterval(() => void h?.orch.tick(), 100);
    const out = await startLoop(h, h.orch.apiBaseUrl!, ocArgs(['--idle-exit-ms', '20000', '--max-failures', '1']), credEnv(cred));
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(/opencode exited \(code 0\).*; no report/);
    expect(out.stderr).toMatch(/1 launches in a row ended without opencode running or reporting; this loop stops/);
    const counts = startCounts(h);
    expect(counts.size, out.stderr).toBe(1);
    expect([...counts.values()]).toEqual([1]);
    const [launchId] = [...counts.keys()];
    expect(resultOf(out.stdout).outcomes).toEqual([expect.objectContaining({ launchId, result: 'noReport' })]);
    const rel = releases(h);
    expect(rel.length).toBe(1);
    expect(rel[0]!.keep).toBe(false);
    expect(rel[0]!.reason).toMatch(/opencode exited without a report/);
    expect(h.store.getLaunch(launchId!)!.status).toBe('ended');
  }, 90_000);

  it.each(CREDS)('%s and a startup failure: each launch is started once and released with keep, bounded by --max-failures', async (_name, cred) => {
    h = await makeSlice({ graph: node('locked'), config: opencodePull, tokens });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    timer = setInterval(() => void h?.orch.tick(), 100);
    const out = await startLoop(h, h.orch.apiBaseUrl!, ocArgs(['--max-failures', '2']), credEnv(cred));
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(/2 launches in a row ended without opencode running or reporting/);
    const counts = startCounts(h);
    expect(counts.size, out.stderr).toBe(2);
    expect([...counts.values()]).toEqual([1, 1]);
    expect(resultOf(out.stdout).outcomes.map((o) => o.result)).toEqual(['contended', 'contended']);
    const rel = releases(h);
    expect(rel.length).toBe(2);
    expect(rel.every((r) => r.keep === true && /opencode failed to start: startupContended/.test(String(r.reason)))).toBe(true);
    expect(h.store.listLaunches().filter((l) => l.worker).every((l) => l.status === 'ended')).toBe(true);
  }, 90_000);

  it('idle with no operator token: the 401 event stream is logged once and claims are spaced by the poll interval, not a tight loop', async () => {
    // A codex-only run: nothing is ever claimable for this opencode loop.
    h = await makeSlice({ graph: node(), config: { runner: { mode: 'pull', kind: 'codex' } }, tokens });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const p = await proxy(h.orch.apiBaseUrl!, () => undefined);
    const t0 = Date.now();
    const out = await startLoop(h, p.url, ['--runner', 'opencode', '--workers', '1', '--run-tag', 'oc', '--poll-ms', '1000', '--idle-exit-ms', '3000'], credEnv({ worker: WORKER }));
    const elapsed = Date.now() - t0;
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(/stops: nothing claimable for opencode for 3000ms/);
    expect(out.stderr.match(/the event stream answered 401/g)?.length).toBe(1);
    // Each idle cycle waits the 1000ms poll interval plus 250ms; a loop without the wait would claim about four times a second.
    const claims = p.count('POST /v1/claims');
    expect(claims).toBeGreaterThanOrEqual(2);
    expect(claims).toBeLessThanOrEqual(Math.ceil(elapsed / 1250) + 1);
    // After the first 401 the loop stops asking the operator-only stream.
    expect(p.count('GET /v1/events')).toBe(1);
    expect(h.store.listLaunches({ status: 'claimable' }).length).toBe(1);
  }, 30_000);

  const UNUSABLE = [
    ['500', 500, /GET \/v1\/status -> 500/],
    ['200 with a body that is not JSON', { status: 200, body: '<html>not the daemon</html>' }, /GET \/v1\/status -> 200/],
    ['200 with an empty object', { status: 200, body: '{}' }, /GET \/v1\/status -> 200/],
  ] as const;

  it.each(UNUSABLE)('status %s while claims and release work: the ownership is unknown, the release confirms it, one execution, no success', async (_name, answer, logged) => {
    h = await makeSlice({ graph: node('noReport'), config: opencodePull, tokens });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const p = await proxy(h.orch.apiBaseUrl!, (m, path) => (m === 'GET' && path === '/v1/status' ? answer : undefined));
    timer = setInterval(() => void h?.orch.tick(), 100);
    const out = await startLoop(h, p.url, ocArgs(['--idle-exit-ms', '20000', '--max-failures', '1']), credEnv({ worker: WORKER, operator: OPERATOR }));
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(/ownership of launch \w+ cannot be confirmed/);
    expect(out.stderr).toMatch(logged);
    expect(out.stderr).toMatch(/; ownership unknown/);
    const counts = startCounts(h);
    expect([...counts.values()], out.stderr).toEqual([1]);
    const [launchId] = [...counts.keys()];
    // The release answered 200: the loop did hold it, so this is the no-report outcome, never 'started'.
    expect(resultOf(out.stdout).outcomes).toEqual([expect.objectContaining({ launchId, result: 'noReport' })]);
    expect(releases(h)).toEqual([expect.objectContaining({ keep: false })]);
    expect(h.store.getLaunch(launchId!)!.status).toBe('ended');
  }, 90_000);

  it.each([
    ['release 500', 500],
    ["a 409 that is not the daemon's not-held answer", 409],
  ] as const)('status unusable and %s: the launch is never executed twice, and the loop stops within --max-failures', async (_name, releaseAnswer) => {
    h = await makeSlice({ graph: node('noReport'), config: opencodePull, tokens });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const p = await proxy(h.orch.apiBaseUrl!, (m, path) => (m === 'GET' && path === '/v1/status' ? { status: 200, body: 'not json' } : /\/release$/.test(path) ? releaseAnswer : undefined));
    timer = setInterval(() => void h?.orch.tick(), 100);
    const out = await startLoop(h, p.url, ocArgs(['--idle-exit-ms', '20000', '--max-failures', '3']), credEnv({ worker: WORKER, operator: OPERATOR }));
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(/3 launches in a row ended without opencode running or reporting; this loop stops/);
    const counts = startCounts(h);
    expect([...counts.values()], out.stderr).toEqual([1]);
    const [launchId] = [...counts.keys()];
    // The daemon handed the still-held launch back twice; the loop released it each time and never ran it again.
    expect(resultOf(out.stdout).outcomes).toEqual([
      expect.objectContaining({ launchId, result: 'unconfirmed' }),
      expect.objectContaining({ launchId, result: 'repeated' }),
      expect.objectContaining({ launchId, result: 'repeated' }),
    ]);
    expect(p.count(`POST /v1/launches/${launchId}/release`)).toBe(3);
    // Each repeat is released as the first release was (the no-report disposition, without keep).
    expect(out.stderr.match(/released \(the opencode work loop already ran launch .*; keep false\)/g)?.length, out.stderr).toBe(2);
  }, 90_000);

  it('a 200 status with an unusable body while the agent runs: the watcher does not end the agent, which submits', async () => {
    h = await makeSlice({ graph: node('slow'), config: opencodePull, tokens });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const p = await proxy(h.orch.apiBaseUrl!, (m, path) => (m === 'GET' && path === '/v1/status' ? { status: 200, body: 'not json' } : undefined));
    timer = setInterval(() => void h?.orch.tick(), 100);
    const loop = startLoop(h, p.url, ocArgs(['--idle-exit-ms', '20000', '--max-failures', '1']), credEnv({ worker: WORKER, operator: OPERATOR }));
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000, loopDiagnostics(h, () => loopStderr, ['T1']));
    // With status unreadable the loop has no stop rule; it is ended here once the task is done.
    child?.kill('SIGTERM');
    await loop;
    expect(loopStderr).not.toMatch(/ending opencode/);
    // The watcher looked while the agent was silent (1.5s at --poll-ms 300), and the ownership reads followed.
    expect(p.count('GET /v1/status')).toBeGreaterThanOrEqual(4);
    expect([...startCounts(h).values()]).toEqual([1]);
    expect(h.store.listLaunches().length).toBe(1);
  }, 90_000);

  it('token-free local run (auth off, no tokens set): the launch runs once and completes', async () => {
    h = await makeSlice({ graph: node(), config: opencodePull });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    timer = setInterval(() => void h?.orch.tick(), 100);
    const loop = startLoop(h, h.orch.apiBaseUrl!, ocArgs(['--idle-exit-ms', '20000']), credEnv({}));
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000, loopDiagnostics(h, () => loopStderr, ['T1']));
    const out = await loop;
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).not.toMatch(/event stream answered/);
    expect([...startCounts(h).values()]).toEqual([1]);
  }, 90_000);
});

describe('the negotiated local Codex path with only the worker token valid (GH-244)', () => {
  const ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const PROFILE = { protocol: 1, runner: 'codex', inventory: [{ runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effortControl: { kind: 'levels', levels: ALL } }] };
  const POLICY = { mode: 'pull-equivalent', allowedTargets: [{ runner: 'claude-code', provider: 'anthropic' }, { runner: 'codex', provider: 'openai' }] };
  const pullEquivalent = { leaseTtlMs: 60_000, runner: { mode: 'pull' as const, claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never, codex: { command: fakeCodexCommand } } };

  it('a stale operator token: the loop negotiates, runs the bound launch once, completes it and stops by its preview verdict', async () => {
    h = await makeSlice({ graph: node(), tokens, config: pullEquivalent });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const profile = path.join(h.dir, 'codex-profile.json');
    writeFileSync(profile, JSON.stringify(PROFILE));
    timer = setInterval(() => void h?.orch.tick(), 100);
    const loop = startLoop(h, h.orch.apiBaseUrl!, ['--runner', 'codex', '--workers', '1', '--run-tag', 'cx', '--poll-ms', '300', '--execution-profile', profile, '--idle-exit-ms', '20000', '--max-failures', '1'], credEnv({ worker: WORKER, operator: STALE }));
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 90_000, loopDiagnostics(h, () => loopStderr, ['T1']));
    const out = await loop;
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(/cx-1: stops: .*\(this worker's preview verdict\)/);
    const launches = h.store.listLaunches();
    expect(launches.length).toBe(1);
    expect(launches[0]!.binding?.outcome).toBe('translated');
    expect(resultOf(out.stdout).outcomes.map((o) => o.result)).toEqual(['started']);
    expect(h.store.listEvents({ kind: 'operator.claim' }).every((e) => (e.payload as { negotiated?: boolean }).negotiated === true)).toBe(true);
  }, 120_000);
});

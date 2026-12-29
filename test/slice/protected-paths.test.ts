/**
 * #286: a green job whose diff modifies or deletes a file matching `verifier.protectedPaths` is held for the operator
 * instead of published. Real git, the real verifier and the daemon's HTTP routes.
 * See specs/integration-pipeline "Protected paths hold a green job".
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { gitIn, makeSlice, tsxLoader, type SliceHarness } from './harness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
let h: SliceHarness | undefined;
const scratch: string[] = [];
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ACCEPTANCE = [{ criterion: 'works', evidence: 'ran' }];
const PROTECTED = ['test/**', 'package.json'];

interface Work {
  files?: Record<string, string>;
  deleted?: string[];
}

/** A harness in which T0 adds `test/a.test.ts`, then T1 (after T0) does `work`. The check command appends to `checks.log`. */
async function slice(work: Work, opts: { protectedPaths?: string[]; secondLaunch?: Work; gate?: boolean; second?: string } = {}): Promise<{ checks: () => number; gate: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-protected-'));
  const dirFor = (name: string, launches: Work[]): string => {
    const d = path.join(dir, name);
    mkdirSync(d);
    launches.forEach((w, i) => writeFileSync(path.join(d, `${i + 1}.json`), JSON.stringify({ ...w, summary: `${name} work`, acceptance: ACCEPTANCE })));
    return d;
  };
  const second = opts.second ?? 'T1';
  const t0 = dirFor('t0', [{ files: { 'test/a.test.ts': 'l1\nl2\nl3\n', 'package.json': '{}\n' } }]);
  const t1 = dirFor('t1', opts.secondLaunch ? [work, opts.secondLaunch] : [work]);
  const log = path.join(dir, 'checks.log');
  const gate = path.join(dir, 'gate');
  const check = opts.gate ? `while [ -f ${gate} ]; do sleep 0.1; done; echo run >> ${log}` : `echo run >> ${log}`;
  h = await makeSlice({
    dir,
    graph: [
      'nodes:',
      `  - { id: T0, deps: [], behavior: "workFromDir:${t0}", acceptanceCriteria: [works] }`,
      `  - { id: ${JSON.stringify(second)}, deps: [T0], behavior: "workFromDir:${t1}", acceptanceCriteria: [works] }`,
    ].join('\n'),
    realVerifier: true,
    config: { leaseTtlMs: 60_000, checkCommand: check, ...(opts.protectedPaths ? { verifier: { protectedPaths: opts.protectedPaths } } : {}) },
  });
  return { checks: () => (readFileSync(log, 'utf8').match(/run/g) ?? []).length, gate };
}

const isHeld = (taskId = 'T1') => h!.store.listJobs({ taskId, status: 'held' }).length === 1;
const waitHeld = (taskId = 'T1') => h!.waitFor(() => isHeld(taskId), 60_000, { abort: () => h!.orch.entry(taskId).status.kind === 'done' ? `${taskId} was published` : undefined });
const post = async (route: string, body: Record<string, unknown> = {}) => {
  const res = await fetch(`${h!.orch.apiBaseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const status = async () => (await (await fetch(`${h!.orch.apiBaseUrl}/v1/status`)).json()) as Record<string, unknown>;
/** How many commits on main carry the task's task trailer and the launch trailer of its latest job, counted apart. */
const trailers = (task: string) => {
  const lines = gitIn(h!.repo, 'log', 'main', '--format=%B').split('\n');
  const launchId = h!.store.listJobs({ taskId: task }).at(-1)?.launchId;
  return { task: lines.filter((l) => l === `Orchestrator-Task: ${task}`).length, launch: lines.filter((l) => l === `Orchestrator-Launch: ${launchId}`).length };
};
const NONE_PUBLISHED = { task: 0, launch: 0 };
const PUBLISHED = { task: 1, launch: 1 };
const heldRefs = () => gitIn(h!.repo, 'for-each-ref', 'refs/orchestrator/held');

/** The MCP wait tool as a host's loop calls it, over stdio against the slice's daemon: a compact actionable wait that does not block. */
async function mcpCall(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const home = mkdtempSync(path.join(tmpdir(), 'orch-protected-mcp-'));
  scratch.push(home);
  const env = { ...(process.env as Record<string, string>), ORCH_HOME: home, ORCH_URL: h!.orch.apiBaseUrl!, ORCH_REMOTE: '1' };
  const client = new Client({ name: 'protected-paths-test', version: '0' });
  try {
    await client.connect(new StdioClientTransport({ command: 'node', args: ['--import', tsxLoader, path.resolve(here, '../../src/operator/mcp.ts'), ], env, stderr: 'pipe' }));
    const res = await client.callTool({ name, arguments: args });
    return JSON.parse((res as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;
  } finally {
    await client.close().catch(() => undefined);
  }
}

const actionableWait = (timeoutMs = 0) => mcpCall('wait', { until: 'actionable', compact: true, timeoutMs }) as Promise<{ matched: boolean; digest: Record<string, unknown> }>;

const EDIT: Work = { files: { 'test/a.test.ts': 'weakened\n' } };

describe('verifier.protectedPaths', () => {
  it('with the list unset a job that edits a test file publishes and the status gains no field', async () => {
    await slice(EDIT);
    await h!.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000);
    expect(await status()).not.toHaveProperty('heldForAccept');
    expect((await actionableWait()).digest).not.toHaveProperty('heldForAccept');
    expect(h!.store.listJobs({ status: 'held' })).toEqual([]);
  }, 90_000);

  it('holds a green job that modifies a protected file, names it in the status and the wait digest, and publishes nothing', async () => {
    const { checks } = await slice(EDIT, { protectedPaths: PROTECTED });
    const pending = actionableWait(60_000);
    await waitHeld();
    const job = h!.store.listJobs({ taskId: 'T1', status: 'held' })[0]!;
    expect(checks()).toBe(2);
    expect(h!.orch.entry('T1').status.kind).toBe('submitted');
    expect(trailers('T1')).toEqual(NONE_PUBLISHED);
    expect(gitIn(h!.repo, 'rev-parse', 'main')).toBe(job.held!.head);
    const expected = [{ taskId: 'T1', jobId: job.jobId, files: ['test/a.test.ts'] }];
    const s = await status();
    expect(s['heldForAccept']).toEqual(expected);
    expect(s['verifying']).toEqual([]);
    expect((s['workByKind'] as Record<string, { verdict: string }>)['claude-code']?.verdict).toBe('human');
    expect(h!.orch.quiescent()).toBe(true);
    expect(await pending).toMatchObject({ matched: true, digest: { heldForAccept: expected } });
    expect(await actionableWait()).toMatchObject({ matched: true, digest: { heldForAccept: expected } });
    expect(heldRefs()).toContain(`refs/orchestrator/held/${job.jobId}`);
    expect(h!.store.listEvents({ kind: 'verify.held' })).toMatchObject([{ taskId: 'T1', payload: { jobId: job.jobId, files: ['test/a.test.ts'] } }]);
    for (let i = 0; i < 5; i++) await h!.orch.tick();
    expect(isHeld()).toBe(true);
    expect(h!.orch.entry('T1').status.kind).toBe('submitted');
  }, 90_000);

  it('holds a job that deletes a protected file', async () => {
    await slice({ deleted: ['package.json'] }, { protectedPaths: PROTECTED });
    await waitHeld();
    expect(h!.store.listJobs({ taskId: 'T1', status: 'held' })[0]!.held!.files).toEqual(['package.json']);
  }, 90_000);

  it('publishes a job that only adds a file under a protected glob', async () => {
    await slice({ files: { 'test/b.test.ts': 'b\n' } }, { protectedPaths: PROTECTED });
    await h!.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000);
    expect(h!.store.listJobs({ status: 'held' })).toEqual([]);
    expect(trailers('T1')).toEqual(PUBLISHED);
  }, 90_000);

  it('accepting a held job whose head has not moved publishes the checked tree with the trailers and runs no second check', async () => {
    const { checks } = await slice(EDIT, { protectedPaths: PROTECTED });
    await waitHeld();
    const ran = checks();
    expect((await post('/v1/tasks/T1/accept-held')).status).toBe(200);
    await h!.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000);
    expect(checks()).toBe(ran);
    expect(trailers('T1')).toEqual(PUBLISHED);
    expect(gitIn(h!.repo, 'show', 'main:test/a.test.ts')).toBe('weakened');
    expect(h!.store.listJobs({ taskId: 'T1', status: 'published' })).toHaveLength(1);
    await h!.waitFor(() => heldRefs() === '', 30_000);
  }, 90_000);

  it('accepting a held job whose head moved rebases it and checks it again before publication', async () => {
    const { checks } = await slice(EDIT, { protectedPaths: PROTECTED });
    await waitHeld();
    const ran = checks();
    writeFileSync(path.join(h!.repo, 'other.txt'), 'other\n');
    gitIn(h!.repo, 'add', 'other.txt');
    gitIn(h!.repo, 'commit', '-q', '-m', 'move the head');
    const moved = gitIn(h!.repo, 'rev-parse', 'main');
    expect((await post('/v1/tasks/T1/accept-held')).status).toBe(200);
    await h!.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000);
    expect(checks()).toBe(ran + 1);
    expect(trailers('T1')).toEqual(PUBLISHED);
    expect(gitIn(h!.repo, 'rev-parse', 'main~1')).toBe(moved);
    expect(gitIn(h!.repo, 'show', 'main:test/a.test.ts')).toBe('weakened');
    expect(gitIn(h!.repo, 'show', 'main:other.txt')).toBe('other');
  }, 90_000);

  it('rejecting a held job fails the task with the reason, publishes nothing and puts the reason in the next brief', async () => {
    await slice(EDIT, { protectedPaths: PROTECTED });
    await waitHeld();
    expect((await post('/v1/tasks/T1/reject-held', { reason: '' })).status).toBe(409);
    expect(isHeld()).toBe(true);
    expect((await post('/v1/tasks/T1/reject-held', { reason: 'do not weaken the test; fix the code' })).status).toBe(200);
    await h!.waitFor(() => h!.store.listLaunches({ taskId: 'T1' }).some((l) => l.launchNo === 2), 60_000);
    expect(trailers('T1')).toEqual(NONE_PUBLISHED);
    expect(h!.store.listJobs({ taskId: 'T1', status: 'failed' })).toMatchObject([{ failureKind: 'heldRejected', output: 'do not weaken the test; fix the code' }]);
    const second = h!.store.listLaunches({ taskId: 'T1' }).find((l) => l.launchNo === 2)!;
    const brief = JSON.parse(readFileSync(path.join(second.worktree, '.orchestrator', 'brief.json'), 'utf8')) as { context?: { priorFailure?: { kind: string; message: string; detail?: { files: string[] } }; verifierOutput?: string } };
    expect(brief.context?.priorFailure).toMatchObject({ kind: 'heldRejected', message: 'do not weaken the test; fix the code', detail: { files: ['test/a.test.ts'] } });
    expect(brief.context?.verifierOutput).toBe('do not weaken the test; fix the code');
  }, 90_000);

  it('a held job survives a daemon restart and is published only by an accept', async () => {
    await slice(EDIT, { protectedPaths: PROTECTED });
    await waitHeld();
    const before = h!.store.listJobs({ taskId: 'T1', status: 'held' })[0]!;
    await h!.restart({ freshStore: true });
    for (let i = 0; i < 8; i++) {
      await h!.orch.tick();
      await new Promise((r) => setTimeout(r, 60));
    }
    expect(h!.store.listJobs({ taskId: 'T1' })).toMatchObject([{ jobId: before.jobId, status: 'held', held: before.held }]);
    expect(h!.orch.entry('T1').status.kind).toBe('submitted');
    expect(trailers('T1')).toEqual(NONE_PUBLISHED);
    expect((await status())['heldForAccept']).toEqual([{ taskId: 'T1', jobId: before.jobId, files: ['test/a.test.ts'] }]);
    expect((await post('/v1/tasks/T1/accept-held')).status).toBe(200);
    await h!.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000);
    expect(trailers('T1')).toEqual(PUBLISHED);
  }, 90_000);

  it('holds again, with the current change, when a recheck gives the accepted file a different change', async () => {
    const { checks } = await slice({ files: { 'test/a.test.ts': 'weakened\nl2\nl3\n' } }, { protectedPaths: PROTECTED });
    await waitHeld();
    const first = h!.store.listJobs({ taskId: 'T1', status: 'held' })[0]!;
    const ran = checks();
    writeFileSync(path.join(h!.repo, 'test', 'a.test.ts'), 'l1\nl2\nl3 moved\n');
    gitIn(h!.repo, 'commit', '-q', '-am', 'edit the protected file on the head');
    expect((await post('/v1/tasks/T1/accept-held')).status).toBe(200);
    await h!.waitFor(() => isHeld() && h!.store.listJobs({ taskId: 'T1', status: 'held' })[0]!.held!.fingerprint !== first.held!.fingerprint, 60_000);
    const again = h!.store.listJobs({ taskId: 'T1', status: 'held' })[0]!;
    expect(again.held).toMatchObject({ files: ['test/a.test.ts'] });
    expect(again.held).not.toHaveProperty('accepted');
    expect(checks()).toBe(ran + 1);
    expect(trailers('T1')).toEqual(NONE_PUBLISHED);
    expect(h!.orch.entry('T1').status.kind).toBe('submitted');
  }, 90_000);

  it('discards a hold that arrives after its task was cancelled, so no decision is offered for it', async () => {
    const { gate } = await slice(EDIT, { protectedPaths: PROTECTED, gate: true });
    await h!.waitFor(() => h!.orch.entry('T0').status.kind === 'done', 60_000);
    writeFileSync(gate, '');
    await h!.waitFor(() => h!.store.listJobs({ taskId: 'T1', status: 'checking' }).length === 1, 60_000);
    expect((await post('/v1/tasks/T1/cancel', { reason: 'no longer wanted' })).status).toBe(200);
    rmSync(gate);
    await h!.waitFor(() => h!.store.listJobs({ taskId: 'T1', status: 'dropped' }).length === 1, 60_000);
    expect(h!.store.listJobs({ status: 'held' })).toEqual([]);
    expect(await status()).not.toHaveProperty('heldForAccept');
    expect((await post('/v1/tasks/T1/accept-held')).status).toBe(409);
    expect(trailers('T1')).toEqual(NONE_PUBLISHED);
    await h!.waitFor(() => heldRefs() === '', 30_000);
  }, 90_000);

  it('discards a hold that returns for an earlier launch after the task was reopened and submitted again', async () => {
    const { gate } = await slice(EDIT, { protectedPaths: PROTECTED, gate: true, secondLaunch: EDIT });
    await h!.waitFor(() => h!.orch.entry('T0').status.kind === 'done', 60_000);
    writeFileSync(gate, '');
    await h!.waitFor(() => h!.store.listJobs({ taskId: 'T1', status: 'checking' }).length === 1, 60_000);
    const stale = h!.store.listJobs({ taskId: 'T1' })[0]!;
    expect((await post('/v1/tasks/T1/cancel', { reason: 'redo' })).status).toBe(200);
    expect((await post('/v1/tasks/T1/reopen')).status).toBe(200);
    await h!.waitFor(() => h!.store.listLaunches({ taskId: 'T1' }).some((l) => l.launchNo === 2) && h!.orch.entry('T1').status.kind === 'submitted', 60_000);
    rmSync(gate);
    await h!.waitFor(() => isHeld(), 60_000);
    const held = h!.store.listJobs({ taskId: 'T1', status: 'held' });
    const newest = h!.store.listLaunches({ taskId: 'T1' }).find((l) => l.launchNo === 2)!;
    expect(held).toMatchObject([{ launchId: newest.launchId }]);
    expect(h!.store.listJobs({ taskId: 'T1' }).find((j) => j.jobId === stale.jobId)).toMatchObject({ status: 'dropped' });
  }, 120_000);

  it('deletes the held ref once a rejected job has ended', async () => {
    await slice(EDIT, { protectedPaths: PROTECTED });
    await waitHeld();
    expect(heldRefs()).not.toBe('');
    expect((await post('/v1/tasks/T1/reject-held', { reason: 'no' })).status).toBe(200);
    await h!.waitFor(() => heldRefs() === '', 30_000);
  }, 90_000);

  it('reads the task in the route as a percent-encoded segment, as the MCP tools and the CLI send it', async () => {
    await slice(EDIT, { protectedPaths: PROTECTED });
    await waitHeld();
    expect((await post('/v1/tasks/T%31/accept-held')).status).toBe(200);
    await h!.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000);
  }, 90_000);

  it('accepts and rejects through the MCP tools for a task id that needs percent-encoding', async () => {
    await slice(EDIT, { protectedPaths: PROTECTED, second: 'T+1', secondLaunch: EDIT });
    await waitHeld('T+1');
    expect(await mcpCall('reject_held', { task: 'T+1', reason: 'not this edit' })).toMatchObject({ ok: true });
    await h!.waitFor(() => h!.store.listLaunches({ taskId: 'T+1' }).some((l) => l.launchNo === 2), 60_000);
    expect(h!.store.listJobs({ taskId: 'T+1', status: 'failed' })).toMatchObject([{ failureKind: 'heldRejected', output: 'not this edit' }]);
    await waitHeld('T+1');
    expect(await mcpCall('accept_held', { task: 'T+1' })).toMatchObject({ ok: true });
    await h!.waitFor(() => h!.orch.entry('T+1').status.kind === 'done', 60_000);
    expect(trailers('T+1')).toEqual(PUBLISHED);
  }, 120_000);

  it('answers 400 for a task segment with a malformed percent escape', async () => {
    await slice(EDIT, { protectedPaths: PROTECTED });
    await waitHeld();
    expect((await post('/v1/tasks/T%E0%A4%A/accept-held')).status).toBe(400);
    expect((await post('/v1/tasks/T%zz/reject-held', { reason: 'x' })).status).toBe(400);
    expect(isHeld()).toBe(true);
  }, 90_000);

  it('holds again when a recheck gives the accepted file the same content change under a different mode', async () => {
    await slice(EDIT, { protectedPaths: PROTECTED });
    await waitHeld();
    const first = h!.store.listJobs({ taskId: 'T1', status: 'held' })[0]!;
    gitIn(h!.repo, 'update-index', '--chmod=+x', 'test/a.test.ts');
    gitIn(h!.repo, 'commit', '-q', '-m', 'make the protected file executable');
    expect((await post('/v1/tasks/T1/accept-held')).status).toBe(200);
    await h!.waitFor(() => isHeld() && h!.store.listJobs({ taskId: 'T1', status: 'held' })[0]!.held!.fingerprint !== first.held!.fingerprint, 60_000);
    expect(h!.store.listJobs({ taskId: 'T1', status: 'held' })[0]!.held).not.toHaveProperty('accepted');
    expect(trailers('T1')).toEqual(NONE_PUBLISHED);
  }, 90_000);

  it('answers 409 for a task with no held job', async () => {
    await slice(EDIT, { protectedPaths: PROTECTED });
    expect((await post('/v1/tasks/T1/accept-held')).status).toBe(409);
    expect((await post('/v1/tasks/T1/reject-held', { reason: 'x' })).status).toBe(409);
  }, 30_000);
});

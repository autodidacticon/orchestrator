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
async function slice(work: Work, opts: { protectedPaths?: string[]; secondLaunch?: Work } = {}): Promise<{ checks: () => number }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-protected-'));
  const dirFor = (name: string, launches: Work[]): string => {
    const d = path.join(dir, name);
    mkdirSync(d);
    launches.forEach((w, i) => writeFileSync(path.join(d, `${i + 1}.json`), JSON.stringify({ ...w, summary: `${name} work`, acceptance: ACCEPTANCE })));
    return d;
  };
  const t0 = dirFor('t0', [{ files: { 'test/a.test.ts': 'a1\n', 'package.json': '{}\n' } }]);
  const t1 = dirFor('t1', opts.secondLaunch ? [work, opts.secondLaunch] : [work]);
  const log = path.join(dir, 'checks.log');
  h = await makeSlice({
    dir,
    graph: [
      'nodes:',
      `  - { id: T0, deps: [], behavior: "workFromDir:${t0}", acceptanceCriteria: [works] }`,
      `  - { id: T1, deps: [T0], behavior: "workFromDir:${t1}", acceptanceCriteria: [works] }`,
    ].join('\n'),
    realVerifier: true,
    config: { leaseTtlMs: 60_000, checkCommand: `echo run >> ${log}`, ...(opts.protectedPaths ? { verifier: { protectedPaths: opts.protectedPaths } } : {}) },
  });
  return { checks: () => (readFileSync(log, 'utf8').match(/run/g) ?? []).length };
}

const isHeld = (taskId = 'T1') => h!.store.listJobs({ taskId, status: 'held' }).length === 1;
const waitHeld = () => h!.waitFor(isHeld, 60_000, { abort: () => h!.orch.entry('T1').status.kind === 'done' ? 'T1 was published' : undefined });
const post = async (route: string, body: Record<string, unknown> = {}) => {
  const res = await fetch(`${h!.orch.apiBaseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const status = async () => (await (await fetch(`${h!.orch.apiBaseUrl}/v1/status`)).json()) as Record<string, unknown>;
const trailers = (task: string) => gitIn(h!.repo, 'log', 'main', '--format=%B').split('\n').filter((l) => l === `Orchestrator-Task: ${task}`).length;

/** The MCP wait tool, run over stdio against the slice's daemon as a remote one, with the digest as a client reads it. */
async function waitDigest(): Promise<Record<string, unknown>> {
  const home = mkdtempSync(path.join(tmpdir(), 'orch-protected-mcp-'));
  scratch.push(home);
  const env = { ...(process.env as Record<string, string>), ORCH_HOME: home, ORCH_URL: h!.orch.apiBaseUrl!, ORCH_REMOTE: '1' };
  const client = new Client({ name: 'protected-paths-test', version: '0' });
  try {
    await client.connect(new StdioClientTransport({ command: 'node', args: ['--import', tsxLoader, path.resolve(here, '../../src/operator/mcp.ts'), ], env, stderr: 'pipe' }));
    const res = await client.callTool({ name: 'wait', arguments: { until: 'any', afterSeq: 0, timeoutMs: 0 } });
    return (JSON.parse((res as { content: Array<{ text: string }> }).content[0]!.text) as { digest: Record<string, unknown> }).digest;
  } finally {
    await client.close().catch(() => undefined);
  }
}

const EDIT: Work = { files: { 'test/a.test.ts': 'weakened\n' } };

describe('verifier.protectedPaths', () => {
  it('with the list unset a job that edits a test file publishes and the status gains no field', async () => {
    await slice(EDIT);
    await h!.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000);
    expect(await status()).not.toHaveProperty('heldForAccept');
    expect(await waitDigest()).not.toHaveProperty('heldForAccept');
    expect(h!.store.listJobs({ status: 'held' })).toEqual([]);
  }, 90_000);

  it('holds a green job that modifies a protected file, names it in the status and the wait digest, and publishes nothing', async () => {
    const { checks } = await slice(EDIT, { protectedPaths: PROTECTED });
    await waitHeld();
    const job = h!.store.listJobs({ taskId: 'T1', status: 'held' })[0]!;
    expect(checks()).toBe(2);
    expect(h!.orch.entry('T1').status.kind).toBe('submitted');
    expect(trailers('T1')).toBe(0);
    expect(gitIn(h!.repo, 'rev-parse', 'main')).toBe(job.held!.head);
    const expected = [{ taskId: 'T1', jobId: job.jobId, files: ['test/a.test.ts'] }];
    expect((await status())['heldForAccept']).toEqual(expected);
    expect((await waitDigest())['heldForAccept']).toEqual(expected);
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
    expect(trailers('T1')).toBe(1);
  }, 90_000);

  it('accepting a held job whose head has not moved publishes the checked tree with the trailers and runs no second check', async () => {
    const { checks } = await slice(EDIT, { protectedPaths: PROTECTED });
    await waitHeld();
    const ran = checks();
    expect((await post('/v1/tasks/T1/accept-held')).status).toBe(200);
    await h!.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000);
    expect(checks()).toBe(ran);
    expect(trailers('T1')).toBe(1);
    expect(gitIn(h!.repo, 'show', 'main:test/a.test.ts')).toBe('weakened');
    expect(h!.store.listJobs({ taskId: 'T1', status: 'published' })).toHaveLength(1);
    expect(gitIn(h!.repo, 'for-each-ref', 'refs/orchestrator/held')).toBe('');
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
    expect(trailers('T1')).toBe(1);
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
    expect(trailers('T1')).toBe(0);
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
    await h!.restart();
    for (let i = 0; i < 8; i++) {
      await h!.orch.tick();
      await new Promise((r) => setTimeout(r, 60));
    }
    expect(h!.store.listJobs({ taskId: 'T1' })).toMatchObject([{ jobId: before.jobId, status: 'held', held: before.held }]);
    expect(h!.orch.entry('T1').status.kind).toBe('submitted');
    expect(trailers('T1')).toBe(0);
    expect((await status())['heldForAccept']).toEqual([{ taskId: 'T1', jobId: before.jobId, files: ['test/a.test.ts'] }]);
    expect((await post('/v1/tasks/T1/accept-held')).status).toBe(200);
    await h!.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000);
    expect(trailers('T1')).toBe(1);
  }, 90_000);

  it('answers 409 for a task with no held job', async () => {
    await slice(EDIT, { protectedPaths: PROTECTED });
    expect((await post('/v1/tasks/T1/accept-held')).status).toBe(409);
    expect((await post('/v1/tasks/T1/reject-held', { reason: 'x' })).status).toBe(409);
  }, 30_000);
});

import { spawnSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ApiServer } from '../../src/agent/server.js';
import { TOOL_NAMES } from '../../src/agent/mcp-shim.js';
import { formatEnvFile } from '../../src/runner/shim-command.js';
import { gitIn, makeSlice, single, tsxLoader, type SliceHarness } from './harness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const shim = path.resolve(here, '../../src/agent/mcp-shim.ts');

let h: SliceHarness | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close().catch(() => undefined);
  client = undefined;
  await h?.cleanup();
  h = undefined;
});

function parse(r: unknown): Record<string, unknown> {
  const content = (r as { content: Array<{ text: string }> }).content;
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

describe('MCP shim', () => {
  it('exposes five tools, forwards with the launch token, and retries through a daemon restart', async () => {
    h = await makeSlice({ graph: single('hang'), config: { leaseTtlMs: 60_000 } });
    await h.orch.tick();
    const l = h.launchOf('T1');
    client = new Client({ name: 'test', version: '0' });
    const transport = new StdioClientTransport({
      command: 'node',
      args: ['--import', tsxLoader, shim],
      env: { ...(process.env as Record<string, string>), ORCH_API: h.orch.apiBaseUrl, ORCH_LAUNCH_ID: l.launchId, ORCH_TOKEN: l.token, ORCH_RETRY_WINDOW_MS: '8000' },
      stderr: 'pipe',
    });
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());

    const hb = parse(await client.callTool({ name: 'heartbeat', arguments: { progress: 'hi' } }));
    expect(hb).toMatchObject({ status: 200, ok: true });
    expect(h.store.listEvents({ kind: 'agent.heartbeat' })[0]?.payload).toEqual({ progress: 'hi' });

    // a payload edit to the running task reaches the agent through the inbox tool
    h.source.set(single('hang', ', title: "renamed"'));
    await h.orch.tick();
    const inbox = parse(await client.callTool({ name: 'inbox', arguments: {} }));
    expect(inbox).toMatchObject({ status: 200, notices: [{ kind: 'payloadChanged', rev: h.orch.graph().rev }] });

    // restart the server on the same port while a call is in flight
    const port = h.server.port;
    await h.server.close();
    const pending = client.callTool({ name: 'log', arguments: { text: 'during restart', seq: 1 } });
    await new Promise((r) => setTimeout(r, 400));
    const server2 = new ApiServer(h.orch);
    await server2.listen(port);
    expect(parse(await pending)).toMatchObject({ status: 200, ok: true });
    expect(h.store.listEvents({ kind: 'agent.log' })[0]?.payload).toEqual({ text: 'during restart' });

    gitIn(l.worktree, 'commit', '-q', '--allow-empty', '-m', 'work');
    const rep = parse(await client.callTool({ name: 'report', arguments: { seq: 2, kind: 'submit', summary: 'via mcp' } }));
    expect(rep).toMatchObject({ status: 200, accepted: true });
    expect(h.orch.entry('T1').status.kind).toBe('submitted');
    await server2.close();
  }, 30_000);

  // See specs/worker-runners "Sandbox and commit policy".
  it('the report tool states the committed, clean worktree requirement only when the agent commits', async () => {
    const descriptions: Record<string, string> = {};
    for (const policy of ['unset', 'agent', 'daemon']) {
      const c = new Client({ name: 'test', version: '0' });
      const env: Record<string, string> = { ...(process.env as Record<string, string>), ORCH_API: 'http://127.0.0.1:1', ORCH_LAUNCH_ID: 'l', ORCH_TOKEN: 't' };
      delete env['ORCH_COMMIT_POLICY'];
      if (policy !== 'unset') env['ORCH_COMMIT_POLICY'] = policy;
      await c.connect(new StdioClientTransport({ command: 'node', args: ['--import', tsxLoader, shim], env, stderr: 'pipe' }));
      try {
        descriptions[policy] = (await c.listTools()).tools.find((t) => t.name === 'report')?.description ?? '';
      } finally {
        await c.close().catch(() => undefined);
      }
    }
    expect(descriptions['unset']).toContain('committed, clean worktree');
    expect(descriptions['agent']).toContain('committed, clean worktree');
    expect(descriptions['daemon']).not.toContain('committed, clean worktree');
    expect(descriptions['daemon']).toContain('the orchestrator commits');
  }, 30_000);

  // See specs/agent-protocol "Launch token scoping": the Codex runner passes the token in a 0600 file named on argv.
  it('started with --orch-env-file, forwards with the token from the file', async () => {
    h = await makeSlice({ graph: single('hang'), config: { leaseTtlMs: 60_000 } });
    await h.orch.tick();
    const l = h.launchOf('T1');
    const file = path.join(l.worktree, '.orchestrator', 'shim.env');
    writeFileSync(file, formatEnvFile({ ORCH_API: h.orch.apiBaseUrl, ORCH_LAUNCH_ID: l.launchId, ORCH_TOKEN: l.token, ORCH_RETRY_WINDOW_MS: '8000' }));
    chmodSync(file, 0o600);
    const env = { ...(process.env as Record<string, string>) };
    for (const k of ['ORCH_API', 'ORCH_LAUNCH_ID', 'ORCH_TOKEN', 'ORCH_RETRY_WINDOW_MS']) delete env[k];
    client = new Client({ name: 'test', version: '0' });
    await client.connect(new StdioClientTransport({ command: 'node', args: ['--import', tsxLoader, shim, '--orch-env-file', file], env, stderr: 'pipe' }));
    expect(parse(await client.callTool({ name: 'heartbeat', arguments: { progress: 'from env file' } }))).toMatchObject({ status: 200, ok: true });
    expect(h.store.listEvents({ kind: 'agent.heartbeat' })[0]?.payload).toEqual({ progress: 'from env file' });
  }, 30_000);

  it('fails fast naming the env file when it is missing', () => {
    const missing = path.join(here, 'no-such-dir', 'shim.env');
    const r = spawnSync('node', ['--import', tsxLoader, shim, '--orch-env-file', missing], { encoding: 'utf8', input: '', timeout: 20_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`--orch-env-file ${missing}: cannot read the shim env file (ENOENT)`);
  }, 30_000);

  // See specs/agent-protocol "Shim readiness announcement".
  it('announces readiness after initialize, persists across restart, is idempotent, rejects stale tokens, and does not reset stuck or lease timers', async () => {
    let now = 1_000_000;
    h = await makeSlice({
      graph: single('hang'),
      clock: () => now,
      config: { leaseTtlMs: 60_000, health: { stuckAfterMs: 5_000, stuckFailAfterMs: 0, reportGraceMs: 0 } },
    });
    await h.orch.tick();
    const l1 = h.launchOf('T1');
    now += 6_000;
    await h.orch.tick();
    const before = h.store.getLaunch(l1.launchId)!;
    const leaseBefore = h.orch.entry('T1').lease!.expiresAt;
    expect(before.stuckSince).toBeDefined();
    expect(before.shimReadyAt).toBeUndefined();

    const wrongToken = await fetch(`${h.orch.apiBaseUrl}/v1/launches/${l1.launchId}/ready`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-launch-token', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(wrongToken.status).toBe(401);
    expect(h.store.getLaunch(l1.launchId)!.shimReadyAt).toBeUndefined();

    now += 1_000;
    client = new Client({ name: 'test-ready', version: '0' });
    await client.connect(
      new StdioClientTransport({
        command: 'node',
        args: ['--import', tsxLoader, shim],
        env: { ...(process.env as Record<string, string>), ORCH_API: h.orch.apiBaseUrl, ORCH_LAUNCH_ID: l1.launchId, ORCH_TOKEN: l1.token, ORCH_RETRY_WINDOW_MS: '5000' },
        stderr: 'pipe',
      }),
    );
    for (const deadline = Date.now() + 5_000; h.store.getLaunch(l1.launchId)?.shimReadyAt === undefined; ) {
      if (Date.now() > deadline) throw new Error('timed out waiting for shimReadyAt');
      await new Promise((r) => setTimeout(r, 25));
    }

    const after = h.store.getLaunch(l1.launchId)!;
    expect(after.shimReadyAt).toBe(now);
    expect(after.progressAt).toBe(before.progressAt);
    expect(after.lastSignal).toBe(before.lastSignal);
    expect(after.stuckSince).toBe(before.stuckSince);
    expect(h.orch.entry('T1').lease!.expiresAt).toBe(leaseBefore);
    expect(h.store.listEvents({ kind: 'launch.shimReady', launchId: l1.launchId })).toHaveLength(1);

    now += 500;
    const duplicate = await fetch(`${h.orch.apiBaseUrl}/v1/launches/${l1.launchId}/ready`, {
      method: 'POST',
      headers: { authorization: `Bearer ${l1.token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ ok: true, recorded: false, shimReadyAt: after.shimReadyAt });
    expect(h.store.listEvents({ kind: 'launch.shimReady', launchId: l1.launchId })).toHaveLength(1);

    await h.restart();
    expect(h.store.getLaunch(l1.launchId)?.shimReadyAt).toBe(after.shimReadyAt);
    const l2 = h.store.listLaunches({ taskId: 'T1', status: 'live' })[0];
    if (l2 && l2.launchId !== l1.launchId) {
      const stale = await fetch(`${h.orch.apiBaseUrl}/v1/launches/${l1.launchId}/ready`, {
        method: 'POST',
        headers: { authorization: `Bearer ${l1.token}`, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(stale.status).toBe(401);
    }
  }, 30_000);

  it('announces readiness under ORCH_ACCESS=remote', async () => {
    const bare = path.join(here, `bare-${process.pid}-${Date.now()}.git`);
    h = await makeSlice({
      graph: single('hang'),
      config: {
        leaseTtlMs: 60_000,
        apiBaseUrl: 'http://127.0.0.1:1',
        runner: { mode: 'pull', access: 'remote', claimWindowMs: 60_000 },
        git: { pushIntegration: true, originUrl: bare, fetchIntervalMs: 0 },
      },
    });
    try {
      gitIn(h.dir, 'clone', '-q', '--bare', h.repo, bare);
      await h.orch.tick();
      const claimRes = await fetch(`${h.orch.apiBaseUrl}/v1/claims`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workerId: 'remote-w1', access: 'remote' }),
      });
      expect(claimRes.status).toBe(200);
      const claim = (await claimRes.json()) as { launchId: string; token: string; branch: string };
      client = new Client({ name: 'test-remote-ready', version: '0' });
      await client.connect(
        new StdioClientTransport({
          command: 'node',
          args: ['--import', tsxLoader, shim],
          env: {
            ...(process.env as Record<string, string>),
            ORCH_API: h.orch.apiBaseUrl,
            ORCH_LAUNCH_ID: claim.launchId,
            ORCH_TOKEN: claim.token,
            ORCH_RETRY_WINDOW_MS: '5000',
            ORCH_ACCESS: 'remote',
            ORCH_WORKTREE: h.repo,
            ORCH_BRANCH: claim.branch,
          },
          stderr: 'pipe',
        }),
      );
      await h.waitFor(() => h!.store.getLaunch(claim.launchId)?.shimReadyAt !== undefined);
      expect(h.store.getLaunch(claim.launchId)?.shimReadyAt).toBeDefined();
    } finally {
      spawnSync('rm', ['-rf', bare]);
    }
  }, 30_000);
});
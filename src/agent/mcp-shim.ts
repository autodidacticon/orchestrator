#!/usr/bin/env node
/**
 * MCP façade: a stdio MCP server exposing the six agent operations as tools
 * and forwarding them to the daemon's HTTP API with the launch token from the
 * environment. Retries through daemon restarts for the retry window.
 *
 * Env: ORCH_API, ORCH_LAUNCH_ID, ORCH_TOKEN, ORCH_RETRY_WINDOW_MS (default 120000),
 * ORCH_COMMIT_POLICY (agent | daemon, default agent). With ORCH_ACCESS=remote (a worker loop's clone) also
 * ORCH_WORKTREE and ORCH_BRANCH: a submit is checked, pushed and sealed by the shim (src/agent/remote-submit.ts). `--orch-env-file <path>` reads them
 * from a KEY=VALUE file over the process environment, so they need not be on argv. (Not
 * `--env-file`: Node 22 takes that flag from anywhere in argv, after the script too, and
 * loads or rejects the file itself.)
 */
import { readFileSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isEntrypoint } from '../entry.js';
import { parseEnvFile } from '../runner/shim-command.js';
import { PREREQUISITE_ACCEPTED_FILE, prerequisiteShape } from './contract.js';
import { prepareRemoteSubmit } from './remote-submit.js';

export interface ShimEnv {
  api: string;
  launchId: string;
  token: string;
  retryWindowMs: number;
  /** The launch's commit policy; absent means `agent`. See specs/worker-runners "Sandbox and commit policy". */
  commitPolicy?: 'agent' | 'daemon';
  /** Set when `ORCH_ACCESS=remote`: the clone (`ORCH_WORKTREE`) and the launch branch (`ORCH_BRANCH`) a submit pushes. */
  remote?: { worktree: string; branch: string };
}

export function envFromProcess(env = process.env): ShimEnv {
  const api = env['ORCH_API'];
  const launchId = env['ORCH_LAUNCH_ID'];
  const token = env['ORCH_TOKEN'];
  if (!api || !launchId || !token) throw new Error('ORCH_API, ORCH_LAUNCH_ID and ORCH_TOKEN are required');
  const base: ShimEnv = { api, launchId, token, retryWindowMs: Number(env['ORCH_RETRY_WINDOW_MS'] ?? 120_000), commitPolicy: env['ORCH_COMMIT_POLICY'] === 'daemon' ? 'daemon' : 'agent' };
  // ORCH_WORKTREE and ORCH_BRANCH are read only in remote mode: a spawned agent's environment carries ORCH_WORKTREE too.
  if (env['ORCH_ACCESS'] !== 'remote') return base;
  for (const name of ['ORCH_WORKTREE', 'ORCH_BRANCH']) if (!env[name]) throw new Error(`ORCH_ACCESS=remote needs ${name}`);
  return { ...base, remote: { worktree: env['ORCH_WORKTREE']!, branch: env['ORCH_BRANCH']! } };
}

/**
 * The environment the shim runs with: `--orch-env-file <path>` in argv layers the file over `env`. A missing
 * or unreadable file throws naming the path, so a misregistered shim fails at startup.
 */
export function envWithFile(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const i = argv.indexOf('--orch-env-file');
  if (i < 0) return env;
  const file = argv[i + 1];
  if (!file) throw new Error('--orch-env-file needs a path');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`--orch-env-file ${file}: cannot read the shim env file (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
  }
  return { ...env, ...parseEnvFile(text) };
}

/** The report tool's description in remote mode: the tool pushes the branch and names its tip. */
export const REMOTE_REPORT_DESCRIPTION =
  'Final report. kind=submit requires committed work and a clean clone: the tool pushes HEAD to the launch branch on origin (forced) and names the pushed commit as sealedSha. kind=fail gives up. seq must increase per call. After a 409 or 503 answer, fix the cause and send the same call again with the same seq.';

/** The report tool's description; the clean-worktree requirement holds only when the agent commits. */
export function reportDescription(commitPolicy: ShimEnv['commitPolicy'], remote?: ShimEnv['remote']): string {
  if (remote) return REMOTE_REPORT_DESCRIPTION;
  return commitPolicy === 'daemon'
    ? 'Final report. kind=submit hands in the worktree as it stands; the orchestrator commits uncommitted changes. kind=fail gives up. seq must increase per call.'
    : 'Final report. kind=submit requires a committed, clean worktree; kind=fail gives up. seq must increase per call.';
}

/** Forward one operation, retrying connection failures with backoff for the retry window. */
export async function forward(env: ShimEnv, op: string, body: Record<string, unknown>, method: 'GET' | 'POST' = 'POST'): Promise<{ status: number; body: unknown }> {
  const url = `${env.api}/v1/launches/${env.launchId}/${op}`;
  const deadline = Date.now() + env.retryWindowMs;
  let delay = 100;
  for (;;) {
    try {
      const res = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${env.token}`, 'content-type': 'application/json', 'x-orch-shim': '1' },
        body: method === 'POST' ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json() };
    } catch (err) {
      if (Date.now() + delay > deadline) throw err;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 2000);
    }
  }
}

/**
 * Post idempotent shim readiness after MCP `initialize` without blocking stdio.
 * Retries connection errors within `retryWindowMs` using an unref'd timer and stops on any HTTP response.
 * See specs/agent-protocol "Shim readiness announcement".
 */
export async function announceReady(env: ShimEnv, isClosed: () => boolean = () => false, onCancel?: (cancel: () => void) => void): Promise<boolean> {
  const url = `${env.api}/v1/launches/${encodeURIComponent(env.launchId)}/ready`;
  const deadline = Date.now() + env.retryWindowMs;
  let delay = 100;
  while (!isClosed()) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${env.token}`, 'content-type': 'application/json', 'x-orch-shim': '1' },
        body: '{}',
      });
      await res.text().catch(() => '');
      return res.status === 200;
    } catch {
      if (isClosed() || Date.now() + delay > deadline) return false;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        timer.unref?.();
        onCancel?.(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      delay = Math.min(delay * 2, 2000);
    }
  }
  return false;
}

export const TOOL_NAMES = ['heartbeat', 'report', 'block', 'prerequisite', 'inbox', 'log'] as const;

/**
 * The report tool: forwarded as it is, except a remote submit, which is checked, pushed and sealed here first. A
 * refusal here sends nothing to the daemon; the daemon's answer is returned unchanged.
 */
export async function report(env: ShimEnv, args: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  if (!env.remote || args['kind'] !== 'submit') return forward(env, 'report', args);
  const remote = env.remote;
  return serialized(() => remoteSubmit({ ...env, remote }, args));
}

/**
 * INVARIANT: one call at a time may probe, push and forward. A second terminal call that probed while the first was
 * still unacknowledged could otherwise move the kept branch after the first report accepted it.
 */
let terminal: Promise<unknown> = Promise.resolve();
function serialized<T>(run: () => Promise<T>): Promise<T> {
  const next = terminal.then(run, run);
  terminal = next.catch(() => undefined);
  return next;
}

/** EXTERNAL: a daemon older than the probe authenticates, then reads it as a submit without `sealedSha` and answers 400 naming that field (src/agent/seal.ts); only that answer lets the push go ahead, never another 400 or an authentication, ownership or not-running refusal. */
function isMissingSeal(res: { status: number; body: unknown }): boolean {
  return res.status === 400 && (res.body as { field?: unknown } | undefined)?.field === 'sealedSha';
}

async function remoteSubmit(env: ShimEnv & { remote: NonNullable<ShimEnv['remote']> }, args: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  const replay = await forward(env, 'report', { ...args, replayOnly: true });
  if (!isMissingSeal(replay) && (replay.status !== 404 || (replay.body as { error?: string } | undefined)?.error !== 'noStoredAcknowledgement')) return replay;
  const prepared = await prepareRemoteSubmit(env.remote.worktree, env.remote.branch);
  if (!prepared.ok) {
    const { ok: _ok, status, ...body } = prepared;
    return { status, body };
  }
  return forward(env, 'report', { ...args, sealedSha: prepared.sealedSha });
}

/** The prerequisite tool: a remote launch's work is checked, pushed and sealed here first, as for a submit; the daemon's answer is returned unchanged. A repeated call asks the daemon for its stored acknowledgement first, and only a live, authenticated launch with none stored is pushed for, so a retry or a stale report never moves the saved branch. */
export async function prerequisite(env: ShimEnv, args: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  if (!env.remote) return forward(env, 'prerequisite', args);
  const remote = env.remote;
  return serialized(() => remotePrerequisite({ ...env, remote }, args));
}

async function remotePrerequisite(env: ShimEnv & { remote: NonNullable<ShimEnv['remote']> }, args: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  const replay = await forward(env, 'prerequisite', { ...args, replayOnly: true });
  if (replay.status !== 404 || (replay.body as { error?: string } | undefined)?.error !== 'noStoredAcknowledgement') return keepCheckpoint(env, replay);
  const prepared = await prepareRemoteSubmit(env.remote.worktree, env.remote.branch);
  if (!prepared.ok) {
    const { ok: _ok, status, ...body } = prepared;
    return { status, body };
  }
  await recordCheckpoint(env.remote.worktree, env.launchId, prepared.sealedSha);
  const res = await forward(env, 'prerequisite', { ...args, sealedSha: prepared.sealedSha });
  if (refusedSeal(res)) await rm(path.join(env.remote.worktree, '.git', PREREQUISITE_ACCEPTED_FILE), { force: true });
  return keepCheckpoint(env, res);
}

/** INVARIANT: the record is replaced by rename, so an exit path reading it never sees it empty, and rewriting the same commit changes nothing. */
async function recordCheckpoint(worktree: string, launchId: string, sha: string): Promise<void> {
  const file = path.join(worktree, '.git', PREREQUISITE_ACCEPTED_FILE);
  const record = `${launchId} ${sha}\n`;
  if ((await readFile(file, 'utf8').catch(() => undefined)) === record) return;
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, record);
  await rename(tmp, file);
}

/** A definite refusal records nothing at the daemon: any 4xx, or the 503 of a seal whose origin could not be read. Other 5xx answers and lost replies stay unknown. */
function refusedSeal(res: { status: number; body: unknown }): boolean {
  if (res.status >= 400 && res.status < 500) return true;
  const error = (res.body as { error?: unknown } | undefined)?.error;
  return res.status === 503 && (error === 'originUnreachable' || error === 'originRefused');
}

/**
 * INVARIANT: the marker is written before the prerequisite is sent and kept unless the daemon definitely refuses it, so a
 * lost acknowledgement still protects a checkpoint the daemon may have accepted. It names the launch, so a later launch
 * in the same clone is not bound by it. A replayed acknowledgement writes it too.
 */
async function keepCheckpoint(env: ShimEnv & { remote: NonNullable<ShimEnv['remote']> }, res: { status: number; body: unknown }): Promise<{ status: number; body: unknown }> {
  const ack = res.body as { accepted?: unknown; sealedSha?: unknown } | undefined;
  if (ack?.accepted !== true || typeof ack.sealedSha !== 'string') return res;
  await recordCheckpoint(env.remote.worktree, env.launchId, ack.sealedSha);
  return res;
}

export async function startShim(env: ShimEnv): Promise<void> {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const server = new McpServer({ name: 'orchestrator-agent-api', version: '0.8.0' });
  const text = (r: { status: number; body: unknown }) => ({
    content: [{ type: 'text' as const, text: JSON.stringify({ status: r.status, ...(typeof r.body === 'object' && r.body ? (r.body as object) : { body: r.body }) }) }],
    isError: r.status >= 400,
  });

  server.registerTool('heartbeat', { description: 'Renew the lease and report progress; a changed progress text counts as progress for stuck detection.', inputSchema: { progress: z.string().optional() } }, async (args) => text(await forward(env, 'heartbeat', args)));
  server.registerTool(
    'report',
    {
      description: reportDescription(env.commitPolicy, env.remote),
      inputSchema: {
        seq: z.number().int().nonnegative(),
        kind: z.enum(['submit', 'fail']),
        summary: z.string().optional(),
        interfaces: z.array(z.string()).optional(),
        decisions: z.array(z.string()).optional(),
        deviations: z.array(z.string()).optional(),
        followUps: z.array(z.string()).optional(),
        tests: z.array(z.string()).optional(),
        acceptance: z.array(z.object({ criterion: z.string(), evidence: z.string() })).optional(),
        noChanges: z.object({ justification: z.string() }).optional(),
        proposals: z
          .array(z.object({ title: z.string(), description: z.string(), acceptanceCriteria: z.array(z.string()), deps: z.array(z.string()).optional(), scope: z.array(z.string()).optional(), labels: z.array(z.string()).optional() }))
          .optional()
          .describe('Follow-up tasks you discovered; a human accepts them into the graph. followUps stays free text.'),
        tried: z.string().optional(),
        why: z.string().optional(),
        whatWouldUnblock: z.string().optional(),
      },
    },
    async (args) => text(await report(env, args)),
  );
  server.registerTool(
    'block',
    {
      description: 'Ask a human a question and wait for the answer. Returns {answer} or {timeout:true}.',
      inputSchema: {
        seq: z.number().int().nonnegative(),
        kind: z.enum(['needsDecision', 'needsAccess', 'impossible', 'dependencyCancelled', 'outOfScope', 'insufficientSpec', 'milestoneRejected']),
        message: z.string(),
        options: z.array(z.string()).optional(),
      },
    },
    async (args) => text(await forward({ ...env, retryWindowMs: Math.max(env.retryWindowMs, 24 * 3600_000) }, 'block', args)),
  );
  server.registerTool(
    'prerequisite',
    {
      description:
        'Report that your task first needs another task or an outside issue, and stop. Your work so far is committed and kept; the task is blocked and frees its slot, and the dependency is proposed for the operator to accept, after which the task waits for it and then resumes from your branch. Use it only when the work cannot proceed without that; do not use it for a question (block) or a follow-up (report proposals). Needs a committed, clean worktree when you commit yourself. seq must increase per call.',
      inputSchema: prerequisiteShape,
    },
    async (args) => text(await prerequisite(env, args)),
  );
  server.registerTool('inbox', { description: 'Fetch pending notices from the orchestrator: stuck (no progress observed), nudge (a message from the operator), baseMoved (the integration branch advanced; head and files). Check after long steps.', inputSchema: {} }, async () => text(await forward(env, 'inbox', {}, 'GET')));
  server.registerTool('log', { description: 'Append a log line to the launch log.', inputSchema: { text: z.string(), seq: z.number().int().optional() } }, async (args) => text(await forward(env, 'log', args)));

  const transport = new StdioServerTransport();
  let closed = false;
  let announced = false;
  let cancelRetry: (() => void) | undefined;
  const triggerAnnounce = () => {
    if (announced || closed) return;
    announced = true;
    void announceReady(
      env,
      () => closed,
      (cancel) => {
        cancelRetry = cancel;
      },
    );
  };
  const rawSend = transport.send.bind(transport);
  transport.send = async (message: Parameters<typeof rawSend>[0]) => {
    await rawSend(message);
    const res = (message as { result?: unknown }).result;
    if (res && typeof res === 'object' && 'protocolVersion' in res && 'serverInfo' in res) triggerAnnounce();
  };
  const prevInit = server.server.oninitialized;
  server.server.oninitialized = () => {
    prevInit?.();
    triggerAnnounce();
  };
  await server.connect(transport);
  const prevClose = transport.onclose;
  transport.onclose = () => {
    closed = true;
    cancelRetry?.();
    prevClose?.();
  };
}

export const USAGE = `orchestrator-mcp-shim: MCP façade for an agent launch.

  orchestrator-mcp-shim [--orch-env-file <path>]

A stdio MCP server exposing heartbeat, report, block, prerequisite, inbox, and log, forwarded
to the daemon with the launch token. Env: ORCH_API, ORCH_LAUNCH_ID, ORCH_TOKEN,
ORCH_RETRY_WINDOW_MS, read from --orch-env-file (KEY=VALUE lines) when given. The
orchestrator writes this into each launch's mcp.json (Claude Code) or shim.env (Codex).

Remote mode (the worker loop's mcp.json): ORCH_ACCESS=remote with ORCH_WORKTREE (the
clone) and ORCH_BRANCH (the launch branch). A report with kind submit then checks the
clone is clean (409 dirtyWorktree), pushes HEAD to the branch on origin (503
pushFailed), and adds the pushed commit as sealedSha before it is forwarded.
`;

const isEntry = isEntrypoint(import.meta.url);
if (isEntry && (process.argv.includes('--help') || process.argv.includes('-h'))) {
  process.stdout.write(USAGE);
} else if (isEntry) {
  Promise.resolve()
    .then(() => startShim(envFromProcess(envWithFile(process.argv.slice(2)))))
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}

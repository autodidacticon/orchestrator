import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { MAX_BODY_BYTES } from '../agent/server.js';
import { LEGACY_RUNNER_MODES } from '../config.js';
import { destinations } from '../runs/destination.js';
import { remoteDaemonUrl, startDaemon } from '../runs/lifecycle.js';
import type { ConfigReport } from '../runs/resolve.js';
import { orchHome, readRepoFile, repoRunId, RUN_ID_PATTERN } from '../runs/runDir.js';
import { threadIdSchema } from './codex-usage.js';

export type Reply = { status: number; body: Record<string, unknown> };
export interface RunClient {
  repo(): Promise<string>;
  call(method: 'GET' | 'POST' | 'PUT', route: string, body?: Record<string, unknown>, timeoutMs?: number, headers?: Record<string, string>): Promise<Reply>;
  attachSession?(threadId: string): Promise<Reply>;
}

export async function importGraph(
  { path: file, ...args }: { path?: string; nodes?: Record<string, unknown>[]; content?: string },
  c: RunClient,
  onlyIfEmpty = false,
): Promise<Reply> {
  const condition = onlyIfEmpty ? { onlyIfEmpty: true } : {};
  if (file === undefined) return c.call('PUT', '/v1/graph', { ...args, ...condition });
  if (args.content !== undefined || args.nodes !== undefined || file === '.' || path.isAbsolute(file) || file.split(path.sep).includes('..')) {
    return { status: 400, body: { error: 'pass path alone, relative to the repository and without parent traversal' } };
  }
  const repo = await c.repo();
  let content: string;
  try {
    const source = import.meta.url.endsWith('.ts');
    const reader = fileURLToPath(new URL(source ? './read-graph.ts' : './read-graph.js', import.meta.url));
    const target = path.join(repo, file);
    const result = await promisify(execFile)(process.execPath, [
      ...(source ? ['--experimental-strip-types'] : []), reader, repo, path.basename(target), String(MAX_BODY_BYTES),
    ], { cwd: path.dirname(target), encoding: 'buffer', maxBuffer: MAX_BODY_BYTES, env: {} });
    content = result.stdout.toString('utf8');
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 2) return { status: 413, body: { error: 'graph file exceeds request body limit' } };
    return { status: 400, body: { error: 'path must name a readable regular file inside the repository (final symlinks are refused)' } };
  }
  return c.call('PUT', '/v1/graph', { content, ...condition });
}

/** The setup reply includes the effective worker settings a coordinator must report. */
function runConfig(config: ConfigReport['config']) {
  const { checkCommand, integrationBranch, runnerKind, model, effort } = config;
  return { checkCommand, integrationBranch, runnerKind, model, effort,
    ...(runnerKind.value === 'codex' ? { sandbox: config.codex.sandbox, commit: config.codex.commit } : {}),
    ...(runnerKind.value === 'claude-code' ? { allowedTools: config.allowedTools.value } : {}) };
}

export const graphInput = { path: z.string().min(1).optional(), content: z.string().optional(), nodes: z.array(z.record(z.unknown())).optional() };

export const runInput = {
  ...graphInput, mode: z.enum(LEGACY_RUNNER_MODES).optional().describe('Deprecated scheduler mode alias'),
  destination: z.enum(destinations).optional(), runId: z.string().regex(RUN_ID_PATTERN).optional(),
  threadId: z.union([threadIdSchema, z.string().regex(/^ses_[A-Za-z0-9]{1,124}$/)]).optional(), fallback: z.literal('headless').optional(),
};
const runSchema = z.object(runInput);
export type RunInput = z.infer<typeof runSchema>;

/** Resolve a saved run without probing or reviving unrelated daemons. */
export function savedRunRepo(id: string, env: NodeJS.ProcessEnv): string {
  if (!RUN_ID_PATTERN.test(id)) throw new Error('Invalid run ID');
  const repo = readRepoFile(path.join(orchHome(env), 'runs', id));
  if (!repo || repoRunId(repo, env).runId !== id) throw new Error('No matching saved repository for run ' + id);
  return repo;
}

export function createRunWorkflow(env: NodeJS.ProcessEnv, plugin: boolean) {
  let previousSetup: { repo: string; pid?: number; config: ConfigReport['config'] } | undefined;
  return async (request: RunInput, c: RunClient, baseUrl?: string): Promise<Reply> => {
    const parsed = runSchema.safeParse(request);
    if (!parsed.success) return { status: 400, body: { error: parsed.error.message } };
    const { destination, mode: modeAlias, fallback, threadId, runId: requestedId, ...input } = parsed.data;
    const repo = await c.repo();
    const runId = repoRunId(repo, env).runId;
    if (requestedId && requestedId !== runId) return { status: 409, body: { code: 'runIdentityMismatch', error: 'The supplied repository and run ID differ.' } };
    // A newly spawned daemon defers scheduling until the daemon verifies the run selection.
    const remote = baseUrl ?? remoteDaemonUrl(env);
    const started = remote ? undefined : await startDaemon({ repo, env, awaitDestination: true, defaultConfirmProfile: plugin ? true : undefined });
    if (!remote && threadId && c.attachSession) {
      const attached = await c.attachSession(threadId);
      if (attached.status !== 200) return attached;
    }
    // A shell invocation can reuse an already verified live attachment for its host-provided
    // thread identity. It cannot establish a native attachment or grant capability to itself.
    const shellThread = !plugin && !remote ? threadIdSchema.safeParse(env['CODEX_THREAD_ID']) : undefined;
    const selection = await c.call('POST', '/v1/run', { repo, runId, destination, fallback, ...(modeAlias ? { mode: modeAlias } : {}),
      ...(shellThread?.success ? { existingThreadId: shellThread.data } : {}) });
    if (selection.status === 404 || selection.status === 405) return { status: 409, body: {
      code: 'destinationProtocolUnsupported', error: 'This daemon does not support run destinations. Continue with its existing workers, then upgrade the daemon before selecting a destination.',
    } };
    if (selection.status !== 200) return selection;
    let snapshot = await c.call('GET', '/v1/status');
    if (snapshot.status !== 200) return snapshot;
    const mode = (snapshot.body['runner'] as { mode?: string } | undefined)?.mode;
    const pid = started?.pid;
    const seq = snapshot.body['latestSeq'];
    let graph = snapshot.body['graphRev'] ? 'resumed' : 'missing';
    if (!selection.body['observing'] && graph === 'missing' && Object.values(input).some(value => value !== undefined)) {
      const result = await importGraph(input, c, true);
      if (result.status !== 200) return result;
      snapshot = await c.call('GET', '/v1/status');
      if (snapshot.status !== 200) return snapshot;
      if (!result.body['accepted'] && snapshot.body['graphRev'] !== result.body['rev']) {
        return { status: 409, body: { error: 'graph was not adopted', ...result.body } };
      }
      graph = result.body['resumed'] ? 'resumed' : 'imported';
    }
    const state = snapshot.body;
    const config = state['config'] as ConfigReport['config'];
    const previous = previousSetup?.repo === repo && previousSetup.pid === pid ? previousSetup.config : undefined;
    const changed = previous && Object.fromEntries((Object.keys(config) as (keyof typeof config)[])
      .filter((key) => JSON.stringify(config[key]) !== JSON.stringify(previous[key]))
      .map((key) => [key, config[key]]));
    previousSetup = { repo, pid, config };
    const requestedProfile = { runner: config.runnerKind.value, model: config.model.value, effort: config.effort.value };
    return { status: 200, body: { mode, ...selection.body, graph, seq, requestedProfile, ...(!previous ? { config: runConfig(config) } : {}),
      ...(changed && Object.keys(changed).length ? { configChanges: changed } : {}),
      profiles: state['profiles'], needsConfig: state['needsConfig'], ...(state['graphRejected'] ? { graphRejected: state['graphRejected'] } : {}),
      ...(mode !== 'spawn' ? { attachments: state['attachments'] } : {}) } };
  };
}

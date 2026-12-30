/**
 * Clone preparation, command execution, fallback relay, and post-exit classification for `orchestrator-worker`.
 * See specs/worker-pool and specs/worker-runners "Unannounced shim startup classification".
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { allowedEnv, sshEnv, withoutStore } from '../runs/childEnv.js';
import type { Launch } from '../state/store.js';
import { classifyFailureByKind } from '../runner/adapter.js';
import { type AgySettings, cleanupAgyLaunch, composeAgyCommand, prepareAgyLaunch } from '../runner/agy.js';
import { DEFAULT_AGY_COMMAND } from '../runner/command.js';
import {
  claimNeedsOpenCodeRoute,
  enforceClaimedOpenCodeRoute,
  OpenCodeRouteRefused,
  type OpenCodeRouteMaterial,
  type RouteInventoryEntry,
} from '../runner/opencode.js';
import { isAnnouncingShim, resolveShimStartupFailure, shimCommand, shimEnv, type ShimSpec } from '../runner/shim-command.js';
import { FALLBACK_FILE, gitOut, ORCH_DIR, prepareClone } from './clone.js';
import { composeAgentCommand, heartbeatEveryMs, launchOwnershipOpen, launchState, launchStatusUsable, type RemoteClaim, type Schedule, startLoopHeartbeat, startOf } from './claim-plan.js';
import type { ApiCall, ApiResult } from './http.js';
import { runScriptedAgent } from './scripted.js';
import { TailKeeper, type UsagePostBody, usagePostBody } from './usage.js';
import {
  type AgentHandle,
  DEFAULT_AGENT_STOP_MS,
  acceptedCheckpoint,
  handBack,
  handBackExitCode,
  POD_TERMINATING,
  pushHead,
  stopAgent,
  TERMINATION_CALL_MS,
  TERMINATION_PUSH_MS,
  withLimit,
} from './terminate.js';

export const DEFAULT_RETRY_WINDOW_MS = 60_000;

export interface Termination {
  requested(): boolean;
  wait: Promise<void>;
  race<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }>;
}

export function terminationOf(signal: AbortSignal | undefined): Termination {
  const wait = new Promise<void>((resolve) => {
    if (!signal) return;
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
  return {
    requested: () => signal?.aborted === true,
    wait,
    race: <T>(p: Promise<T>) =>
      new Promise<{ ok: true; value: T } | { ok: false }>((resolve, reject) => {
        const onAbort = () => resolve({ ok: false });
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
        p.then(
          (value) => {
            signal?.removeEventListener('abort', onAbort);
            resolve({ ok: true, value });
          },
          (e: unknown) => {
            signal?.removeEventListener('abort', onAbort);
            reject(e);
          },
        );
      }),
  };
}

export interface WorkerLaunchConfig {
  api: string;
  workerId: string;
  cache: string;
  agent: 'scripted' | 'command';
  command?: string;
  retryWindowMs: number;
  agentStopMs?: number;
  executionProfile?: { inventory: readonly RouteInventoryEntry[] };
  openCodeRoutes?: OpenCodeRouteMaterial;
  shim?: ShimSpec;
}

export interface LaunchTools {
  log: (event: string, c?: Pick<RemoteClaim, 'launchId' | 'taskId'>, detail?: string) => void;
  err: (text: string) => void;
  sleep: (ms: number) => Promise<void>;
  schedule?: Schedule;
  scriptedIdleMs?: number;
  term: Termination;
  reportGraceMs: number;
  defaultFingerprint: (dir: string) => Promise<string>;
  onRouteRefused?: () => void;
}

/** The agent's environment: the `runner` allowlist, `GIT_SSH_COMMAND`, launch identity, and clone worktree. */
export function agentEnv(s: Pick<WorkerLaunchConfig, 'api' | 'retryWindowMs'>, claim: Pick<RemoteClaim, 'launchId' | 'token' | 'taskId'>, clone: string): Record<string, string | undefined> {
  return withoutStore({
    ...allowedEnv('runner'),
    ...sshEnv(),
    ORCH_API: s.api,
    ORCH_LAUNCH_ID: claim.launchId,
    ORCH_TOKEN: claim.token,
    ORCH_RETRY_WINDOW_MS: String(s.retryWindowMs),
    ORCH_TASK_ID: claim.taskId,
    ORCH_WORKTREE: clone,
  });
}

export interface AgentRun {
  command: string;
  env: Record<string, string | undefined>;
  shimRegistered?: boolean;
  shimAnnounces?: boolean;
  cleanup?: () => Promise<void>;
}

function templateRegistersShim(template: string | undefined, env: Record<string, string | undefined>): boolean {
  if (!template) return false;
  if (env['OPENCODE_CONFIG_CONTENT']) return true;
  return /\{mcpConfig\}|--mcp-config\b|--orch-env-file\b|mcp_servers\.orchestrator\b|OPENCODE_CONFIG_CONTENT\b|--add-dir\b/.test(template);
}

function isAgyClaim(claim: RemoteClaim): boolean {
  return (claim.binding?.target?.runner ?? claim.runner) === 'agy';
}

/** Build the command and child environment for a remote `command` agent. */
export async function agentRunOf(
  s: Pick<WorkerLaunchConfig, 'api' | 'retryWindowMs' | 'command' | 'executionProfile' | 'openCodeRoutes' | 'shim'>,
  claim: RemoteClaim,
  clone: string,
  resolveConfig?: (cwd: string, env: Record<string, string | undefined>) => Promise<Record<string, unknown>>,
): Promise<AgentRun> {
  const shim = s.shim ?? shimCommand();
  const effectiveRunner = claim.binding?.target?.runner ?? claim.runner;
  if (isAgyClaim(claim)) {
    const blk = claim.harness?.kind === 'agy' ? claim.harness : undefined;
    const baseEnv = agentEnv(s, claim, clone);
    const cleanBase: Record<string, string> = {};
    for (const [k, v] of Object.entries(baseEnv)) if (v !== undefined) cleanBase[k] = v;
    const prep = await prepareAgyLaunch({
      launch: {
        worktree: clone,
        launchId: claim.launchId,
        taskId: claim.taskId,
        token: claim.token,
        model: claim.model,
        effort: (claim.effort ?? undefined) as Launch['effort'],
      },
      env: cleanBase,
      retryWindowMs: blk?.retryWindowMs ?? s.retryWindowMs,
      maxWaitMs: blk?.maxWaitMs ?? 3_600_000,
      allowedTools: blk?.allowedTools ?? [],
      checkCommand: typeof claim.brief?.['checkCommand'] === 'string' ? claim.brief['checkCommand'] : undefined,
      briefMarkdown: claim.briefMarkdown ?? '',
      shim,
      extraShimEnv: { ORCH_ACCESS: 'remote', ORCH_WORKTREE: clone, ORCH_BRANCH: claim.branch, ...sshEnv() },
    });
    const template = !s.command || s.command === 'agy' ? DEFAULT_AGY_COMMAND : s.command;
    const cmd = composeAgyCommand(
      {
        worktree: clone,
        launchId: claim.launchId,
        taskId: claim.taskId,
        model: claim.model,
        effort: (claim.effort ?? undefined) as Launch['effort'],
      },
      {
        template,
        settings: blk?.settings as AgySettings | undefined,
        paths: prep.paths,
        settingsJson: prep.settingsJson,
        selection: prep.selection,
      },
    );
    const childEnv: Record<string, string | undefined> = { ...prep.env };
    for (const k of Object.keys(childEnv)) if (childEnv[k] === undefined || childEnv[k] === '') delete childEnv[k];
    return {
      command: cmd,
      env: childEnv,
      shimRegistered: true,
      shimAnnounces: isAnnouncingShim(shim),
      cleanup: () => cleanupAgyLaunch(clone, claim.launchId),
    };
  }
  const facts = { bound: claim.binding !== undefined, runner: effectiveRunner, ...(claim.opencode?.profile ? { profile: claim.opencode.profile } : {}) };
  if (!claimNeedsOpenCodeRoute(facts)) {
    const env = agentEnv(s, claim, clone);
    return {
      command: composeAgentCommand(s.command!, claim, clone),
      env,
      shimRegistered: templateRegistersShim(s.command, env),
      shimAnnounces: isAnnouncingShim(shim),
    };
  }
  const oc = (claim.harness?.kind === 'opencode' ? claim.harness : undefined) ?? claim.opencode;
  if (!oc?.settings) throw new OpenCodeRouteRefused('the claim carries no opencode settings block (an older daemon)');
  const base = { ...agentEnv(s, claim, clone), ORCH_ACCESS: 'remote', ORCH_BRANCH: claim.branch };
  const done = await enforceClaimedOpenCodeRoute({
    claim: facts,
    worker: { ...(s.openCodeRoutes ? { material: s.openCodeRoutes } : {}), ...(s.executionProfile ? { inventory: s.executionProfile.inventory } : {}) },
    launch: { worktree: clone, launchId: claim.launchId, taskId: claim.taskId, model: claim.model, effort: (claim.effort ?? undefined) as Launch['effort'], ...(typeof claim.brief?.['checkCommand'] === 'string' ? { checkCommand: claim.brief['checkCommand'] } : {}) },
    settings: oc.settings,
    allowedTools: oc.allowedTools ?? [],
    maxWaitMs: oc.maxWaitMs ?? DEFAULT_RETRY_WINDOW_MS,
    template: s.command!,
    shim,
    childEnv: (extra) => {
      const env: Record<string, string | undefined> = { ...base, ...extra };
      for (const k of Object.keys(env)) if (env[k] === undefined || env[k] === '') delete env[k];
      return env;
    },
    ...(resolveConfig ? { resolveConfig } : {}),
  });
  return { command: done.command, env: done.env, shimRegistered: true, shimAnnounces: isAnnouncingShim(shim) };
}

function classifyRemoteLog(kind: string | undefined, text: string, exitCode?: number) {
  return classifyFailureByKind(kind, text, exitCode);
}

/** Execute one claimed launch from clone preparation to release or report verdict. */
export async function workLaunch(s: WorkerLaunchConfig, call: ApiCall, claim: RemoteClaim, t: LaunchTools): Promise<number | undefined> {
  const { log } = t;
  log('claimed', claim);
  let clone: string | undefined;
  const every = heartbeatEveryMs(claim);
  let onRevoked: () => void = () => undefined;
  const revoked = new Promise<void>((resolve) => (onRevoked = resolve));
  const heartbeat =
    every !== undefined
      ? startLoopHeartbeat({ call, claim, everyMs: every, clone: () => clone, defaultFingerprint: t.defaultFingerprint, schedule: t.schedule, err: t.err, onRevoked })
      : undefined;
  const stopHeartbeat = async () => {
    if (!heartbeat) return;
    if (t.term.requested()) await withLimit(heartbeat.stop(), TERMINATION_CALL_MS);
    else await heartbeat.stop();
  };
  try {
    return await workClaimed(s, call, claim, t, (dir) => (clone = dir), stopHeartbeat, revoked);
  } finally {
    await stopHeartbeat();
  }
}

async function workClaimed(
  s: WorkerLaunchConfig,
  call: ApiCall,
  claim: RemoteClaim,
  t: LaunchTools,
  setClone: (dir: string) => void,
  stopHeartbeat: () => Promise<void>,
  revoked: Promise<void>,
): Promise<number | undefined> {
  const { log, term } = t;
  const ending = () => (term.requested() ? 0 : undefined);
  let accepted = false;
  let clone: string | undefined;
  let usage: UsagePostBody | undefined;
  let run: AgentRun | undefined;
  let commandCode: number | undefined;
  let started = false;
  const combined = new TailKeeper();
  try {
    if (!claim.repoUrl) throw new Error('the claim carries no repoUrl (set git.workerOriginUrl or git.originUrl on the daemon)');
    const prepared = await term.race(prepareClone({ cache: s.cache, repoUrl: claim.repoUrl, branch: claim.branch, start: startOf(claim) }));
    if (!prepared.ok) {
      await stopHeartbeat();
      return releaseUnstarted(call, s, claim, t);
    }
    clone = prepared.value;
    setClone(clone);
  } catch (e) {
    log('checkout-failed', claim, e instanceof Error ? e.message : String(e));
    await stopHeartbeat();
    await release(call, s, claim, `the worker could not prepare its clone: ${e instanceof Error ? e.message : String(e)}`, t, undefined, true);
    return ending();
  }
  log('checkout', claim, `${clone} on ${claim.branch} at ${startOf(claim)}`);
  try {
    await writeLaunchFiles(s, claim, clone);
    if (term.requested()) {
      await stopHeartbeat();
      return releaseUnstarted(call, s, claim, t);
    }
    if (s.agent === 'command') {
      try {
        run = await agentRunOf(s, claim, clone);
      } catch (e) {
        if (!(e instanceof OpenCodeRouteRefused)) throw e;
        log('route-refused', claim, e.detail);
        t.onRouteRefused?.();
        await stopHeartbeat();
        await release(call, s, claim, e.message, t, undefined, true);
        return ending();
      }
    }
    // INVARIANT: the pool is rechecked after the clone and every other setup step, directly before the agent starts; an older daemon that does not answer leaves the claim as the authorization.
    const attempt = randomUUID();
    const gate = startVerdict(await call('POST', `/v1/launches/${claim.launchId}/dispatch-receipt`, { operation: 'begin', attempt }, claim.token).catch(() => undefined));
    if (gate !== 'start') {
      const said = { hold: 'its pool ran out after the claim; the launch went back uncharged', bound: 'a start was already authorized for this launch; leaving it to its owner', unconfirmed: 'the first-start check got no answer that allows a start; the launch is handed back' };
      log(gate === 'hold' ? 'held' : 'start-' + gate, claim, said[gate]);
      await stopHeartbeat();
      if (gate === 'unconfirmed') await release(call, s, claim, 'the daemon did not confirm that the launch may start', t, undefined, true, attempt);
      return ending();
    }
    started = true;
    log('agent-start', claim);
    if (s.agent === 'scripted') {
      const res = await runScriptedAgent({
        call,
        clone,
        workerId: s.workerId,
        sleep: t.sleep,
        ...(t.scriptedIdleMs ? { idleMs: t.scriptedIdleMs } : {}),
        launch: { launchId: claim.launchId, taskId: claim.taskId, token: claim.token, branch: claim.branch, acceptanceCriteria: criteriaOf(claim) },
      });
      accepted = isAccepted(res);
      if (res && !accepted) t.err(`worker ${s.workerId} submit ${claim.taskId}: ${res.status} ${JSON.stringify(res.body).slice(0, 300)}\n`);
    } else {
      const kept = new TailKeeper();
      const agent = runCommand(
        run!.command,
        clone,
        run!.env,
        (txt) => {
          combined.push(Buffer.from(txt, 'utf8'));
          t.err(txt);
        },
        (d) => kept.push(d),
      );
      let agentDone = false;
      void agent.closed.then(() => (agentDone = true));
      const watch = revoked.then(() => revokedWatch(s, call, claim, t, agent.closed, () => agentDone));
      const first = await Promise.race([
        agent.closed.then((code) => ({ why: 'exit' as const, code })),
        term.wait.then(() => ({ why: 'term' as const })),
        watch.then((stop) => (stop ? { why: 'revoked' as const } : new Promise<never>(() => undefined))),
      ]);
      if (first.why === 'exit') commandCode = first.code;
      else {
        if (first.why === 'revoked') log('agent-ended', claim, 'the daemon ended the launch (a heartbeat was answered 401)');
        const stopped = await stopAgent(agent, s.agentStopMs ?? DEFAULT_AGENT_STOP_MS);
        commandCode = stopped.killed ? stopped.code : await agent.closed;
      }
      t.err(`worker ${s.workerId} agent ${claim.taskId} exited with ${commandCode}\n`);
      usage = usagePostBody(kept.text(), { workerId: s.workerId, runner: claim.binding?.target?.runner ?? claim.runner, model: claim.model });
    }
    log('agent-exit', claim);
  } catch (e) {
    log('agent-error', claim, e instanceof Error ? e.message : String(e));
    if (!started) {
      await stopHeartbeat();
      await release(call, s, claim, `the worker could not set up the agent: ${e instanceof Error ? e.message : String(e)}`, t, undefined, true);
      return ending();
    }
  } finally {
    await run?.cleanup?.();
  }
  await stopHeartbeat();
  const relayed = await relayFallback(call, claim, clone, t);
  accepted ||= relayed;
  let state: 'reported' | 'held' | 'ended' = 'ended';
  let statusBody: Record<string, unknown> | undefined;
  let read = false;
  let open = false;
  try {
    const st = await call('GET', '/v1/status');
    if (st.status === 200 && launchStatusUsable(st.body, claim, s.workerId)) {
      statusBody = st.body;
      state = launchState(st.body, s.workerId, claim);
      open = state === 'ended' && launchOwnershipOpen(st.body, claim);
      read = true;
    } else t.err(`worker ${s.workerId} status: ${st.status} ${JSON.stringify(st.body).slice(0, 200)}\n`);
  } catch (e) {
    t.err(`worker ${s.workerId} status: ${e instanceof Error ? e.message : String(e)}\n`);
  }
  if (accepted || state === 'reported') {
    log('report accepted', claim);
    await postUsage(call, claim, usage, t);
    return ending();
  }
  if (term.requested() && (state === 'held' || !read)) {
    const handed = await handBackLaunch(s, call, claim, clone, t);
    if (handed.answered) await postUsage(call, claim, usage, t);
    return handed.code;
  }
  const failure = state === 'held' || !read || open ? classifyRemoteLog(claim.binding?.target?.runner ?? claim.runner, combined.text(), commandCode) : undefined;
  const limit = failure?.reason === 'providerLimit' ? { detail: failure.detail, resetAt: failure.resetAt, resetAfterMs: failure.resetAfterMs } : undefined;
  // INVARIANT: an unreadable status is unknown ownership, not a lost launch; a verified limit is still settled through the scoped release, which the daemon refuses when the launch is no longer this worker's.
  if (state === 'held' || ((!read || open) && limit)) {
    const reason = state === 'held' ? heldReleaseReason(s, claim, run, statusBody, combined.text(), commandCode) : 'the agent exited on a provider limit';
    await release(call, s, claim, reason, t, limit);
  } else {
    log('ended', claim);
  }
  await postUsage(call, claim, usage, t);
  return ending();
}

function heldReleaseReason(
  s: WorkerLaunchConfig,
  claim: RemoteClaim,
  run: AgentRun | undefined,
  statusBody: Record<string, unknown> | undefined,
  logText: string,
  exitCode: number | undefined,
): string {
  if (s.agent !== 'command' || !run?.shimRegistered || !statusBody) return 'the agent exited without a report';
  const workers = Array.isArray(statusBody['workers']) ? (statusBody['workers'] as Array<Record<string, unknown>>) : [];
  const entry = workers.find((w) => w['id'] === s.workerId && w['launchId'] === claim.launchId);
  if (!entry || entry['shimReady'] !== false) return 'the agent exited without a report';
  const rawFailure = classifyRemoteLog(claim.binding?.target?.runner ?? claim.runner, logText, exitCode);
  const resolved = resolveShimStartupFailure(rawFailure, {
    reported: false,
    native: Boolean(entry['native']),
    shimAnnounces: run.shimAnnounces !== false,
    shimReady: false,
    shimContacted: Boolean(entry['shimContacted']),
    exitCode,
  });
  return resolved ? `the agent exited without a report: ${resolved.reason}` : 'the agent exited without a report';
}

async function revokedWatch(s: WorkerLaunchConfig, call: ApiCall, claim: RemoteClaim, t: LaunchTools, closed: Promise<number>, exited: () => boolean): Promise<boolean> {
  if (exited() || t.term.requested()) return false;
  let state: 'reported' | 'held' | 'ended' | 'unread' = 'unread';
  try {
    const st = await call('GET', '/v1/status');
    if (st.status === 200) state = launchState(st.body, s.workerId, claim);
    else t.err(`worker ${s.workerId} revoked ${claim.launchId}: status ${st.status} ${JSON.stringify(st.body).slice(0, 200)}\n`);
  } catch (e) {
    t.err(`worker ${s.workerId} revoked ${claim.launchId}: status ${e instanceof Error ? e.message : String(e)}\n`);
  }
  t.err(`worker ${s.workerId} revoked ${claim.launchId}: a heartbeat was answered 401; the launch is ${state}\n`);
  if (exited() || t.term.requested()) return false;
  if (state === 'reported') {
    const gone = await withLimit(Promise.race([closed.then(() => true), t.term.wait.then(() => true)]), t.reportGraceMs);
    if (gone || exited() || t.term.requested()) return false;
  }
  return true;
}

async function postUsage(call: ApiCall, claim: RemoteClaim, usage: UsagePostBody | undefined, t: LaunchTools): Promise<void> {
  if (!usage) return;
  try {
    const r = await call('POST', `/v1/launches/${claim.launchId}/usage`, { ...usage });
    if (r.status === 200 && r.body['recorded'] === true) t.log('usage', claim);
    else t.err(`worker ${usage.workerId} usage ${claim.taskId}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}\n`);
  } catch (e) {
    t.err(`worker ${usage.workerId} usage ${claim.taskId}: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

async function handBackLaunch(s: WorkerLaunchConfig, call: ApiCall, claim: RemoteClaim, clone: string, t: LaunchTools): Promise<{ code: number; answered: boolean }> {
  const o = await handBack({ clone, branch: claim.branch, launchId: claim.launchId, workerId: s.workerId, call });
  if (o.wipError) t.err(`worker ${s.workerId} wip-commit ${claim.taskId}: ${o.wipError}\n`);
  if (!o.pushed) {
    t.log('push-failed', claim, o.pushError);
    return { code: 1, answered: false };
  }
  const r = o.release!;
  if (r.status === 200) t.log('released', claim, `${POD_TERMINATING} keep -> ${r.status} ${String(r.body['outcome'] ?? '')} kept ${String(r.body['kept'] ?? '')}${r.body['keepError'] ? ` (${String(r.body['keepError'])})` : ''}`);
  else if (r.status === undefined) t.log('release-failed', claim, r.error);
  else t.log('release-failed', claim, `${r.status} ${String(r.body['error'] ?? r.body['reason'] ?? JSON.stringify(r.body).slice(0, 200))}`);
  return { code: handBackExitCode(o), answered: r.status !== undefined };
}

export async function releaseUnstarted(call: ApiCall, s: Pick<WorkerLaunchConfig, 'workerId'>, claim: RemoteClaim, t: LaunchTools): Promise<number> {
  try {
    const r = await call('POST', `/v1/launches/${claim.launchId}/release`, { workerId: s.workerId, reason: POD_TERMINATING, unstarted: true }, { launch: claim.token });
    if (r.status === 200) {
      t.log('released', claim, `${POD_TERMINATING} -> ${r.status} ${String(r.body['outcome'] ?? '')}`);
      return 0;
    }
    t.log('release-failed', claim, `${r.status} ${String(r.body['error'] ?? r.body['reason'] ?? JSON.stringify(r.body).slice(0, 200))}`);
  } catch (e) {
    t.log('release-failed', claim, e instanceof Error ? e.message : String(e));
  }
  return 1;
}

const isAccepted = (r: ApiResult | undefined): boolean => r !== undefined && r.status === 200 && r.body['accepted'] === true;

function criteriaOf(claim: RemoteClaim): string[] {
  const c = claim.brief?.['acceptanceCriteria'];
  return Array.isArray(c) ? c.map(String) : [];
}

async function writeLaunchFiles(s: WorkerLaunchConfig, claim: RemoteClaim, clone: string): Promise<void> {
  const dir = path.join(clone, ORCH_DIR);
  await writeFile(path.join(dir, 'brief.md'), claim.briefMarkdown ?? '', 'utf8');
  await writeFile(path.join(dir, 'brief.json'), `${JSON.stringify({ ...(claim.brief ?? {}), worktree: clone }, null, 2)}\n`, 'utf8');
  const mcpPath = path.join(dir, 'mcp.json');
  if (isAgyClaim(claim)) {
    await rm(mcpPath, { force: true });
    return;
  }
  const shim = s.shim ?? shimCommand();
  const remote = { ORCH_ACCESS: 'remote', ORCH_WORKTREE: clone, ORCH_BRANCH: claim.branch, ...sshEnv() };
  const mcp = { mcpServers: { orchestrator: { command: shim.command, args: shim.args, env: shimEnv(claim, { ORCH_API: s.api }, s.retryWindowMs, remote) } } };
  await writeFile(mcpPath, JSON.stringify(mcp, null, 2), { encoding: 'utf8', mode: 0o600 });
  await chmod(mcpPath, 0o600);
}

function runCommand(cmd: string, cwd: string, env: Record<string, string | undefined>, err: (text: string) => void, onStdout?: (d: Buffer) => void): AgentHandle {
  const child = spawn('/bin/sh', ['-c', cmd], { cwd, env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  child.stdout.on('data', (d: Buffer) => {
    onStdout?.(d);
    err(d.toString());
  });
  child.stderr.on('data', (d: Buffer) => err(d.toString()));
  const codeOf = (code: number | null, signal: NodeJS.Signals | null) => code ?? (signal ? 128 : 1);
  let failed: ((code: number) => void)[] = [];
  child.on('error', (e) => {
    err(`agent spawn failed: ${e.message}\n`);
    for (const f of failed) f(127);
    failed = [];
  });
  const exited = new Promise<number>((resolve) => {
    failed.push(resolve);
    child.on('exit', (code, signal) => resolve(codeOf(code, signal)));
  });
  const closed = new Promise<number>((resolve) => {
    failed.push(resolve);
    child.on('close', (code, signal) => resolve(codeOf(code, signal)));
  });
  return { pid: child.pid, exited, closed };
}

async function relayFallback(call: ApiCall, claim: RemoteClaim, clone: string | undefined, t: LaunchTools): Promise<boolean> {
  if (!clone) return false;
  const file = path.join(clone, ORCH_DIR, FALLBACK_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return false;
  }
  try {
    return await postFallback(call, claim, clone, text, t);
  } finally {
    await rm(file, { force: true });
  }
}

async function postFallback(call: ApiCall, claim: RemoteClaim, clone: string, text: string, t: LaunchTools): Promise<boolean> {
  let parsed: { seq?: unknown; kind?: unknown; body?: unknown };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch (e) {
    t.log('relay-failed', claim, `the fallback report is not JSON: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
  const kind = parsed.kind === 'submit' || parsed.kind === 'fail' || parsed.kind === 'block' ? parsed.kind : undefined;
  if (!kind) {
    t.log('relay-failed', claim, `the fallback report has no kind submit, fail or block: ${text.slice(0, 200)}`);
    return false;
  }
  const body: Record<string, unknown> = { ...(parsed.body && typeof parsed.body === 'object' ? (parsed.body as Record<string, unknown>) : {}), seq: Number(parsed.seq ?? 0) };
  const kept = kind === 'submit' ? await acceptedCheckpoint(clone, claim.launchId) : undefined;
  if (kept) body['sealedSha'] = kept;
  if (kind === 'submit' && typeof body['sealedSha'] !== 'string') {
    if (t.term.requested()) {
      const pushed = await pushHead(clone, claim.branch, { timeoutMs: TERMINATION_PUSH_MS });
      if (!pushed.ok) t.err(`relay push ${claim.taskId}: ${pushed.error}\n`);
    } else {
      try {
        await gitOut(clone, ['push', '-q', 'origin', `HEAD:refs/heads/${claim.branch}`]);
      } catch (e) {
        t.err(`relay push ${claim.taskId}: ${e instanceof Error ? e.message : String(e)}\n`);
      }
    }
    body['sealedSha'] = await gitOut(clone, ['rev-parse', 'HEAD']).catch(() => undefined);
  }
  let res: ApiResult;
  try {
    res = kind === 'block' ? await call('POST', `/v1/launches/${claim.launchId}/block`, body, claim.token) : await call('POST', `/v1/launches/${claim.launchId}/report`, { ...body, kind }, claim.token);
  } catch (e) {
    t.log('relay-failed', claim, e instanceof Error ? e.message : String(e));
    return false;
  }
  t.log('relayed', claim, `${kind} -> ${res.status} ${JSON.stringify(res.body).slice(0, 300)}`);
  return kind === 'submit' && isAccepted(res);
}

/**
 * What the first-start receipt allows. Only a positive answer (a new start, or a start it already authorized) starts the
 * agent; a 404 is a daemon without the route and leaves the claim as the authorization. `reconcile` and `observe` mean a
 * start was already authorized, possibly to another consumer that is running it: this one starts nothing and releases
 * nothing. A lost reply, a refusal or a server error is unconfirmed and starts nothing.
 */
export function startVerdict(res: ApiResult | undefined): 'start' | 'hold' | 'bound' | 'unconfirmed' {
  if (res === undefined) return 'unconfirmed';
  if (res.status === 404) return 'start';
  if (res.status !== 200) return 'unconfirmed';
  const action = res.body['action'];
  return action === 'hold' ? 'hold' : action === 'spawn' ? 'start' : action === 'reconcile' || action === 'observe' ? 'bound' : 'unconfirmed';
}

export async function release(call: ApiCall, s: Pick<WorkerLaunchConfig, 'workerId'>, claim: RemoteClaim, reason: string, t: LaunchTools, limit?: { detail?: string; resetAt?: number; resetAfterMs?: number }, unstarted?: boolean, attempt?: string): Promise<void> {
  try {
    const r = await call('POST', `/v1/launches/${claim.launchId}/release`, { workerId: s.workerId, reason, ...(limit ? { limit } : {}), ...(unstarted ? { unstarted } : {}), ...(attempt ? { attempt } : {}) }, { launch: claim.token });
    t.log('released', claim, `${reason} -> ${r.status} ${String(r.body['outcome'] ?? r.body['reason'] ?? '')}`);
  } catch (e) {
    t.log('release-failed', claim, e instanceof Error ? e.message : String(e));
  }
}

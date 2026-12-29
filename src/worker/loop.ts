#!/usr/bin/env node
/**
 * orchestrator-worker: the remote worker loop.
 * See specs/worker-pool.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isEntrypoint } from '../entry.js';
import { type EnvPolicy, loopEnvPolicy, setEnvPolicy } from '../runs/childEnv.js';
import { isRunnerKind, RUNNER_KINDS, type RunnerKind } from '../runner/selection.js';
import { type ExecutionProfile, parseExecutionProfile } from '../runner/equivalence.js';
import { strongestVerdict, type WorkVerdict } from '../loop/verdict.js';
import { templateEffortConflict } from '../runner/command.js';
import type { ShimSpec } from '../runner/shim-command.js';
import { openCodeRouteMaterialFromText, type OpenCodeRouteMaterial } from '../runner/opencode.js';
import { treeFingerprint } from '../workspace/fingerprint.js';
import {
  Backoff,
  boundProfileMismatch,
  claimBody,
  claimOf,
  composeAgentCommand,
  heartbeatEveryMs,
  launchOwnershipOpen,
  launchState,
  launchStatusUsable,
  type LoopHeartbeat,
  MAX_PENDING_REPEATS,
  type NegotiatedBinding,
  planFromPreview,
  type PreviewPlan,
  type RemoteClaim,
  type RemoteOpenCodeBlock,
  type Schedule,
  startLoopHeartbeat as startLoopHeartbeatCore,
  startOf,
  warningLine,
} from './claim-plan.js';
import { type ApiCall, apiClient, type ApiResult, realSleep } from './http.js';
import { agentEnv, agentRunOf, DEFAULT_RETRY_WINDOW_MS, type LaunchTools, release, releaseUnstarted, terminationOf, workLaunch } from './launch-work.js';
import { DEFAULT_AGENT_STOP_MS } from './terminate.js';

export {
  agentEnv,
  agentRunOf,
  Backoff,
  boundProfileMismatch,
  claimBody,
  composeAgentCommand,
  DEFAULT_RETRY_WINDOW_MS,
  heartbeatEveryMs,
  launchOwnershipOpen,
  launchState,
  launchStatusUsable,
  MAX_PENDING_REPEATS,
  planFromPreview,
  startOf,
  warningLine,
  type LoopHeartbeat,
  type NegotiatedBinding,
  type PreviewPlan,
  type RemoteClaim,
  type RemoteOpenCodeBlock,
  type Schedule,
};

export const DEFAULT_WORKER_CACHE = '/var/cache/orchestrator';
export const DEFAULT_BACKOFF_MS = 1000;
export const DEFAULT_BACKOFF_MAX_MS = 30_000;
export const DEFAULT_REPORT_GRACE_MS = 30_000;

export type WorkerAgent = 'scripted' | 'command';

export interface WorkerSettings {
  api: string;
  workerId: string;
  workerToken?: string;
  cache: string;
  agent: WorkerAgent;
  command?: string;
  idleExitMs: number;
  retryWindowMs: number;
  backoffMs: number;
  backoffMaxMs: number;
  task?: string;
  maxLaunches?: number;
  agentStopMs?: number;
  runnerKinds?: RunnerKind[];
  envPolicy?: EnvPolicy;
  executionProfile?: ExecutionProfile;
  openCodeRoutes?: OpenCodeRouteMaterial;
  shim?: ShimSpec;
}

export const cloneFingerprint: (dir: string) => Promise<string> = treeFingerprint;

export function startLoopHeartbeat(o: {
  call: ApiCall;
  claim: Pick<RemoteClaim, 'launchId' | 'token'>;
  everyMs: number;
  clone: () => string | undefined;
  schedule?: Schedule;
  err?: (text: string) => void;
  fingerprint?: (dir: string) => Promise<string>;
  onRevoked?: () => void;
}): LoopHeartbeat {
  return startLoopHeartbeatCore({ ...o, defaultFingerprint: cloneFingerprint });
}

export function executionProfileOf(env: NodeJS.ProcessEnv, runnerKinds: readonly RunnerKind[] | undefined, read: (file: string) => string = (f) => readFileSync(f, 'utf8')): ExecutionProfile | undefined {
  const inline = env['ORCH_WORKER_EXECUTION_PROFILE']?.trim() || undefined;
  const file = env['ORCH_WORKER_EXECUTION_PROFILE_FILE']?.trim() || undefined;
  if (inline === undefined && file === undefined) return undefined;
  if (inline !== undefined && file !== undefined) throw new Error('set ORCH_WORKER_EXECUTION_PROFILE or ORCH_WORKER_EXECUTION_PROFILE_FILE, not both');
  const key = inline !== undefined ? 'ORCH_WORKER_EXECUTION_PROFILE' : 'ORCH_WORKER_EXECUTION_PROFILE_FILE';
  let text: string;
  try {
    text = inline ?? read(file!);
  } catch (e) {
    throw new Error(`${key}: cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`${key} must be a JSON execution profile: ${e instanceof Error ? e.message : String(e)}`);
  }
  const parsed = parseExecutionProfile(raw);
  if (!parsed.ok) throw new Error(`${key} is not a valid execution profile: ${parsed.issues.map((i) => `${i.path || '(root)'}: ${i.message}`).join('; ')}`);
  if (runnerKinds && !runnerKinds.includes(parsed.value.runner)) throw new Error(`${key} names runner ${parsed.value.runner}, outside ORCH_WORKER_RUNNER ${runnerKinds.join(',')}`);
  return parsed.value;
}

export function openCodeRoutesOf(env: NodeJS.ProcessEnv, read: (file: string) => string = (f) => readFileSync(f, 'utf8')): OpenCodeRouteMaterial | undefined {
  const inline = env['ORCH_WORKER_OPENCODE_ROUTES']?.trim() || undefined;
  const file = env['ORCH_WORKER_OPENCODE_ROUTES_FILE']?.trim() || undefined;
  if (inline === undefined && file === undefined) return undefined;
  if (inline !== undefined && file !== undefined) throw new Error('set ORCH_WORKER_OPENCODE_ROUTES or ORCH_WORKER_OPENCODE_ROUTES_FILE, not both');
  const key = inline !== undefined ? 'ORCH_WORKER_OPENCODE_ROUTES' : 'ORCH_WORKER_OPENCODE_ROUTES_FILE';
  let text: string;
  try {
    text = inline ?? read(file!);
  } catch (e) {
    throw new Error(`${key}: cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    return openCodeRouteMaterialFromText(text);
  } catch (e) {
    throw new Error(`${key}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function runnerKindsOf(raw: string | undefined): RunnerKind[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const parts = raw.split(',').map((p) => p.trim());
  const bad = parts.find((p) => !isRunnerKind(p));
  if (bad !== undefined) throw new Error(`ORCH_WORKER_RUNNER must be one of ${RUNNER_KINDS.join(', ')} or a comma-separated list of them; got ${JSON.stringify(raw)}`);
  return [...new Set(parts as RunnerKind[])];
}

function nonNegative(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${key} must be a non-negative integer of milliseconds; got ${JSON.stringify(raw)}`);
  return n;
}

export function workerSettings(env: NodeJS.ProcessEnv, host: () => string = hostname): WorkerSettings {
  const api = (env['ORCH_API'] ?? '').trim();
  if (!api) throw new Error('ORCH_API is required: the URL of the orchestrator daemon');
  const agentRaw = (env['ORCH_WORKER_AGENT'] ?? '').trim() || 'command';
  if (agentRaw !== 'scripted' && agentRaw !== 'command') throw new Error(`ORCH_WORKER_AGENT must be scripted or command; got ${JSON.stringify(agentRaw)}`);
  const command = env['ORCH_WORKER_COMMAND']?.trim() || undefined;
  if (agentRaw === 'command' && !command) throw new Error('ORCH_WORKER_COMMAND is required when ORCH_WORKER_AGENT is command (the default): the agent command template');
  const workerId = env['POD_NAME']?.trim() || env['ORCH_WORKER_ID']?.trim() || host();
  const backoffMs = nonNegative(env, 'ORCH_WORKER_BACKOFF_MS', DEFAULT_BACKOFF_MS);
  const task = env['ORCH_WORKER_TASK']?.trim() || undefined;
  const maxRaw = env['ORCH_WORKER_MAX_LAUNCHES'];
  let maxLaunches: number | undefined;
  if (maxRaw !== undefined && maxRaw.trim() !== '') {
    maxLaunches = Number(maxRaw);
    if (!Number.isSafeInteger(maxLaunches) || maxLaunches < 0) throw new Error(`ORCH_WORKER_MAX_LAUNCHES must be a non-negative integer; got ${JSON.stringify(maxRaw)}`);
  }
  const stopRaw = env['ORCH_WORKER_AGENT_STOP_MS'];
  const agentStopMs = stopRaw !== undefined && stopRaw.trim() !== '' ? nonNegative(env, 'ORCH_WORKER_AGENT_STOP_MS', DEFAULT_AGENT_STOP_MS) : undefined;
  const runnerKinds = runnerKindsOf(env['ORCH_WORKER_RUNNER']);
  const executionProfile = executionProfileOf(env, runnerKinds);
  const conflict = executionProfile?.features.effortOmission ? templateEffortConflict(command) : undefined;
  if (conflict) throw new Error(`ORCH_WORKER_EXECUTION_PROFILE declares features.effortOmission, but ORCH_WORKER_COMMAND cannot omit the effort: ${conflict.replace('the OpenCode command template', 'the template')}`);
  const workerToken = env['ORCH_WORKER_TOKEN']?.trim() || undefined;
  const openCodeRoutes = openCodeRoutesOf(env);
  return {
    api: api.replace(/\/+$/, ''),
    workerId,
    ...(workerToken ? { workerToken } : {}),
    cache: env['ORCH_WORKER_CACHE']?.trim() || DEFAULT_WORKER_CACHE,
    agent: agentRaw,
    ...(command ? { command } : {}),
    idleExitMs: nonNegative(env, 'ORCH_WORKER_IDLE_EXIT_MS', 0),
    retryWindowMs: nonNegative(env, 'ORCH_RETRY_WINDOW_MS', DEFAULT_RETRY_WINDOW_MS),
    backoffMs: Math.max(1, backoffMs),
    backoffMaxMs: Math.max(Math.max(1, backoffMs), nonNegative(env, 'ORCH_WORKER_BACKOFF_MAX_MS', DEFAULT_BACKOFF_MAX_MS)),
    ...(task ? { task } : {}),
    ...(maxLaunches ? { maxLaunches } : {}),
    ...(agentStopMs !== undefined ? { agentStopMs } : {}),
    ...(runnerKinds ? { runnerKinds } : {}),
    ...(executionProfile ? { executionProfile } : {}),
    ...(openCodeRoutes ? { openCodeRoutes } : {}),
    ...loopEnvPolicy(env),
  };
}

export interface WorkerDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  out?: (line: string) => void;
  err?: (text: string) => void;
  schedule?: Schedule;
  scriptedIdleMs?: number;
  termination?: AbortSignal;
  reportGraceMs?: number;
  claimKey?: string;
}

/** See specs/worker-pool "Worker loop: nothing claimable: work verdict". */
export function statusVerdict(body: Record<string, unknown>, runnerKinds?: readonly RunnerKind[]): WorkVerdict | undefined {
  const by = body['workByKind'];
  if (by === null || typeof by !== 'object') return undefined;
  const words: string[] = [];
  for (const kind of runnerKinds ?? RUNNER_KINDS) {
    const entry = (by as Record<string, unknown>)[kind];
    const v = entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>)['verdict'] : undefined;
    if (typeof v === 'string') words.push(v);
  }
  return words.length ? strongestVerdict(words) : undefined;
}

export async function runWorkerLoop(s: WorkerSettings, deps: WorkerDeps = {}): Promise<number> {
  const sleep = deps.sleep ?? realSleep;
  const now = deps.now ?? Date.now;
  const out = deps.out ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((text: string) => void process.stderr.write(text));
  const call: ApiCall = apiClient({ api: s.api, retryWindowMs: s.retryWindowMs, credential: s.workerToken, fetch: deps.fetch, sleep, now, termination: deps.termination });
  const term = terminationOf(deps.termination);
  const log = (event: string, c?: Pick<RemoteClaim, 'launchId' | 'taskId'>, detail?: string) => {
    out(`worker ${s.workerId} ${event} ${c?.launchId || '-'} ${c?.taskId || '-'}`);
    if (detail) err(`worker ${s.workerId} ${event}: ${detail}\n`);
  };
  const backoff = new Backoff(s.backoffMs, s.backoffMaxMs);
  let idleSince = now();
  let refusedOnce = false;
  let launches = 0;
  let current: Pick<RemoteClaim, 'launchId' | 'taskId'> | undefined;
  log('start');
  if (s.agent === 'command' && !s.runnerKinds && !s.executionProfile) {
    err(`worker ${s.workerId} warning: ORCH_WORKER_RUNNER is unset, so this loop claims launches of every runner kind, not only the kind its agent command runs\n`);
  }
  if (s.agent === 'command' && s.executionProfile?.runner === 'opencode' && !s.openCodeRoutes) {
    err(`worker ${s.workerId} warning: ORCH_WORKER_OPENCODE_ROUTES is unset, so every claim bound to an OpenCode route is released before the agent starts\n`);
  }
  void term.wait.then(() => log('terminating', current));
  const profile = s.executionProfile;
  let receiptKey: string | undefined;
  const exactClaim = async (body: Record<string, unknown>) => {
    const result = await call('POST', '/v1/claims', receiptKey ? { ...body, receiptKey } : body);
    if (result.status !== 409 || result.body.code !== 'poolReceiptRequired' || receiptKey) return result;
    receiptKey = randomBytes(24).toString('hex');
    return call('POST', '/v1/claims', { ...body, receiptKey });
  };
  const claimKey = profile ? (deps.claimKey ?? randomBytes(24).toString('hex')) : undefined;
  let legacyDaemon = false;
  const warned = new Set<string>();
  const reported = new Set<string>();

  const negotiatedRound = async (): Promise<{ result: ApiResult; verdict?: WorkVerdict } | { legacy: true } | { ended: true }> => {
    const pv = await term.race(call('POST', '/v1/claims/preview', { ...claimBody(s), executionProfile: profile }));
    if (!pv.ok) return { ended: true };
    const p = pv.value;
    if (p.status === 404 && p.body['preview'] !== true) {
      legacyDaemon = true;
      err(`worker ${s.workerId} warning: the daemon has no claims preview (an older daemon); this loop claims exactly, without negotiation\n`);
      return { legacy: true };
    }
    if (p.status !== 200) return { result: p };
    const verdict = typeof p.body['verdict'] === 'string' ? (p.body['verdict'] as WorkVerdict) : undefined;
    for (const i of Array.isArray(p.body['incompatible']) ? (p.body['incompatible'] as Array<Record<string, unknown>>) : []) {
      const k = `${String(i['launchId'])}|${String(i['reason'])}`;
      if (reported.has(k)) continue;
      reported.add(k);
      err(`worker ${s.workerId} incompatible ${String(i['taskId'])}: ${String(i['reason'])}: ${String(i['detail'] ?? '')}\n`);
    }
    const plan = planFromPreview(p.body, s.task);
    if (plan.kind === 'none') return { result: { status: 404, body: { ok: false, code: 'nothingEligible', paused: p.body['paused'] === true } }, verdict };
    const exactBody = (runner: string[], taskId?: string): Record<string, unknown> => ({
      ...claimBody({ ...s, runnerKinds: runner.length ? (runner as RunnerKind[]) : s.runnerKinds, ...(taskId && !s.task ? { task: taskId } : {}) }),
    });
    if (plan.kind === 'exact') return { result: await exactClaim(exactBody(plan.runner, plan.taskId)), verdict };
    const body = { ...claimBody(s), executionProfile: profile, claimKey, graphRev: p.body['graphRev'], policyDigest: p.body['policyDigest'] };
    let r = await call('POST', '/v1/claims', body);
    for (let n = 0; r.status === 202 && n < MAX_PENDING_REPEATS; n++) {
      if (n === 0) log('binding-pending', { launchId: String(r.body['launchId'] ?? ''), taskId: String(r.body['taskId'] ?? '') });
      idleSince = now();
      const expiresAt = Number(r.body['expiresAt']);
      if (Number.isFinite(expiresAt) && now() > expiresAt) break;
      const wait = Math.min(Math.max(1, Number(r.body['retryAfterMs']) || s.backoffMs), s.backoffMaxMs);
      if (!(await term.race(sleep(wait))).ok) return { ended: true };
      r = await call('POST', '/v1/claims', body);
    }
    if (r.status === 202) return { result: { status: 404, body: { ok: false, code: 'bindingPending' } }, verdict: 'standby' };
    if (plan.then === 'exact' && r.status === 409 && (r.body['code'] === 'workerHoldsLaunch' || r.body['code'] === 'negotiationUnavailable' || r.body['code'] === 'disallowedTarget')) {
      r = await exactClaim(exactBody(Array.isArray(p.body['exactRunner']) ? (p.body['exactRunner'] as string[]) : []));
    }
    return { result: r, verdict };
  };

  for (;;) {
    if (term.requested()) return 0;
    let c: ApiResult;
    let previewed: { verdict?: WorkVerdict } | undefined;
    try {
      if (profile && !legacyDaemon) {
        const round = await negotiatedRound();
        if ('ended' in round) return 0;
        if ('legacy' in round) continue;
        c = round.result;
        if (c.status !== 400 && c.status !== 401) previewed = { verdict: round.verdict };
      } else c = await exactClaim(claimBody(s));
    } catch (e) {
      if (term.requested()) {
        err(`worker ${s.workerId} claim: no answer: ${e instanceof Error ? e.message : String(e)}\n`);
        return 0;
      }
      throw e;
    }
    if (c.status === 200) {
      const claim = claimOf(c.body);
      const ownerCall: ApiCall = (method, route, body, proof) => {
        const owned = route === `/v1/launches/${claim.launchId}/usage` || route === `/v1/launches/${claim.launchId}/release`;
        return call(method, route, body, owned ? { launch: claim.token } : proof);
      };
      let routeRefused = false;
      const tools: LaunchTools = {
        log,
        err,
        sleep,
        schedule: deps.schedule,
        scriptedIdleMs: deps.scriptedIdleMs,
        term,
        reportGraceMs: deps.reportGraceMs ?? DEFAULT_REPORT_GRACE_MS,
        defaultFingerprint: cloneFingerprint,
        onRouteRefused: () => (routeRefused = true),
      };
      if (term.requested()) {
        log('claimed', claim);
        return releaseUnstarted(ownerCall, s, claim, tools);
      }
      if (profile && claim.binding) {
        const mismatch = boundProfileMismatch(claim, profile);
        if (mismatch) {
          log('claimed', claim);
          log('profile-mismatch', claim, mismatch);
          await release(ownerCall, s, claim, `the worker cannot execute the bound profile: ${mismatch}`, tools, undefined, true);
          if (!(await term.race(sleep(backoff.delay()))).ok) return 0;
          continue;
        }
        const line = warningLine(claim.binding);
        if (line && !warned.has(claim.binding.warning!.id!)) {
          warned.add(claim.binding.warning!.id!);
          log('profile-warning', claim, line);
        }
      }
      refusedOnce = false;
      current = claim;
      const exit = await workLaunch(s, ownerCall, claim, tools);
      current = undefined;
      if (!routeRefused) backoff.reset();
      if (exit !== undefined) return exit;
      if (term.requested()) return 0;
      idleSince = now();
      if (s.maxLaunches && ++launches >= s.maxLaunches) {
        log('max-launches');
        return 0;
      }
      if (routeRefused && !(await term.race(sleep(backoff.delay()))).ok) return 0;
      continue;
    }
    if (term.requested()) return 0;
    if (c.status === 400 || c.status === 401) {
      log('claim-refused', undefined, `${c.status} ${JSON.stringify(c.body).slice(0, 300)}`);
      return 1;
    }
    if (c.status !== 404 && !refusedOnce) {
      refusedOnce = true;
      log('claim-refused', undefined, `${c.status} ${JSON.stringify(c.body).slice(0, 300)}`);
    }
    let verdict: WorkVerdict | undefined;
    let finished = false;
    if (previewed?.verdict !== undefined) {
      verdict = previewed.verdict;
      finished = verdict === 'finished';
    } else {
      const read = await term.race(call('GET', '/v1/status'));
      if (!read.ok) return 0;
      const st = read.value;
      verdict = st.status === 200 ? statusVerdict(st.body, s.runnerKinds) : undefined;
      finished = st.status === 200 && (st.body['finished'] === true || verdict === 'finished');
    }
    if (finished) {
      log('finished');
      return 0;
    }
    if (verdict === 'standby' && !s.task) idleSince = now();
    if (s.idleExitMs > 0 && now() - idleSince >= s.idleExitMs) {
      log('idle-exit');
      return 0;
    }
    if (!(await term.race(sleep(backoff.delay()))).ok) return 0;
  }
}

export const USAGE = `orchestrator-worker: the remote worker loop.

Claims remote launches from the orchestrator daemon, works each in a cached clone
of the repository on the launch branch, and claims again; exits 0 when the run is
finished. Environment:
  ORCH_API                   the daemon's URL (required)
  POD_NAME                   the worker id; else ORCH_WORKER_ID; else the host name
  ORCH_WORKER_CACHE          clone cache directory (default ${DEFAULT_WORKER_CACHE})
  ORCH_WORKER_AGENT          scripted | command (default command)
  ORCH_WORKER_COMMAND        the agent command template for command; {brief}, {briefJson},
                             {worktree}, {launchId}, {taskId}, {mcpConfig}, {allowedTools},
                             {model} and {effort} are substituted
  ORCH_WORKER_IDLE_EXIT_MS   exit 0 after this long with nothing claimed (default 0, never); the time does not count while work for the worker's kinds is being prepared, worked or verified (it does with ORCH_WORKER_TASK)
  ORCH_WORKER_TASK           claim only this task id (default: any task)
  ORCH_WORKER_RUNNER         claim only launches of this runner kind, or of a comma-separated list
                             of kinds (claude-code, codex, opencode, agy); default: every runner kind
  ORCH_WORKER_MAX_LAUNCHES   exit 0 after this many launches (default 0, never)
  ORCH_WORKER_EXECUTION_PROFILE
                             the JSON execution profile of the agent command this loop runs
                             (protocol 1, runner, inventory, features); or
  ORCH_WORKER_EXECUTION_PROFILE_FILE
                             a file holding it. With a profile the loop previews (POST
                             /v1/claims/preview), negotiates a pull binding when the run allows
                             it, prints the translation warning before the agent starts, and
                             stops on its own preview verdict; without one it claims exactly
  ORCH_WORKER_OPENCODE_ROUTES
                             the JSON OpenCode route material (protocol 1, endpointPolicies,
                             models) of the routes the profile lists; or
  ORCH_WORKER_OPENCODE_ROUTES_FILE
                             a file holding it. A claim bound to an OpenCode route runs only when
                             the route built from it verifies (opencode debug config --pure in the
                             clone) and ORCH_WORKER_COMMAND is one plain opencode command carrying
                             it; otherwise it is released before the agent starts (route-refused)
  ORCH_RUNNER_ENV          names (or NAME_* patterns) the agent gets from this environment, added
                             to the built-in runner allowlist; nothing else is inherited
  ORCH_GIT_ENV               names added to the built-in allowlist of git subprocesses
  ORCH_GIT_SSH_KEY_FILE      a mounted private key: git and the agent get GIT_SSH_COMMAND naming it
  ORCH_GIT_KNOWN_HOSTS_FILE  a mounted known_hosts file checked strictly with that key
  ORCH_RETRY_WINDOW_MS       how long connection failures are retried (default ${DEFAULT_RETRY_WINDOW_MS})
  ORCH_WORKER_TOKEN          the daemon's worker token, from a Secret; required when the daemon sets one
                             (never passed to the agent)
  ORCH_WORKER_BACKOFF_MS     first poll delay with nothing claimable (default ${DEFAULT_BACKOFF_MS})
  ORCH_WORKER_BACKOFF_MAX_MS the longest poll delay (default ${DEFAULT_BACKOFF_MAX_MS})
  ORCH_WORKER_AGENT_STOP_MS  on SIGTERM or SIGINT, how long the agent has to exit before SIGKILL
                             (default ${DEFAULT_AGENT_STOP_MS}); the launch is then committed, pushed and
                             released with keep and reason podTerminating; the same limit applies
                             when a heartbeat is answered 401 (the daemon ended the launch) and the
                             command agent is stopped, at once or after a 30 s grace when it reported
`;

if (isEntrypoint(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(USAGE);
  } else {
    let settings: WorkerSettings;
    try {
      settings = workerSettings(process.env);
      if (settings.envPolicy) setEnvPolicy(settings.envPolicy);
    } catch (e) {
      process.stderr.write(`orchestrator-worker: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(2);
    }
    const exit = (code: number) => process.stdout.write('', () => process.exit(code));
    const termination = new AbortController();
    const onSignal = () => termination.abort();
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    runWorkerLoop(settings, { termination: termination.signal }).then(exit, (e) => {
      process.stderr.write(`orchestrator-worker: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
      exit(1);
    });
  }
}

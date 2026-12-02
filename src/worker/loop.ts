#!/usr/bin/env node
/**
 * orchestrator-worker: the remote worker loop. It claims a remote launch over the daemon's API, prepares its own clone
 * of the repository on the launch branch, writes the brief and the MCP config into `.orchestrator/`, runs the agent
 * (a command template, or the scripted agent), relays a fallback report the agent left, and claims again. With nothing
 * claimable it polls with backoff, and it exits 0 when the run is finished or after the idle limit.
 * See specs/worker-pool.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isEntrypoint } from '../entry.js';
import { allowedEnv, type EnvPolicy, loopEnvPolicy, setEnvPolicy, sshEnv, withoutStore } from '../runs/childEnv.js';
import type { Launch } from '../state/store.js';
import { isRunnerKind, RUNNER_KINDS, type RunnerKind } from '../runner/selection.js';
import { type ExecutionProfile, parseExecutionProfile } from '../runner/equivalence.js';
import { strongestVerdict, type WorkVerdict } from '../loop/verdict.js';
import { fixedSlots, quoteRules, substitute, templateEffortConflict } from '../runner/command.js';
import { shimCommand, shimEnv } from '../runner/shim-command.js';
import { claimNeedsOpenCodeRoute, enforceClaimedOpenCodeRoute, openCodeRouteMaterialFromText, OpenCodeRouteRefused, type ClaimedOpenCodeProfile, type OpenCodeRouteMaterial, type OpenCodeSettings } from '../runner/opencode.js';
import { treeFingerprint } from '../workspace/fingerprint.js';
import { FALLBACK_FILE, gitOut, ORCH_DIR, prepareClone } from './clone.js';
import { type ApiCall, apiClient, type ApiResult, realSleep } from './http.js';
import { runScriptedAgent } from './scripted.js';
import { TailKeeper, type UsagePostBody, usagePostBody } from './usage.js';
import { type AgentHandle, DEFAULT_AGENT_STOP_MS, handBack, handBackExitCode, POD_TERMINATING, pushHead, stopAgent, TERMINATION_CALL_MS, TERMINATION_PUSH_MS, withLimit } from './terminate.js';

export const DEFAULT_WORKER_CACHE = '/var/cache/orchestrator';
export const DEFAULT_RETRY_WINDOW_MS = 60_000;
export const DEFAULT_BACKOFF_MS = 1000;
export const DEFAULT_BACKOFF_MAX_MS = 30_000;
/** How long a command agent whose launch reported has to exit by itself after a heartbeat was answered 401. */
export const DEFAULT_REPORT_GRACE_MS = 30_000;

export type WorkerAgent = 'scripted' | 'command';

export interface WorkerSettings {
  /** The daemon's API (`ORCH_API`). */
  api: string;
  /** `POD_NAME`, else `ORCH_WORKER_ID`, else the host name. */
  workerId: string;
  /** The worker token (`ORCH_WORKER_TOKEN`), sent on the worker routes and the status read; never in the agent's environment. */
  workerToken?: string;
  /** The clone cache (`ORCH_WORKER_CACHE`). */
  cache: string;
  agent: WorkerAgent;
  /** The agent command template (`ORCH_WORKER_COMMAND`); required for the `command` agent. */
  command?: string;
  /** Exit 0 after this long with nothing claimed, restarted while the verdict for the loop's kinds is standby; 0 never (`ORCH_WORKER_IDLE_EXIT_MS`). */
  idleExitMs: number;
  /** How long connection failures are retried (`ORCH_RETRY_WINDOW_MS`). */
  retryWindowMs: number;
  /** The first delay after a 404 (`ORCH_WORKER_BACKOFF_MS`), doubled up to `backoffMaxMs` (`ORCH_WORKER_BACKOFF_MAX_MS`). */
  backoffMs: number;
  backoffMaxMs: number;
  /** Claim only this task id (`ORCH_WORKER_TASK`); unset claims any. */
  task?: string;
  /** Exit 0 after this many launches (`ORCH_WORKER_MAX_LAUNCHES`); unset or 0 never. */
  maxLaunches?: number;
  /** On termination, how long the agent's process group has after SIGTERM before SIGKILL (`ORCH_WORKER_AGENT_STOP_MS`); unset is 10000. */
  agentStopMs?: number;
  /** The runner kinds this loop claims (`ORCH_WORKER_RUNNER`, one kind or a comma-separated list); absent claims any kind. */
  runnerKinds?: RunnerKind[];
  /** The allowlist settings (`ORCH_RUNNER_ENV`, `ORCH_GIT_ENV`, `ORCH_GIT_SSH_KEY_FILE`, ...); the entry applies them process-wide. */
  envPolicy?: EnvPolicy;
  /**
   * The execution profile of the agent this loop runs (`ORCH_WORKER_EXECUTION_PROFILE`, JSON, or
   * `ORCH_WORKER_EXECUTION_PROFILE_FILE`), validated and digested as the daemon does. Configured by the operator for the
   * worker's real agent command; never derived from a model the loop does not execute. Absent: the loop is a legacy,
   * exact client and never previews or negotiates. See docs/remote-profile-negotiation.md.
   */
  executionProfile?: ExecutionProfile;
  /**
   * The OpenCode route material of this worker environment (`ORCH_WORKER_OPENCODE_ROUTES`, JSON, or
   * `ORCH_WORKER_OPENCODE_ROUTES_FILE`): the endpoint policy bodies and per-model adapter inputs of the routes its
   * execution profile lists (PPE repair 7.1). A claim bound to an OpenCode route runs only with it; see
   * docs/opencode-profile-adapter.md "Route material".
   */
  openCodeRoutes?: OpenCodeRouteMaterial;
}

/**
 * The execution profile from the loop's environment: undefined when neither variable is set; throws naming the variable
 * when both are set, the file cannot be read, the value is not JSON, the profile is invalid, or its runner is outside
 * the loop's runner filter.
 */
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

/**
 * The OpenCode route material from the loop's environment: undefined when neither variable is set; throws naming the
 * variable when both are set, the file cannot be read, or the material is invalid.
 */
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

/** `ORCH_WORKER_RUNNER` parsed: undefined when unset or blank; throws naming the variable on a value outside the kinds. */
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

/** The loop's settings from its environment; throws naming the variable that is missing or malformed. */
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
  // Effort omission: an omitted effort fills {effort} with nothing, so a template that still carries an effort (a
  // dangling flag, an inline #variant) cannot honour it. Such a loop must not claim to support omission.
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

/** The claim body: the worker, access remote, the task filter, and the runner filter (a string for one kind, a list for several). */
export function claimBody(s: Pick<WorkerSettings, 'workerId' | 'task' | 'runnerKinds'>): Record<string, unknown> {
  const kinds = s.runnerKinds;
  return {
    workerId: s.workerId,
    access: 'remote',
    ...(s.task ? { taskId: s.task } : {}),
    ...(kinds && kinds.length > 0 ? { runner: kinds.length === 1 ? kinds[0] : [...kinds] } : {}),
  };
}

/** The delays between claims while nothing is claimable: `first`, doubling, capped at `max`; reset after a claim. */
export class Backoff {
  private next: number;
  constructor(
    private readonly first: number,
    private readonly max: number,
  ) {
    this.next = first;
  }
  delay(): number {
    const d = this.next;
    this.next = Math.min(this.next * 2, this.max);
    return d;
  }
  reset(): void {
    this.next = this.first;
  }
}

/** The fields of a remote claim response the loop uses. See specs/pull-runner "Claim". */
export interface RemoteClaim {
  launchId: string;
  taskId: string;
  token: string;
  branch: string;
  baseSha: string;
  repoUrl?: string;
  model?: string;
  effort?: string;
  brief?: Record<string, unknown>;
  briefMarkdown?: string;
  carry?: { interrupted?: { headSha?: string } };
  /** The lease facts of the claim (`lease.ttlMs`, `lease.renewEveryMs`). */
  lease?: { ttlMs?: number; renewEveryMs?: number };
  /** The runner the launch was prepared (or bound) for. */
  runner?: string;
  /** A negotiated claim's public binding record: its bound target and any translation warning. */
  binding?: NegotiatedBinding;
  /** The claim's `opencode` block: the effective runner.opencode settings, the permission rules, and a bound route's `profile`. */
  opencode?: RemoteOpenCodeBlock;
}

/** The parts of a claim's `opencode` block the loop reads (src/loop/orchestrator.ts runnerBlocks). */
export interface RemoteOpenCodeBlock {
  settings?: OpenCodeSettings & { command?: string };
  allowedTools?: string[];
  maxWaitMs?: number;
  profile?: ClaimedOpenCodeProfile;
}

/** The parts of a negotiated claim's public `binding` the loop reads. See docs/negotiated-claim-artifacts.md. */
export interface NegotiatedBinding {
  bindingId?: string;
  outcome?: string;
  target?: { runner?: string; model?: string; effort?: string | null; effortControl?: string; effortAction?: string };
  source?: { runner?: string; model?: string; effort?: string };
  warning?: { id?: string; message?: string; ruleId?: string };
}

function claimOf(body: Record<string, unknown>): RemoteClaim {
  const str = (k: string) => (typeof body[k] === 'string' ? (body[k] as string) : undefined);
  return {
    launchId: str('launchId') ?? '',
    taskId: str('taskId') ?? '',
    token: str('token') ?? '',
    branch: str('branch') ?? '',
    baseSha: str('baseSha') ?? '',
    repoUrl: str('repoUrl'),
    model: str('model'),
    effort: str('effort'),
    brief: body['brief'] && typeof body['brief'] === 'object' ? (body['brief'] as Record<string, unknown>) : undefined,
    briefMarkdown: str('briefMarkdown'),
    carry: body['carry'] && typeof body['carry'] === 'object' ? (body['carry'] as RemoteClaim['carry']) : undefined,
    lease: body['lease'] && typeof body['lease'] === 'object' ? (body['lease'] as RemoteClaim['lease']) : undefined,
    ...(str('runner') ? { runner: str('runner') } : {}),
    ...(body['binding'] && typeof body['binding'] === 'object' ? { binding: body['binding'] as NegotiatedBinding } : {}),
    ...(body['opencode'] && typeof body['opencode'] === 'object' ? { opencode: body['opencode'] as RemoteOpenCodeBlock } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Profile negotiation (provider-profile-equivalence task 4.2). Only a loop configured with an execution profile runs
// any of this; without one, the loop's requests, stop rule and outputs are the legacy ones.

/** The most 202 repeats of one negotiated claim before the loop previews again (each waits the receipt's retryAfterMs). */
export const MAX_PENDING_REPEATS = 120;

/** What the loop decides from one claims preview. */
export type PreviewPlan =
  /** Send a negotiated claim (an eligible negotiated candidate, the worker's own pending binding, or a held launch). */
  | { kind: 'negotiated'; then?: 'exact' }
  /** Send an exact claim with this runner filter, naming `taskId` when the candidate is an exact-policy task. */
  | { kind: 'exact'; runner: string[]; taskId?: string }
  /** Nothing to claim for this worker now. */
  | { kind: 'none' };

/**
 * The claim a preview body advises, decided by the same rule the daemon's preview documents (docs/claims-preview.md):
 * the worker's own pending binding or a held launch are claimed again (a negotiated one only with the key, so the
 * negotiated claim goes first and an exact claim follows when the daemon says the held launch is exact); otherwise the
 * oldest eligible candidate decides: a negotiated one gets an unnamed negotiated claim, an exact one an exact claim
 * named by its task, so an exact-policy task is not missed by an unnamed claim. No candidate: nothing to claim.
 */
export function planFromPreview(body: Record<string, unknown>, task?: string): PreviewPlan {
  const negotiation = (body['negotiation'] ?? {}) as Record<string, unknown>;
  const available = negotiation['available'] === true;
  const exactRunner = Array.isArray(body['exactRunner']) ? (body['exactRunner'] as unknown[]).map(String) : [];
  // The daemon answers its owner's repeat from the binding record before any run check, so a repeat is negotiated even
  // after the operator turned equivalence off. PPE repair 7.2: `recovery` names the worker's own negotiated record
  // (held or pending), recovered only by the negotiated claim, even when the preview refuses new negotiated work.
  if ((body['recovery'] as Record<string, unknown> | undefined)?.['claim'] === 'negotiated' || body['pendingBinding']) return { kind: 'negotiated' };
  if (body['held']) return { kind: 'negotiated', then: 'exact' };
  // A loop with a task filter (ORCH_WORKER_TASK) considers only that task's candidate, and its claims keep naming it.
  const eligible = (Array.isArray(body['eligible']) ? (body['eligible'] as Array<Record<string, unknown>>) : []).filter((e) => task === undefined || e['taskId'] === task);
  const first = eligible[0];
  if (!first) return { kind: 'none' };
  if (first['claim'] === 'negotiated' && available) return { kind: 'negotiated' };
  return { kind: 'exact', runner: exactRunner, ...(task === undefined && (available || body.destination === 'remote-pool') && typeof first['taskId'] === 'string' ? { taskId: first['taskId'] } : {}) };
}

/**
 * Why a negotiated 200 must not run on this worker: its bound runner or model is not one the configured execution
 * profile can execute. Undefined when it may run, and always for an exact claim (no binding), whose contract is the
 * legacy one.
 */
export function boundProfileMismatch(claim: Pick<RemoteClaim, 'runner' | 'model' | 'binding'>, profile: ExecutionProfile): string | undefined {
  if (!claim.binding) return undefined;
  const runner = claim.binding.target?.runner ?? claim.runner;
  const model = claim.binding.target?.model ?? claim.model;
  if (runner !== profile.runner) return `the binding names runner ${String(runner)}, but this worker's execution profile runs ${profile.runner}`;
  if (claim.runner !== undefined && claim.runner !== runner) return `the claim names runner ${claim.runner}, but its binding names ${String(runner)}`;
  if (claim.model !== undefined && model !== undefined && claim.model !== model) return `the claim names model ${claim.model}, but its binding names ${model}`;
  if (!profile.inventory.some((e) => e.model === model)) return `the binding names model ${String(model)}, which is not in this worker's execution profile inventory`;
  return undefined;
}

/** The one line the loop prints for a translation warning, before the agent starts. */
export function warningLine(b: NegotiatedBinding): string | undefined {
  const w = b.warning;
  if (!w || typeof w.id !== 'string') return undefined;
  const t = b.target ?? {};
  const effort = t.effort === null || t.effort === undefined ? `no effort (${t.effortControl ?? 'unadjustable'}, ${t.effortAction ?? 'omit'})` : t.effort;
  return `${w.id}: ${w.message ?? 'profile translated'} [runs ${t.runner ?? '?'}/${t.model ?? '?'}/${effort}]`;
}

/** How often the loop heartbeats a launch: the claim's `lease.renewEveryMs`, else a third of `lease.ttlMs`; undefined without either. */
export function heartbeatEveryMs(claim: Pick<RemoteClaim, 'lease'>): number | undefined {
  const every = claim.lease?.renewEveryMs;
  if (typeof every === 'number' && Number.isFinite(every) && every > 0) return every;
  const ttl = claim.lease?.ttlMs;
  if (typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0) return Math.max(1, Math.floor(ttl / 3));
  return undefined;
}

/** The clone's fingerprint as a loop heartbeat carries it: the one function `GitWorkspace.fingerprint` uses. */
export const cloneFingerprint: (dir: string) => Promise<string> = treeFingerprint;

/** Run `fn` once after `ms`; answers a cancel. */
export type Schedule = (fn: () => void, ms: number) => () => void;

const realSchedule: Schedule = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

export interface LoopHeartbeat {
  /** Cancel the next heartbeat and wait for one in flight; none is sent after this resolves. */
  stop(): Promise<void>;
  /** Heartbeats sent so far. */
  sent(): number;
  /** Whether a heartbeat was answered 401: the launch was revoked, and none follows. */
  revoked(): boolean;
}

/**
 * The loop's heartbeat for one launch: every `everyMs` from the claim until `stop`, `POST /v1/launches/:id/heartbeat`
 * with the launch token, carrying the clone's fingerprint once the clone exists (`clone()`). It carries no text, so
 * the daemon renews the lease and counts only a changed fingerprint as progress. A 401 ends the heartbeats for the
 * launch and calls `onRevoked` once (synchronously; it must not block the heartbeat). The next heartbeat is scheduled
 * after the previous one is answered, so two never overlap.
 * See specs/worker-pool "Loop heartbeat" and "Worker loop: revoked launch".
 */
export function startLoopHeartbeat(o: { call: ApiCall; claim: Pick<RemoteClaim, 'launchId' | 'token'>; everyMs: number; clone: () => string | undefined; schedule?: Schedule; err?: (text: string) => void; fingerprint?: (dir: string) => Promise<string>; onRevoked?: () => void }): LoopHeartbeat {
  const schedule = o.schedule ?? realSchedule;
  const fingerprintOf = o.fingerprint ?? cloneFingerprint;
  let stopped = false;
  let revoked = false;
  let sent = 0;
  let cancel: (() => void) | undefined;
  let inFlight: Promise<void> | undefined;
  const beat = async () => {
    const body: Record<string, unknown> = {};
    const dir = o.clone();
    if (dir) {
      try {
        body['fingerprint'] = await fingerprintOf(dir);
      } catch (e) {
        o.err?.(`heartbeat ${o.claim.launchId}: no fingerprint: ${e instanceof Error ? e.message : String(e)}\n`);
      }
    }
    if (stopped) return;
    sent++;
    try {
      const r = await o.call('POST', `/v1/launches/${o.claim.launchId}/heartbeat`, body, o.claim.token);
      if (r.status === 401) {
        revoked = true;
        try {
          o.onRevoked?.();
        } catch (e) {
          o.err?.(`heartbeat ${o.claim.launchId}: ${e instanceof Error ? e.message : String(e)}\n`);
        }
      }
      else if (r.status !== 200) o.err?.(`heartbeat ${o.claim.launchId}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}\n`);
    } catch (e) {
      o.err?.(`heartbeat ${o.claim.launchId}: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  };
  const arm = () => {
    if (stopped || revoked) return;
    cancel = schedule(() => {
      cancel = undefined;
      inFlight = beat().finally(() => {
        inFlight = undefined;
        arm();
      });
    }, o.everyMs);
  };
  arm();
  return {
    stop: async () => {
      stopped = true;
      cancel?.();
      cancel = undefined;
      await inFlight;
    },
    sent: () => sent,
    revoked: () => revoked,
  };
}

/** The commit a launch's branch starts at: the kept head of an interrupted attempt, else the base. */
export function startOf(claim: Pick<RemoteClaim, 'baseSha' | 'carry'>): string {
  const head = claim.carry?.interrupted?.headSha;
  return typeof head === 'string' && head ? head : claim.baseSha;
}

/**
 * The agent command for a launch: the template with its slots filled by the same substitution every runner uses
 * (`substitute` and `fixedSlots` in src/runner/command.ts), with the clone as the worktree and the brief's allow list
 * in `{allowedTools}`. See specs/worker-pool "Agent command".
 */
export function composeAgentCommand(template: string, claim: Pick<RemoteClaim, 'launchId' | 'taskId' | 'model' | 'effort' | 'brief'>, clone: string): string {
  const rules = Array.isArray(claim.brief?.['allowedTools']) ? (claim.brief!['allowedTools'] as unknown[]).map(String) : [];
  return substitute(template, {
    ...fixedSlots({ worktree: clone, launchId: claim.launchId, taskId: claim.taskId, model: claim.model, effort: claim.effort as Launch['effort'] }),
    allowedTools: quoteRules(rules),
  });
}

export interface WorkerDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** One line to stdout per step. */
  out?: (line: string) => void;
  /** Details and the agent's output (stderr). */
  err?: (text: string) => void;
  /** The heartbeat timer (default `setTimeout`). */
  schedule?: Schedule;
  /** The scripted agent's silent step before it works, in ms (tests of the heartbeat). */
  scriptedIdleMs?: number;
  /**
   * The termination request: once aborted the loop stops the agent, hands a held launch back and claims no more. The
   * entry point aborts it on SIGTERM and SIGINT. See specs/worker-pool "Pod termination".
   */
  termination?: AbortSignal;
  /**
   * After a heartbeat answered 401, how long a command agent whose task is submitted or done has to exit by itself
   * before it is stopped (default 30000). See specs/worker-pool "Worker loop: revoked launch: report grace".
   */
  reportGraceMs?: number;
  /** The negotiated claim key (tests); default 24 random bytes per process. Used only with an execution profile. */
  claimKey?: string;
}

/** The termination request as the loop reads it: whether it was made, and a race against it. */
interface Termination {
  requested(): boolean;
  /** Resolves when the termination is requested; never without a request. */
  wait: Promise<void>;
  /** `p`'s value, or `{ ok: false }` when the termination is requested first (a later rejection of `p` is dropped). */
  race<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }>;
}

function terminationOf(signal: AbortSignal | undefined): Termination {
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
        // One listener per race, removed when `p` settles, so an idle loop's rounds leave nothing behind.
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

/** Where the daemon has a launch after its agent exited: reported (submitted or done), still held by this worker, or ended. */
export function launchState(status: Record<string, unknown>, workerId: string, claim: Pick<RemoteClaim, 'launchId' | 'taskId'>): 'reported' | 'held' | 'ended' {
  const by = (status['byStatus'] ?? {}) as Record<string, unknown>;
  const has = (k: string) => Array.isArray(by[k]) && (by[k] as unknown[]).includes(claim.taskId);
  if (has('submitted') || has('done')) return 'reported';
  const workers = Array.isArray(status['workers']) ? (status['workers'] as Array<Record<string, unknown>>) : [];
  const holds = workers.some((w) => w['id'] === workerId && w['launchId'] === claim.launchId);
  return holds && (has('running') || has('waiting')) ? 'held' : 'ended';
}

/**
 * The work verdict for the loop's kinds from a GET /v1/status body: the strongest (strongestVerdict) of
 * `workByKind.<kind>.verdict` over `runnerKinds`, else over every runner kind. Undefined when the body carries no
 * verdict for any of them (an older daemon): the loop then reads only `finished`. See specs/worker-pool
 * "Worker loop: nothing claimable: work verdict".
 */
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

/** Run the loop until the run is finished or the idle limit passes (0), or a fatal claim refusal (1). */
export async function runWorkerLoop(s: WorkerSettings, deps: WorkerDeps = {}): Promise<number> {
  const sleep = deps.sleep ?? realSleep;
  const now = deps.now ?? Date.now;
  const out = deps.out ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((text: string) => void process.stderr.write(text));
  // The termination request aborts every call in flight and leaves it, and every later call, a short retry window,
  // so the hand-back fits the grace period.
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
  // With an execution profile, exact claims are narrowed to the preview's exactRunner (the profile's runner).
  if (s.agent === 'command' && !s.runnerKinds && !s.executionProfile) {
    err(`worker ${s.workerId} warning: ORCH_WORKER_RUNNER is unset, so this loop claims launches of every runner kind, not only the kind its agent command runs\n`);
  }
  if (s.agent === 'command' && s.executionProfile?.runner === 'opencode' && !s.openCodeRoutes) {
    err(`worker ${s.workerId} warning: ORCH_WORKER_OPENCODE_ROUTES is unset, so every claim bound to an OpenCode route is released before the agent starts\n`);
  }
  void term.wait.then(() => log('terminating', current));
  // Profile negotiation (task 4.2): only with a configured execution profile. The claim key is this process's secret: it
  // goes only into negotiated claim bodies, never into a log line, an event or the agent's environment.
  const profile = s.executionProfile;
  let receiptKey: string | undefined;
  const exactClaim = async (body: Record<string, unknown>) => {
    const result = await call('POST', '/v1/claims', receiptKey ? { ...body, receiptKey } : body);
    if (result.status !== 409 || result.body.code !== 'poolReceiptRequired' || receiptKey) return result;
    receiptKey = randomBytes(24).toString('hex');
    return call('POST', '/v1/claims', { ...body, receiptKey });
  };
  const claimKey = profile ? (deps.claimKey ?? randomBytes(24).toString('hex')) : undefined;
  // A daemon without POST /v1/claims/preview (older than task 2.3) is worked as a legacy, exact client.
  let legacyDaemon = false;
  const warned = new Set<string>();
  const reported = new Set<string>();
  /** One claim round of a profile-configured loop: preview, then the claim it advises; the preview's verdict when nothing was claimed. */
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
    // Why a task is not this worker's, once per task and reason: a missing mapping shows here, not as a claim retry loop.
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
    // A pending binding: the same request again (same key and profile, no new preview) after the receipt's retryAfterMs,
    // bounded by the reservation's expiry and MAX_PENDING_REPEATS. The receipt carries no token, so nothing runs meanwhile.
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
    // A held launch that is exact (or a daemon that cannot negotiate it): the exact claim hands it back.
    // A narrowed allowedTargets refuses the negotiated request too (disallowedTarget); the exact claim still hands back an exact held launch.
    if (plan.then === 'exact' && r.status === 409 && (r.body['code'] === 'workerHoldsLaunch' || r.body['code'] === 'negotiationUnavailable' || r.body['code'] === 'disallowedTarget')) {
      r = await exactClaim(exactBody(Array.isArray(p.body['exactRunner']) ? (p.body['exactRunner'] as string[]) : []));
    }
    return { result: r, verdict };
  };
  for (;;) {
    if (term.requested()) return 0;
    // A claim in flight is aborted and sent again within TERMINATION_CALL_MS: a launch it answers is released at once,
    // without keep, and no answer exits 0.
    let c: ApiResult;
    // The preview's worker-specific verdict, which replaces the status read of an exact loop; undefined without one.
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
      const tools: LaunchTools = { log, err, sleep, schedule: deps.schedule, scriptedIdleMs: deps.scriptedIdleMs, term, reportGraceMs: deps.reportGraceMs ?? DEFAULT_REPORT_GRACE_MS, onRouteRefused: () => (routeRefused = true) };
      if (term.requested()) {
        log('claimed', claim);
        return releaseUnstarted(ownerCall, s, claim, tools);
      }
      if (profile && claim.binding) {
        // The worker runs the bound target, which must be one its own execution profile can execute.
        const mismatch = boundProfileMismatch(claim, profile);
        if (mismatch) {
          log('claimed', claim);
          log('profile-mismatch', claim, mismatch);
          await release(ownerCall, s, claim, `the worker cannot execute the bound profile: ${mismatch}`, tools);
          if (!(await term.race(sleep(backoff.delay()))).ok) return 0;
          continue;
        }
        // One warning per binding, printed before the agent runs; a repeated claim of the same binding prints nothing.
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
      // A launch that ran resets the backoff; one released for its route keeps growing it (below).
      if (!routeRefused) backoff.reset();
      if (exit !== undefined) return exit;
      if (term.requested()) return 0;
      idleSince = now();
      if (s.maxLaunches && ++launches >= s.maxLaunches) {
        log('max-launches');
        return 0;
      }
      // A launch released for a route this worker cannot enforce waits a backoff step before the next claim, as a profile
      // mismatch does, so a worker without the right material does not claim and release the same task in a tight loop.
      if (routeRefused && !(await term.race(sleep(backoff.delay()))).ok) return 0;
      continue;
    }
    if (term.requested()) return 0;
    // 400: a malformed claim; 401: no worker token or a wrong one (ORCH_WORKER_TOKEN). Neither changes by waiting.
    if (c.status === 400 || c.status === 401) {
      log('claim-refused', undefined, `${c.status} ${JSON.stringify(c.body).slice(0, 300)}`);
      return 1;
    }
    // 404: nothing claimable (or paused); 409: the graph is not loaded, or the run's access is not remote. Both wait.
    if (c.status !== 404 && !refusedOnce) {
      refusedOnce = true;
      log('claim-refused', undefined, `${c.status} ${JSON.stringify(c.body).slice(0, 300)}`);
    }
    // A profile-configured loop stops on its own preview verdict (task 4.2): workByKind counts only launches prepared for
    // its runner, so it would stop while translated work for it is still parked. A loop without a preview reads status.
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
    // Work for the loop's kinds is being prepared, worked or verified: the idle limit starts again. A loop with a task
    // filter keeps the plain limit, since a verdict per kind says nothing about its one task. `claim` resets nothing:
    // only a claim that succeeds does, so a loop whose claims keep missing can still leave.
    if (verdict === 'standby' && !s.task) idleSince = now();
    if (s.idleExitMs > 0 && now() - idleSince >= s.idleExitMs) {
      log('idle-exit');
      return 0;
    }
    if (!(await term.race(sleep(backoff.delay()))).ok) return 0;
  }
}

interface LaunchTools {
  log: (event: string, c?: Pick<RemoteClaim, 'launchId' | 'taskId'>, detail?: string) => void;
  err: (text: string) => void;
  sleep: (ms: number) => Promise<void>;
  schedule?: Schedule;
  scriptedIdleMs?: number;
  term: Termination;
  reportGraceMs: number;
  /** Called when the launch was released for a route this worker cannot enforce (route-refused). */
  onRouteRefused?: () => void;
}

/**
 * One claimed launch, from the clone to the daemon's verdict. Never throws: a failure is logged and the loop claims
 * again. Answers the loop's exit code when the termination was requested during the launch, else nothing.
 */
async function workLaunch(s: WorkerSettings, call: ApiCall, claim: RemoteClaim, t: LaunchTools): Promise<number | undefined> {
  const { log } = t;
  log('claimed', claim);
  let clone: string | undefined;
  // Heartbeats run from the claim until the agent exits, whether or not the agent calls the API itself.
  const every = heartbeatEveryMs(claim);
  // Resolves when a heartbeat is answered 401: the daemon has ended the launch. Only the command agent acts on it.
  let onRevoked: () => void = () => undefined;
  const revoked = new Promise<void>((resolve) => (onRevoked = resolve));
  const heartbeat = every !== undefined ? startLoopHeartbeat({ call, claim, everyMs: every, clone: () => clone, schedule: t.schedule, err: t.err, onRevoked }) : undefined;
  // On termination a heartbeat in flight is awaited for at most TERMINATION_CALL_MS.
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

/**
 * The launch's work after the claim: clone, agent, relay, verdict. Stops the heartbeat once the agent has exited.
 * Answers the loop's exit code when the termination was requested, else nothing.
 */
async function workClaimed(s: WorkerSettings, call: ApiCall, claim: RemoteClaim, t: LaunchTools, setClone: (dir: string) => void, stopHeartbeat: () => Promise<void>, revoked: Promise<void>): Promise<number | undefined> {
  const { log, term } = t;
  const ending = () => (term.requested() ? 0 : undefined);
  let accepted = false;
  let clone: string | undefined;
  // The usage the command agent printed at the end of its standard output, parsed once the agent has exited.
  let usage: UsagePostBody | undefined;
  try {
    if (!claim.repoUrl) throw new Error('the claim carries no repoUrl (set git.workerOriginUrl or git.originUrl on the daemon)');
    // The clone is not awaited past a termination request: the launch is released at once, and the container's end removes git.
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
    await release(call, s, claim, `the worker could not prepare its clone: ${e instanceof Error ? e.message : String(e)}`, t);
    return ending();
  }
  log('checkout', claim, `${clone} on ${claim.branch} at ${startOf(claim)}`);
  try {
    await writeLaunchFiles(s, claim, clone);
    if (term.requested()) {
      await stopHeartbeat();
      return releaseUnstarted(call, s, claim, t);
    }
    // PPE repair 7.1: a command agent's claim bound to an OpenCode route runs only on the verified route, else it is
    // released here, before anything of the agent runs.
    let run: AgentRun | undefined;
    if (s.agent === 'command') {
      try {
        run = await agentRunOf(s, claim, clone);
      } catch (e) {
        if (!(e instanceof OpenCodeRouteRefused)) throw e;
        log('route-refused', claim, e.detail);
        t.onRouteRefused?.();
        await stopHeartbeat();
        await release(call, s, claim, e.message, t);
        return ending();
      }
    }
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
      const agent = runCommand(run!.command, clone, run!.env, t.err, (d) => kept.push(d));
      // The agent runs until it exits, the termination is requested, or the daemon ended the launch (a heartbeat answered
      // 401, see revokedWatch). The daemon owns silence: the loop has no clock of its own.
      let agentDone = false;
      void agent.closed.then(() => (agentDone = true));
      const watch = revoked.then(() => revokedWatch(s, call, claim, t, agent.closed, () => agentDone));
      const first = await Promise.race([
        agent.closed.then((code) => ({ why: 'exit' as const, code })),
        term.wait.then(() => ({ why: 'term' as const })),
        watch.then((stop) => (stop ? { why: 'revoked' as const } : new Promise<never>(() => undefined))),
      ]);
      let code: number;
      if (first.why === 'exit') code = first.code;
      else {
        if (first.why === 'revoked') log('agent-ended', claim, 'the daemon ended the launch (a heartbeat was answered 401)');
        // One stop whichever fired first: SIGTERM to the agent's group, SIGKILL after the limit. After a SIGKILL only the exit
        // is awaited, not the pipes, which a child in a group of its own may still hold.
        const stopped = await stopAgent(agent, s.agentStopMs ?? DEFAULT_AGENT_STOP_MS);
        code = stopped.killed ? stopped.code : await agent.closed;
      }
      t.err(`worker ${s.workerId} agent ${claim.taskId} exited with ${code}\n`);
      // Only after the exit: an agent stopped by SIGTERM may still print its result object as it stops.
      usage = usagePostBody(kept.text(), { workerId: s.workerId, model: claim.model });
    }
    log('agent-exit', claim);
  } catch (e) {
    log('agent-error', claim, e instanceof Error ? e.message : String(e));
  }
  await stopHeartbeat();
  const relayed = await relayFallback(s, call, claim, clone, t);
  accepted ||= relayed;
  let state: 'reported' | 'held' | 'ended' = 'ended';
  let read = false;
  try {
    const st = await call('GET', '/v1/status');
    if (st.status === 200) {
      state = launchState(st.body, s.workerId, claim);
      read = true;
    } else t.err(`worker ${s.workerId} status: ${st.status} ${JSON.stringify(st.body).slice(0, 200)}\n`);
  } catch (e) {
    t.err(`worker ${s.workerId} status: ${e instanceof Error ? e.message : String(e)}\n`);
  }
  // The usage post is the last step of the launch, after the verdict, on every path.
  if (accepted || state === 'reported') {
    log('report accepted', claim);
    await postUsage(call, claim, usage, t);
    return ending();
  }
  // Terminating, a status that could not be read counts as held: the work is pushed, and the release tried.
  if (term.requested() && (state === 'held' || !read)) {
    const handed = await handBackLaunch(s, call, claim, clone, t);
    // Within the grace period: posted only after a release that was answered, whatever its status.
    if (handed.answered) await postUsage(call, claim, usage, t);
    return handed.code;
  }
  if (state === 'held') await release(call, s, claim, 'the agent exited without a report', t);
  else log('ended', claim);
  await postUsage(call, claim, usage, t);
  return ending();
}

/**
 * What the loop does once a heartbeat of a command agent's launch was answered 401: it reads `GET /v1/status` once.
 * When the task is submitted or done the agent keeps `reportGraceMs` to exit by itself (so its usage object is
 * printed); in any other state, or when the status cannot be read, it is stopped at once. Answers true when the agent
 * should be stopped, false when it exited first or the termination was requested (the loop stops it then).
 * See specs/worker-pool "Worker loop: revoked launch: command agent".
 */
async function revokedWatch(s: WorkerSettings, call: ApiCall, claim: RemoteClaim, t: LaunchTools, closed: Promise<number>, exited: () => boolean): Promise<boolean> {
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
    // The report grace: the agent prints its usage object as it exits; termination during the grace stops it at once.
    const gone = await withLimit(Promise.race([closed.then(() => true), t.term.wait.then(() => true)]), t.reportGraceMs);
    if (gone || exited() || t.term.requested()) return false;
  }
  return true;
}

/**
 * Post the usage the agent printed to `POST /v1/launches/:id/usage` (no launch token). A post recorded prints the
 * `usage` line; any other answer, or a post that cannot be sent, goes to stderr and changes nothing else.
 * See specs/worker-pool "Usage post".
 */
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

/**
 * Hand a held launch back on termination (see src/worker/terminate.ts): the loop's exit code, and whether the release
 * was answered (with any status), which the usage post waits for.
 */
async function handBackLaunch(s: WorkerSettings, call: ApiCall, claim: RemoteClaim, clone: string, t: LaunchTools): Promise<{ code: number; answered: boolean }> {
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

/** Release a launch whose agent has not started, without keep, with reason `podTerminating`; 0 when answered 200. */
async function releaseUnstarted(call: ApiCall, s: WorkerSettings, claim: RemoteClaim, t: LaunchTools): Promise<number> {
  try {
    const r = await call('POST', `/v1/launches/${claim.launchId}/release`, { workerId: s.workerId, reason: POD_TERMINATING });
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

/**
 * The agent's environment: the `runner` allowlist of the loop's own (never the whole of it), `GIT_SSH_COMMAND` for the
 * worker's mounted key (`ORCH_GIT_SSH_KEY_FILE`; the shim's report pushes the launch branch with it), the launch's
 * identity for the API, and the clone as the worktree; never the store's connection. See specs/worker-pool "Worker
 * environment allowlists".
 */
export function agentEnv(s: Pick<WorkerSettings, 'api' | 'retryWindowMs'>, claim: Pick<RemoteClaim, 'launchId' | 'token' | 'taskId'>, clone: string): Record<string, string | undefined> {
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

/** The command and the exact environment a command agent runs with. */
interface AgentRun {
  command: string;
  env: Record<string, string | undefined>;
}

/**
 * What a command agent runs for a claim. A claim with no OpenCode binding and no `opencode.profile` runs the template as
 * every runner composes it, with `agentEnv` (the legacy contract). A claim bound to an OpenCode route runs only through
 * `enforceClaimedOpenCodeRoute`: the route built from this worker's own route material (`ORCH_WORKER_OPENCODE_ROUTES`)
 * and execution-profile inventory, a template that is one plain opencode invocation carrying the bound model and variant
 * under `--pure`, a launch config (OPENCODE_CONFIG_CONTENT) with the route, and OpenCode's resolved configuration, read
 * by the template's own program in the clone with the exact child environment, equal to the route. The OpenCode MCP
 * child inherits that environment, so it also carries the shim's remote settings. Throws `OpenCodeRouteRefused`.
 */
export async function agentRunOf(s: Pick<WorkerSettings, 'api' | 'retryWindowMs' | 'command' | 'executionProfile' | 'openCodeRoutes'>, claim: RemoteClaim, clone: string, resolveConfig?: (cwd: string, env: Record<string, string | undefined>) => Promise<Record<string, unknown>>): Promise<AgentRun> {
  const facts = { bound: claim.binding !== undefined, runner: claim.binding?.target?.runner ?? claim.runner, ...(claim.opencode?.profile ? { profile: claim.opencode.profile } : {}) };
  if (!claimNeedsOpenCodeRoute(facts)) return { command: composeAgentCommand(s.command!, claim, clone), env: agentEnv(s, claim, clone) };
  const oc = claim.opencode;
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
    childEnv: (extra) => {
      const env: Record<string, string | undefined> = { ...base, ...extra };
      for (const k of Object.keys(env)) if (env[k] === undefined || env[k] === '') delete env[k];
      return env;
    },
    ...(resolveConfig ? { resolveConfig } : {}),
  });
  return { command: done.command, env: done.env };
}

/**
 * `.orchestrator/brief.md` (the claim's `briefMarkdown`), `brief.json` (the claim's `brief`, its `worktree` the clone)
 * and `mcp.json` (the MCP shim with the launch token, mode 0600), as the Claude Code runner writes them for a local launch.
 */
async function writeLaunchFiles(s: WorkerSettings, claim: RemoteClaim, clone: string): Promise<void> {
  const dir = path.join(clone, ORCH_DIR);
  await writeFile(path.join(dir, 'brief.md'), claim.briefMarkdown ?? '', 'utf8');
  await writeFile(path.join(dir, 'brief.json'), `${JSON.stringify({ ...(claim.brief ?? {}), worktree: clone }, null, 2)}\n`, 'utf8');
  const shim = shimCommand();
  // Remote mode: the shim's report tool checks the clone, pushes the launch branch and names its tip as sealedSha.
  const remote = { ORCH_ACCESS: 'remote', ORCH_WORKTREE: clone, ORCH_BRANCH: claim.branch, ...sshEnv() };
  const mcp = { mcpServers: { orchestrator: { command: shim.command, args: shim.args, env: shimEnv(claim, { ORCH_API: s.api }, s.retryWindowMs, remote) } } };
  const mcpPath = path.join(dir, 'mcp.json');
  await writeFile(mcpPath, JSON.stringify(mcp, null, 2), { encoding: 'utf8', mode: 0o600 });
  await chmod(mcpPath, 0o600);
}

/**
 * Run the agent command in the clone through `/bin/sh -c`, in a process group of its own (so the loop can signal the
 * whole group), its output to `err`, and its standard output also to `onStdout`. The handle answers the exit code (signal: 128+) at the exit and once the pipes close.
 */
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

/**
 * Post the fallback report an agent left in `.orchestrator/report.json` to the launch's report route (a `block` to the
 * block route) with the launch token, then delete the file. A submit without `sealedSha` gets the clone's HEAD, pushed
 * to the launch branch first. Answers whether the daemon accepted a submission. See specs/worker-pool "Fallback relay".
 */
async function relayFallback(s: WorkerSettings, call: ApiCall, claim: RemoteClaim, clone: string | undefined, t: LaunchTools): Promise<boolean> {
  if (!clone) return false;
  const file = path.join(clone, ORCH_DIR, FALLBACK_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return false;
  }
  try {
    return await postFallback(s, call, claim, clone, text, t);
  } finally {
    // Deleted after the post, whatever the answer: a report the daemon refused is not relayed again by the next launch.
    await rm(file, { force: true });
  }
}

async function postFallback(s: WorkerSettings, call: ApiCall, claim: RemoteClaim, clone: string, text: string, t: LaunchTools): Promise<boolean> {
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
  if (kind === 'submit' && typeof body['sealedSha'] !== 'string') {
    if (t.term.requested()) {
      // After the termination request the push is bounded as the hand-back's is; it stays unforced.
      const pushed = await pushHead(clone, claim.branch, { timeoutMs: TERMINATION_PUSH_MS });
      if (!pushed.ok) t.err(`worker ${s.workerId} relay push ${claim.taskId}: ${pushed.error}\n`);
    } else {
      try {
        await gitOut(clone, ['push', '-q', 'origin', `HEAD:refs/heads/${claim.branch}`]);
      } catch (e) {
        t.err(`worker ${s.workerId} relay push ${claim.taskId}: ${e instanceof Error ? e.message : String(e)}\n`);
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

async function release(call: ApiCall, s: WorkerSettings, claim: RemoteClaim, reason: string, t: LaunchTools): Promise<void> {
  try {
    const r = await call('POST', `/v1/launches/${claim.launchId}/release`, { workerId: s.workerId, reason });
    t.log('released', claim, `${reason} -> ${r.status} ${String(r.body['outcome'] ?? r.body['reason'] ?? '')}`);
  } catch (e) {
    t.log('release-failed', claim, e instanceof Error ? e.message : String(e));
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
                             of kinds (claude-code, codex, opencode); default: every runner kind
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
    // Exit once stdout has drained: the last lines (`finished`, `report accepted`) are what a reader counts.
    const exit = (code: number) => process.stdout.write('', () => process.exit(code));
    // SIGTERM (the kubelet's, on eviction, rollout or scale-down) and SIGINT start the termination; a second signal changes nothing.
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

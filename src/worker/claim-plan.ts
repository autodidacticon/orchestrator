/**
 * Claim formatting, preview planning, backoff, and loop heartbeats for `orchestrator-worker`.
 * See specs/worker-pool and specs/pull-runner "Claim".
 */
import type { Launch } from '../state/store.js';
import { fixedSlots, quoteRules, substitute } from '../runner/command.js';
import type { ClaimedOpenCodeProfile, OpenCodeSettings } from '../runner/opencode.js';
import type { RunnerKind } from '../runner/selection.js';
import type { ApiCall } from './http.js';

export const MAX_PENDING_REPEATS = 120;

export interface ExecutionProfileLike {
  runner: RunnerKind;
  inventory: ReadonlyArray<{ model: string }>;
}

/** The claim body: the worker, access remote, the task filter, and the runner filter. */
export function claimBody(s: { workerId: string; task?: string; runnerKinds?: RunnerKind[] }): Record<string, unknown> {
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
  lease?: { ttlMs?: number; renewEveryMs?: number };
  runner?: string;
  binding?: NegotiatedBinding;
  harness?: RemoteHarnessBlock;
  opencode?: RemoteOpenCodeBlock;
}

/** The neutral `harness` claim block the daemon sends for every runner kind. */
export interface RemoteHarnessBlock extends RemoteOpenCodeBlock {
  kind?: string;
  retryWindowMs?: number;
  env?: Record<string, string>;
}

/** The parts of a claim's `opencode` block the loop reads. */
export interface RemoteOpenCodeBlock {
  settings?: OpenCodeSettings & { command?: string };
  allowedTools?: string[];
  maxWaitMs?: number;
  profile?: ClaimedOpenCodeProfile;
}

/** The parts of a negotiated claim's public `binding` the loop reads. */
export interface NegotiatedBinding {
  bindingId?: string;
  outcome?: string;
  target?: { runner?: string; model?: string; effort?: string | null; effortControl?: string; effortAction?: string };
  source?: { runner?: string; model?: string; effort?: string };
  warning?: { id?: string; message?: string; ruleId?: string };
}

export function claimOf(body: Record<string, unknown>): RemoteClaim {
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
    ...(body['harness'] && typeof body['harness'] === 'object' ? { harness: body['harness'] as RemoteHarnessBlock } : {}),
    ...(body['opencode'] && typeof body['opencode'] === 'object' ? { opencode: body['opencode'] as RemoteOpenCodeBlock } : {}),
  };
}

/** What the loop decides from one claims preview. */
export type PreviewPlan =
  | { kind: 'negotiated'; then?: 'exact' }
  | { kind: 'exact'; runner: string[]; taskId?: string }
  | { kind: 'none' };

/** The claim a preview body advises. */
export function planFromPreview(body: Record<string, unknown>, task?: string): PreviewPlan {
  const negotiation = (body['negotiation'] ?? {}) as Record<string, unknown>;
  const available = negotiation['available'] === true;
  const exactRunner = Array.isArray(body['exactRunner']) ? (body['exactRunner'] as unknown[]).map(String) : [];
  if ((body['recovery'] as Record<string, unknown> | undefined)?.['claim'] === 'negotiated' || body['pendingBinding']) return { kind: 'negotiated' };
  if (body['held']) return { kind: 'negotiated', then: 'exact' };
  const eligible = (Array.isArray(body['eligible']) ? (body['eligible'] as Array<Record<string, unknown>>) : []).filter((e) => task === undefined || e['taskId'] === task);
  const first = eligible[0];
  if (!first) return { kind: 'none' };
  if (first['claim'] === 'negotiated' && available) return { kind: 'negotiated' };
  return { kind: 'exact', runner: exactRunner, ...(task === undefined && (available || body.destination === 'remote-pool') && typeof first['taskId'] === 'string' ? { taskId: first['taskId'] } : {}) };
}

/** Why a negotiated 200 must not run on this worker, or undefined when compatible. */
export function boundProfileMismatch(claim: Pick<RemoteClaim, 'runner' | 'model' | 'binding'>, profile: ExecutionProfileLike): string | undefined {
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

/** How often the loop heartbeats a launch: `lease.renewEveryMs`, else a third of `lease.ttlMs`. */
export function heartbeatEveryMs(claim: Pick<RemoteClaim, 'lease'>): number | undefined {
  const every = claim.lease?.renewEveryMs;
  if (typeof every === 'number' && Number.isFinite(every) && every > 0) return every;
  const ttl = claim.lease?.ttlMs;
  if (typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0) return Math.max(1, Math.floor(ttl / 3));
  return undefined;
}

/** Run `fn` once after `ms`; answers a cancel. */
export type Schedule = (fn: () => void, ms: number) => () => void;

const realSchedule: Schedule = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

export interface LoopHeartbeat {
  stop(): Promise<void>;
  sent(): number;
  revoked(): boolean;
}

/**
 * Periodic clone-fingerprint heartbeat for one claimed launch.
 * See specs/worker-pool "Loop heartbeat" and "Worker loop: revoked launch".
 */
export function startLoopHeartbeat(o: {
  call: ApiCall;
  claim: Pick<RemoteClaim, 'launchId' | 'token'>;
  everyMs: number;
  clone: () => string | undefined;
  defaultFingerprint: (dir: string) => Promise<string>;
  schedule?: Schedule;
  err?: (text: string) => void;
  fingerprint?: (dir: string) => Promise<string>;
  onRevoked?: () => void;
}): LoopHeartbeat {
  const schedule = o.schedule ?? realSchedule;
  const fingerprintOf = o.fingerprint ?? o.defaultFingerprint;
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
      } else if (r.status !== 200) o.err?.(`heartbeat ${o.claim.launchId}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}\n`);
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

/** The agent command for a launch. See specs/worker-pool "Agent command". */
export function composeAgentCommand(template: string, claim: Pick<RemoteClaim, 'launchId' | 'taskId' | 'model' | 'effort' | 'brief'>, clone: string): string {
  const rules = Array.isArray(claim.brief?.['allowedTools']) ? (claim.brief!['allowedTools'] as unknown[]).map(String) : [];
  return substitute(template, {
    ...fixedSlots({ worktree: clone, launchId: claim.launchId, taskId: claim.taskId, model: claim.model, effort: claim.effort as Launch['effort'] }),
    allowedTools: quoteRules(rules),
  });
}

/** Whether a status body can show who owns this launch: well-formed fields, with the task listed under some status. An empty or partial body cannot. */
export function launchStatusUsable(status: Record<string, unknown>, claim: Pick<RemoteClaim, 'launchId' | 'taskId'>, workerId: string): boolean {
  const by = status['byStatus'];
  if (!Array.isArray(status['workers']) || typeof by !== 'object' || by === null) return false;
  const lists = Object.values(by as Record<string, unknown>);
  if (!lists.every(Array.isArray) || !lists.some((l) => (l as unknown[]).includes(claim.taskId))) return false;
  const live = ['running', 'waiting', 'submitted', 'done'].some((k) => ((by as Record<string, unknown[] | undefined>)[k] ?? []).includes(claim.taskId));
  const workers = status['workers'] as Array<Record<string, unknown>>;
  // INVARIANT: contradictory ownership fields read as unknown, never as an ended launch: a worker entry of ours with no launch, or our launch held while its task is in no live status.
  return workers.every((w) => (w['id'] !== workerId || typeof w['launchId'] === 'string') && (w['launchId'] !== claim.launchId || live));
}

/** Where the daemon has a launch after its agent exited: reported, still held by this worker, or ended. */
export function launchState(status: Record<string, unknown>, workerId: string, claim: Pick<RemoteClaim, 'launchId' | 'taskId'>): 'reported' | 'held' | 'ended' {
  const by = (status['byStatus'] ?? {}) as Record<string, unknown>;
  const has = (k: string) => Array.isArray(by[k]) && (by[k] as unknown[]).includes(claim.taskId);
  if (has('submitted') || has('done')) return 'reported';
  const workers = Array.isArray(status['workers']) ? (status['workers'] as Array<Record<string, unknown>>) : [];
  const holds = workers.some((w) => w['id'] === workerId && w['launchId'] === claim.launchId);
  return holds && (has('running') || has('waiting')) ? 'held' : 'ended';
}

/**
 * INVARIANT: a task still running or waiting is a confirmed successor's only when the status names a live launch ID for
 * it that is not ours and none that is; otherwise (nothing listed, a partial entry without a launch ID, or ours listed
 * without a worker) ownership is unresolved, and a verified limit is settled through the scoped release, which the
 * daemon refuses for a launch that is not this worker's.
 */
export function launchOwnershipOpen(status: Record<string, unknown>, claim: Pick<RemoteClaim, 'launchId' | 'taskId'>): boolean {
  const by = (status['byStatus'] ?? {}) as Record<string, unknown>;
  const active = ['running', 'waiting'].some((k) => Array.isArray(by[k]) && (by[k] as unknown[]).includes(claim.taskId));
  if (!active) return false;
  const listed = [status['liveLaunches'], status['workers']].flatMap((l) => (Array.isArray(l) ? (l as Array<Record<string, unknown>>) : []));
  const ids = listed.filter((e) => e['taskId'] === claim.taskId && typeof e['launchId'] === 'string').map((e) => e['launchId']);
  return ids.length === 0 || ids.includes(claim.launchId);
}

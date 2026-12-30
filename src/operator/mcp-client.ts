/**
 * Operator MCP client session, daemon discovery/revival, attachment registration,
 * native lease renewal, and bounded event-feed waits. Re-exported by `src/operator/mcp-server.ts`.
 * See specs/operator-mcp.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { clientAuthHeaders } from '../agent/auth.js';
import { isRunnerKind, type RunnerKind } from '../runner/selection.js';
import { ancestorPids, daemonState, remoteDaemonUrl, reviveDaemon } from '../runs/lifecycle.js';
import { readConfigJson, readRepoConfigRaw, repoOfWorktree, resolveRepoPath, runPaths } from '../runs/runDir.js';
import type { NativeSession } from '../state/store.js';
import { threadIdSchema } from './codex-usage.js';
import type { Reply, RunClient } from './run.js';

/**
 * The cap keeps every tool call under the host's tool-call timeout.
 * `ORCH_WAIT_CAP_MS` shortens it for tests or lower host timeouts.
 */
export const WAIT_CAP_MS = Number(process.env['ORCH_WAIT_CAP_MS'] ?? 90_000);
export const WAIT_DEFAULT_MS = Math.min(60_000, WAIT_CAP_MS);
const POLL_SLICE_MS = 20_000;

export function clampWait(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return WAIT_DEFAULT_MS;
  return Math.max(0, Math.min(WAIT_CAP_MS, Math.floor(ms)));
}

export type Until = 'question' | 'review' | 'finished' | 'stalled' | 'actionable' | 'any';

const DECISION_LISTS = ['openQuestions', 'awaitingReview', 'blocked', 'stuck', 'needsConfig', 'profileHeld', 'runnerUnavailable', 'proposals', 'trackerErrors', 'heldForAccept'];
const ACTIONABLE_EVENT_KINDS = new Set(['agent.block', 'budget.exceeded', 'graph.rejected', 'config.warning', 'operator.shutdown', 'operator.mode', 'operator.config', 'launch.failed', 'verify.held']);

export function digestSatisfies(digest: Record<string, unknown>, until: Until | undefined, newEvents: number): boolean {
  switch (until) {
    case undefined:
    case 'any':
      return newEvents > 0;
    case 'actionable':
      return (
        newEvents > 0 ||
        digest['finished'] === true ||
        digest['stalled'] === true ||
        Boolean(digest['pausedReason']) ||
        digest['outboxReady'] === true ||
        digest['trackerRefreshDue'] === true ||
        DECISION_LISTS.some((key) => Array.isArray(digest[key]) && digest[key].length > 0)
      );
    case 'question':
      return Array.isArray(digest['openQuestions']) && (digest['openQuestions'] as unknown[]).length > 0;
    case 'review':
      return Array.isArray(digest['awaitingReview']) && (digest['awaitingReview'] as unknown[]).length > 0;
    case 'finished':
      return digest['finished'] === true;
    case 'stalled':
      return digest['stalled'] === true;
  }
}

/** The plugin's start-mode default: pull-mode workers are Claude subagents, so non-Claude kinds start in spawn. */
export function defaultModeFor(kind: RunnerKind): 'spawn' | 'pull' {
  return kind === 'claude-code' ? 'pull' : 'spawn';
}

/** What `start` says about the mode: that the spawn default applied for a non-Claude kind, or that such a run is in pull mode. */
export function modeNoteFor(kind: RunnerKind, r: { mode?: string; started?: boolean }, modeGiven: boolean): string | undefined {
  if (kind === 'claude-code') return undefined;
  const workLoop = `orchestrator-work --runner ${kind}`;
  const nativeNote = kind === 'codex' ? ' Interactive Codex chats can instead use the native orchestrator-work skill after attach_session.' : '';
  if (r.mode === 'pull') {
    return `runner kind ${kind} in pull mode: ${kind} launches park until a ${kind} worker claims them (pull-mode workers for ${kind} come from \`${workLoop}\`), use the matching host workflow or shell worker; call start with mode spawn or mixed to have the daemon run them${nativeNote}`;
  }
  if (!modeGiven && r.started && r.mode === 'spawn') {
    return `runner kind ${kind}: the run is in spawn (the plugin's default for a ${kind} run, unless orchestrator.yaml or the run chose a mode), the daemon runs the ${kind} agents, and pull-mode workers for ${kind} come from \`${workLoop}\`${nativeNote}`;
  }
  return undefined;
}

/** The runner kind a run would start with when the start call names none: stored override, else orchestrator.yaml, else claude-code. */
export function kindOfRun(repo: string, env: NodeJS.ProcessEnv): RunnerKind {
  const stored = readConfigJson(runPaths(repo, env).runDir)?.overrides?.runnerKind;
  if (isRunnerKind(stored)) return stored;
  const file = (readRepoConfigRaw(repo)?.['runner'] as { kind?: unknown } | undefined)?.kind;
  return isRunnerKind(file) ? file : 'claude-code';
}

export interface OperatorContext {
  repo?: string;
  env: NodeJS.ProcessEnv;
}

/** One call's view of the client: every request goes to the daemon of the repository the call was bound to. */
export interface RepoClient extends RunClient {
  wait(opts: { compact?: boolean; afterSeq?: number; timeoutMs?: number; until?: Until }): Promise<Reply>;
  register(): Promise<void>;
  attachSession(threadId: string): Promise<Reply>;
  renewNative(claim: Record<string, unknown>): Promise<void>;
}

export class OperatorClient {
  /** This session's attachment: registered with the daemon on first contact, carried on claims, ended on close. See specs/operator-mcp "Operator MCP server". */
  readonly attachmentId = randomUUID();
  private pids: number[] | undefined;
  private session: NativeSession | undefined;
  get nativeSession(): boolean {
    return this.session !== undefined;
  }
  get nativeHost(): NativeSession['host'] | undefined {
    return this.session?.host;
  }
  private readonly nativeDaemons = new Set<string>();
  private readonly renewals = new Map<string, { stopped: boolean; timer?: ReturnType<typeof setTimeout> }>();
  private detached = false;
  private readonly attachedToPid = new Map<string, number | undefined>();
  private sessionRepo: string | undefined;
  private lastActionable?: { repo: string | undefined; seq: number; decisions: string };

  constructor(private readonly ctx: OperatorContext) {}

  /**
   * Resolve a call's `repo`: an absolute path inside a git repository, kept as that repository's real top level, or
   * the main working tree of a linked worktree.
   */
  async useRepo(repo: string | undefined, opts: { remember?: boolean } = {}): Promise<string | undefined> {
    if (repo === undefined) return this.sessionRepo;
    if (!path.isAbsolute(repo)) throw new Error(`repo must be an absolute path, got ${repo}`);
    let top: string;
    try {
      top = await repoOfWorktree(repo);
    } catch {
      throw new Error(`repo ${repo} is not inside a git repository`);
    }
    if (opts.remember !== false) this.sessionRepo = top;
    return top;
  }

  /** This client bound to one call's repository; a later call naming another repo does not move it. */
  at(bound: string | undefined): RepoClient {
    return {
      repo: () => this.repo(bound),
      call: (...a) => this.call(bound, ...a),
      wait: (opts) => this.wait(bound, opts),
      register: async () => this.register(await this.url(bound)),
      attachSession: async (threadId) => {
        if (remoteDaemonUrl(this.ctx.env)) return { status: 409, body: { error: 'native workers require a local daemon' } };
        if (this.session && this.session.id !== threadId) {
          return { status: 409, body: { error: 'this operator server is already bound to another session; start a server for this session' } };
        }
        const host = this.ctx.env['ORCH_NATIVE_HOST'];
        const valid = host === 'opencode' ? /^ses_[A-Za-z0-9]{1,124}$/.test(threadId) : threadIdSchema.safeParse(threadId).success;
        if (!valid) return { status: 400, body: { error: 'Invalid session identity for the native host' } };
        this.session = { host: host === 'claude-code' || host === 'opencode' ? host : 'codex', id: threadId };
        const base = await this.url(bound);
        await this.register(base);
        return { status: 200, body: { attachment: this.attachmentId, session: this.session, nativeWorkers: 1 } };
      },
      renewNative: async (claim) => this.renewNative(await this.url(bound), claim),
    };
  }

  async repo(bound: string | undefined): Promise<string> {
    if (bound) return bound;
    try {
      return await resolveRepoPath({ repo: this.ctx.repo, env: this.ctx.env });
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}; pass repo, the absolute path of the session's project, as a tool argument`);
    }
  }

  /** The daemon's URL, reviving it after an idle exit or a crash; refused after an explicit stop or for a repository with no run directory. */
  async url(bound: string | undefined): Promise<string> {
    const remote = remoteDaemonUrl(this.ctx.env);
    if (remote) {
      await reviveDaemon({ env: this.ctx.env });
      return remote;
    }
    const repo = await this.repo(bound);
    const paths = runPaths(repo, this.ctx.env);
    const state = await daemonState(paths.runDir, this.ctx.env);
    if (state.healthy && state.url) {
      await this.ensureAttached(state.url, state.pid);
      return state.url;
    }
    // See specs/operator-mcp "Start tool turns the profile hold on".
    const revived = await reviveDaemon({ repo, env: this.ctx.env, defaultConfirmProfile: true });
    if (revived) {
      await this.ensureAttached(revived.url, revived.pid);
      return revived.url;
    }
    throw new Error(`no running daemon for ${repo} (run dir ${paths.runDir}); call the start tool first`);
  }

  private async ensureAttached(base: string, daemonPid: number | undefined): Promise<void> {
    if (daemonPid !== undefined && this.attachedToPid.get(base) === daemonPid) return;
    await this.register(base);
    this.attachedToPid.set(base, daemonPid);
  }

  async register(url: string): Promise<void> {
    this.pids ??= await ancestorPids(process.pid);
    const res = await fetch(`${url}/v1/attachments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...clientAuthHeaders('/v1/attachments', this.ctx.env) },
      body: JSON.stringify({ id: this.attachmentId, pids: this.pids, ...(this.session ? { session: this.session } : {}) }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`attachment registration refused (${res.status}); ${await res.text()}`);
    if (this.session) {
      const body = (await res.json()) as { session?: NativeSession; nativeWorkers?: number };
      if (body.nativeWorkers !== 1 || body.session?.host !== this.session.host || body.session.id !== this.session.id) {
        this.nativeDaemons.delete(url);
        throw new Error('daemon lacks thread-scoped native workers; upgrade the daemon, operator tools and Codex hook together before claiming');
      }
      this.nativeDaemons.add(url);
    } else await res.body?.cancel();
  }

  /** Renewal never registers or revives a daemon and never counts as progress. */
  private async renewNative(base: string, claim: Record<string, unknown>): Promise<void> {
    if (this.detached || !this.session || !this.nativeDaemons.has(base)) throw new Error('attach this host session before a native claim');
    const lease = claim['lease'] as { renewEveryMs?: number } | undefined;
    const interval = lease?.renewEveryMs;
    if (typeof claim['launchId'] !== 'string' || typeof claim['token'] !== 'string' || typeof interval !== 'number' || !Number.isSafeInteger(interval) || interval < 1) {
      throw new Error('native claim returned no lease or token');
    }
    const key = `${base}/${claim['launchId']}`;
    if (this.renewals.has(key)) return;
    const state: { stopped: boolean; timer?: ReturnType<typeof setTimeout> } = { stopped: false };
    this.renewals.set(key, state);
    const tick = async () => {
      if (state.stopped) return;
      try {
        const r = await fetch(`${base}/v1/launches/${encodeURIComponent(String(claim['launchId']))}/renew`, {
          method: 'POST',
          headers: { authorization: `Bearer ${claim['token']}`, 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(Math.min(3000, interval)),
        });
        if ([400, 401, 403, 404, 409, 410].includes(r.status)) {
          state.stopped = true;
          this.renewals.delete(key);
        }
        await r.body?.cancel();
      } catch (err) {
        void err;
      }
      if (!state.stopped) {
        state.timer = setTimeout(() => void tick(), interval);
        state.timer.unref();
      }
    };
    state.timer = setTimeout(() => void tick(), interval);
    state.timer.unref();
  }

  /** Tell the daemon this session is gone; best effort, half a second at most. */
  async detach(reason = 'sessionEnded'): Promise<void> {
    this.detached = true;
    for (const state of this.renewals.values()) {
      state.stopped = true;
      clearTimeout(state.timer);
    }
    this.renewals.clear();
    await Promise.all(
      [...this.attachedToPid.keys()].map((base) =>
        fetch(`${base}/v1/attachments/${encodeURIComponent(this.attachmentId)}/end`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...clientAuthHeaders('/v1/attachments', this.ctx.env) },
          body: JSON.stringify({ reason }),
          signal: AbortSignal.timeout(500),
        }).catch(() => undefined),
      ),
    );
  }

  async call(
    bound: string | undefined,
    method: 'GET' | 'POST' | 'PUT',
    route: string,
    body?: Record<string, unknown>,
    timeoutMs = 30_000,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const base = await this.url(bound);
    const res = await fetch(`${base}${route}`, {
      method,
      // See specs/operator-mcp "Credentials".
      headers: { 'content-type': 'application/json', 'x-orch-attachment': this.attachmentId, ...clientAuthHeaders(route, this.ctx.env), ...headers },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const out = { status: res.status, body: (await res.json()) as Record<string, unknown> };
    if (res.headers.get('x-orch-attachment') === 'unknown') await this.register(base).catch(() => undefined);
    return out;
  }

  /** Every slice polls the daemon of the repository the wait was bound to, whatever later calls pass. */
  async wait(bound: string | undefined, opts: { compact?: boolean; afterSeq?: number; timeoutMs?: number; until?: Until }): Promise<{ status: number; body: Record<string, unknown> }> {
    const budget = clampWait(opts.timeoutMs);
    const deadline = Date.now() + budget;
    let after = opts.afterSeq;
    const actionable = opts.until === 'actionable';
    if (after === undefined) {
      const s = await this.call(bound, 'GET', '/v1/status');
      if (s.status !== 200) return s;
      after = Number(s.body['latestSeq'] ?? 0);
    }
    const collected: unknown[] = [];
    let seq = after;
    let digest: Record<string, unknown> = {};
    let inspectCurrent = actionable;
    const previous = this.lastActionable;
    let shown = actionable && previous && previous.repo === bound && previous.seq === opts.afterSeq ? previous.decisions : undefined;
    for (;;) {
      const remaining = deadline - Date.now();
      const slice = inspectCurrent ? 0 : Math.max(0, Math.min(POLL_SLICE_MS, remaining));
      inspectCurrent = false;
      const r = await this.call(
        bound,
        'GET',
        `/v1/events?after=${seq}&wait=${slice}&cutSubmitted=true${actionable ? '&wakeOnOutbox=true' : ''}${opts.compact ? '&completed=true' : ''}`,
        undefined,
        slice + 15_000,
      );
      if (r.status !== 200) return r;
      const events = (r.body['events'] as Array<{ kind: string; payload?: Record<string, unknown> }>) ?? [];
      const selected = actionable ? events.filter((e) => ACTIONABLE_EVENT_KINDS.has(e.kind) || (e.kind === 'transition' && e.payload?.['to'] === 'failed')) : events;
      for (const event of selected) {
        collected.push(actionable && event.kind === 'operator.config' ? { ...event, payload: { patch: event.payload?.['patch'] } } : event);
      }
      // See specs/state-backend "Durable cursor in the status".
      const next = Number(r.body['seq']);
      if (Number.isFinite(next) && next > seq) seq = next;
      digest = (r.body['digest'] as Record<string, unknown>) ?? {};
      let matched = digestSatisfies(digest, opts.until, collected.length);
      const decisions = actionable ? JSON.stringify([digest['stalled'], digest['pausedReason'], ...DECISION_LISTS.map((key) => digest[key])]) : undefined;
      if (actionable && shown === decisions && !collected.length && !digest['finished'] && !digest['outboxReady'] && !digest['trackerRefreshDue']) matched = false;
      if (matched || Date.now() >= deadline) {
        if (decisions !== undefined) this.lastActionable = { repo: bound, seq, decisions };
        if (opts.compact && actionable) {
          const keys = [
            ...DECISION_LISTS,
            'finished',
            'stalled',
            'pausedReason',
            'outboxReady',
            'trackerRefreshDue',
            'trackerReadAt',
            'trackerRefreshMs',
            'trackerImport',
            'trackerAcceptedBlockers',
            'trackerAnswersFromComments',
            'stallRoots',
            'completed',
            'deferred',
            'limitPools',
            'unmeteredLaunches',
            'ownershipPending',
            'outboxPending',
          ];
          const facts = Object.fromEntries(
            keys
              .filter((key) => {
                const value = digest[key];
                return Array.isArray(value) ? value.length > 0 : Boolean(value);
              })
              .map((key) => [key, digest[key]]),
          );
          // INVARIANT: an open question needs the author list even when it is empty, since empty means nobody may answer by comment.
          if (Array.isArray(digest['openQuestions']) && digest['openQuestions'].length > 0 && Array.isArray(digest['trackerAnswerAuthors'])) facts['trackerAnswerAuthors'] = digest['trackerAnswerAuthors'];
          return { status: 200, body: { matched, seq, digest: facts, ...(collected.length ? { events: collected } : {}) } };
        }
        return { status: 200, body: { matched, until: opts.until ?? 'any', events: collected, seq, digest } };
      }
      shown = decisions;
    }
  }
}

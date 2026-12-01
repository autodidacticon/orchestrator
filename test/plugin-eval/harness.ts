/**
 * The installed-plugin eval harness: runs cases against the packaged orchestrator plugin in disposable projects and
 * writes one observable record per attempt. See test/plugin-eval/README.md.
 *
 * Every attempt gets its own scratch root holding a fresh Git repository (the workspace), its own ORCH_HOME (daemon
 * state), its own fake tracker file and its own tools dir. Grader files stay in the case directory; the harness loads
 * a case's grader only after the attempt's operator has stopped, and checks that none of its labels occur in the
 * prompt or in the workspace as set up. A deadline bounds the operator; teardown stops the daemon with reap, kills
 * the operator's process tree, checks that every daemon, operator and scripted-worker pid is gone and that the
 * scratch root is removed, and records each check.
 */
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { clientAuthHeaders } from '../../src/agent/auth.js';
import { listRuns, stopDaemon } from '../../src/runs/lifecycle.js';
import { pidAlive } from '../../src/runner/subprocess.js';
import { SqliteStore } from '../../src/state/sqlite.js';
import { FakeTracker } from '../slice/fake-tracker.js';
import { makeRepo, scriptedAgent, tsxLoader } from '../slice/harness.js';
import type { PluginIdentity, Revision } from './install.js';
import type { EvalCase, FixtureServer, Grader, HookContext, Observation, Outcome, ResultEvent, TraceEntry, TraceSource, TrackerFixture, TrackerIssueView, TrackerMutation, Usage, Workspace } from './types.js';
import { runPrelude } from './prelude.js';

export const RECORD_SCHEMA = 'orchestrator.plugin-eval.attempt/v1';
const here = path.dirname(fileURLToPath(import.meta.url));
export const CASES_DIR = path.join(here, 'cases');
/** Cases that exist to exercise the harness itself (a hung operator for the deadline); used by the self-test. */
export const SELFTEST_CASES_DIR = path.join(here, 'selftest-cases');
export const CHECKOUT_ROOT = path.resolve(here, '..', '..');

// ---------------------------------------------------------------------------------------------------------------
// Case discovery

export interface LoadedCase {
  id: string;
  dir: string;
  def: EvalCase;
  graderFile: string;
}

/** Every subdirectory of each root holding a case.ts is a case; its id is the directory name. */
export async function loadCases(roots: string[], only?: string[]): Promise<LoadedCase[]> {
  const out: LoadedCase[] = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root).sort()) {
      const dir = path.join(root, name);
      const file = path.join(dir, 'case.ts');
      if (!statSync(dir).isDirectory() || !existsSync(file)) continue;
      if (only && !only.includes(name)) continue;
      const mod = (await import(pathToFileURL(file).href)) as { default?: EvalCase };
      const def = mod.default;
      if (!def || typeof def.setup !== 'function' || typeof def.prompt !== 'function') throw new Error(`${file} does not default-export an EvalCase`);
      if (def.id !== name) throw new Error(`${file}: case id ${def.id} must equal its directory name ${name}`);
      const graderFile = path.join(dir, 'grader.ts');
      if (!existsSync(graderFile)) throw new Error(`${dir} has no grader.ts`);
      out.push({ id: name, dir, def, graderFile });
    }
  }
  if (only) for (const id of only) if (!out.some((c) => c.id === id)) throw new Error(`no case ${id} under ${roots.join(', ')}`);
  return out;
}

async function loadGrader(file: string): Promise<Grader> {
  const mod = (await import(pathToFileURL(file).href)) as { default?: Grader };
  if (!mod.default || typeof mod.default.grade !== 'function') throw new Error(`${file} does not default-export a Grader`);
  return mod.default;
}

// ---------------------------------------------------------------------------------------------------------------
// Seeds, trace, workspace, tracker

/** mulberry32 over a hash of the seed and case id: the same seed gives the same fixture for a case. */
export function seededRng(seed: number, caseId: string): () => number {
  let a = createHash('sha256').update(`${seed}:${caseId}`).digest().readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Entries are stamped on arrival (wall clock) and ordered by that time when the attempt ends. */
export class Trace {
  private readonly raw: Array<{ ts: number; n: number; source: TraceSource; kind: string; fields: Record<string, unknown> }> = [];
  private n = 0;
  constructor(readonly t0: number) {}

  add(source: TraceSource, kind: string, fields: Record<string, unknown> = {}, ts = Date.now()): void {
    this.raw.push({ ts, n: this.n++, source, kind, fields });
  }

  entries(): TraceEntry[] {
    return [...this.raw]
      .sort((a, b) => a.ts - b.ts || a.n - b.n)
      .map((e, i) => ({ ...e.fields, seq: i + 1, atMs: e.ts - this.t0, source: e.source, kind: e.kind }));
  }
}

const GIT_ID = { GIT_AUTHOR_NAME: 'eval', GIT_AUTHOR_EMAIL: 'eval@example.invalid', GIT_COMMITTER_NAME: 'eval', GIT_COMMITTER_EMAIL: 'eval@example.invalid' };

export function makeWorkspace(dir: string, trace: Trace): Workspace {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, ...GIT_ID } });
  return {
    dir,
    write(rel, content) {
      const file = path.join(dir, rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
      trace.add('fixture', 'workspace.write', { path: rel, bytes: Buffer.byteLength(content) });
    },
    read: (rel) => readFileSync(path.join(dir, rel), 'utf8'),
    exists: (rel) => existsSync(path.join(dir, rel)),
    commit(message) {
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', message);
      const sha = git('rev-parse', 'HEAD').trim();
      trace.add('fixture', 'workspace.commit', { message, sha });
      return sha;
    },
    git,
  };
}

export function makeTracker(file: string, trace: Trace): TrackerFixture {
  const fake = new FakeTracker();
  const titles = new Map<string, string>();
  const log: TrackerMutation[] = [];
  const logFile = path.join(path.dirname(file), 'tracker-mutations.jsonl');
  writeFileSync(logFile, '');
  /** Recorded before the write is applied, so an attempted write is logged even if applying it throws. */
  const attempt = (m: Omit<TrackerMutation, 'n' | 'at' | 'ok'>): TrackerMutation => {
    const entry: TrackerMutation = { n: log.length + 1, at: Date.now(), ok: true, ...m };
    log.push(entry);
    return entry;
  };
  const flush = (m: TrackerMutation) => appendFileSync(logFile, `${JSON.stringify(m)}\n`);
  const view = (): TrackerIssueView[] => [...fake.issues.values()].map((i) => ({
    id: i.id, title: titles.get(i.id) ?? '', state: i.stateType, comments: i.comments.map((c) => ({ id: c.id, body: c.body, author: c.author })),
  }));
  const persist = () => writeFileSync(file, `${JSON.stringify({ issues: view() }, null, 2)}\n`);
  persist();
  return {
    file,
    seed(id, title) {
      const m = attempt({ op: 'seed', issue: id });
      fake.issue(id);
      titles.set(id, title);
      persist();
      flush(m);
      trace.add('fixture', 'tracker.seed', { issue: id, title });
    },
    setState(id, state) {
      const m = attempt({ op: 'setState', issue: id, state });
      fake.setState(id, state);
      persist();
      flush(m);
      trace.add('fixture', 'tracker.setState', { issue: id, state });
    },
    comment(id, body, author = 'bot') {
      const m = attempt({ op: 'createComment', issue: id, body, author });
      const { commentId } = fake.postComment(id, body, author);
      m.commentId = commentId;
      persist();
      flush(m);
      trace.add('fixture', 'tracker.comment', { issue: id, commentId, author, body });
      return commentId;
    },
    deleteComment(id, commentId) {
      const m = attempt({ op: 'deleteComment', issue: id, commentId });
      const comments = fake.issues.get(id)?.comments ?? [];
      const i = comments.findIndex((c) => c.id === commentId);
      if (i >= 0) comments.splice(i, 1);
      m.ok = i >= 0;
      persist();
      flush(m);
      trace.add('fixture', 'tracker.deleteComment', { issue: id, commentId, ok: m.ok });
      return m.ok;
    },
    issues: view,
    mutations: () => log.map((m) => ({ ...m })),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Operators

/** Everything an operator gets for one attempt. */
export interface AttemptContext {
  attemptId: string;
  scratch: string;
  orchHome: string;
  repo: string;
  workspace: Workspace;
  tracker: TrackerFixture;
  trace: Trace;
  prompt: string;
  def: EvalCase;
  fixtureServer?: FixtureServer;
  signal: AbortSignal;
  /** The environment the evaluated session runs with: minimal, plus this attempt's ORCH_HOME. */
  env: NodeJS.ProcessEnv;
  /** The case's operator hook bound to this attempt, when it has one (see OperatorHooks). */
  afterMessage?: (text: string) => void;
  afterResult?: (e: ResultEvent) => Promise<void>;
}

/**
 * The review pin of a tool answer, kept unclipped on the trace's result entry so a grader can tell which review version
 * each piece of evidence came from: view, integrationSha, reviewVersion, the task a one-task answer is about, and the
 * closure task ids of an index or whole answer. Undefined for an answer that carries no review version.
 */
export function reviewPin(json: Record<string, unknown> | undefined, args: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!json || (json['integrationSha'] === undefined && json['reviewVersion'] === undefined)) return undefined;
  const closure = Array.isArray(json['closure']) ? (json['closure'] as Array<{ taskId?: unknown }>).map((e) => String(e.taskId)) : undefined;
  const view = typeof json['view'] === 'string' ? json['view'] : 'full';
  return {
    view,
    integrationSha: json['integrationSha'],
    reviewVersion: json['reviewVersion'],
    ...(json['milestone'] !== undefined ? { milestone: json['milestone'] } : {}),
    ...(view === 'task' ? { task: closure?.[0] ?? args?.['task'] } : closure ? { closure } : {}),
  };
}

/** A call to the daemon of the attempt's run for `repo`, found under the attempt's ORCH_HOME. */
async function daemonCall(env: NodeJS.ProcessEnv, repo: string, method: 'GET' | 'POST', route: string, body?: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const run = (await listRuns(env)).find((r) => r.repo === repo && r.healthy && r.url);
  if (!run?.url) throw new Error(`no healthy daemon for ${repo} under ${env['ORCH_HOME']}`);
  const res = await fetch(`${run.url}${route}`, {
    method,
    headers: { 'content-type': 'application/json', ...clientAuthHeaders(route, env) },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

export interface OperatorRun {
  /** Settles when the operator ends on its own; rejects on its failure. */
  done: Promise<void>;
  /** Pids of the operator's process tree, each with the time it was first seen (for the cleanup check). */
  pids(): Map<number, number>;
  /** End the operator now and kill its process tree. Idempotent. */
  stop(): Promise<void>;
  usage(): Usage;
}

export interface Operator {
  kind: 'scripted' | 'codex';
  model: string;
  effort: string;
  /** Prepare the plugin for one attempt (install, identity) before setup's prompt is given. */
  prepare(ctx: Pick<AttemptContext, 'scratch' | 'env' | 'trace'> & { deadlineAt: number }): Promise<{ identity: PluginIdentity; revision: Revision; mismatch?: string; env?: NodeJS.ProcessEnv }>;
  start(ctx: AttemptContext): Promise<OperatorRun>;
}

/** The variables an ordinary session has, and nothing from the caller's ORCH_* or credentials. */
export function baseEnv(): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'TERM'];
  return Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
}

// ---------------------------------------------------------------------------------------------------------------
// Attempt

export interface CleanupCheck {
  what: 'daemon' | 'operator' | 'worker' | 'scratch';
  pid?: number;
  path?: string;
  ok: boolean;
  /** The harness had to kill it (or remove it) after the orderly teardown left it. */
  forced?: boolean;
}

export interface AttemptRecord {
  schema: typeof RECORD_SCHEMA;
  runId: string;
  attemptId: string;
  case: string;
  repeat: number;
  seed: number;
  operator: 'scripted' | 'codex';
  model: string;
  effort: string;
  revision: Revision | null;
  plugin: PluginIdentity | null;
  startedAt: string;
  elapsedMs: number;
  deadlineMs: number;
  outcome: Outcome;
  reason: string;
  usage: Usage;
  /** Fixture digest after setup: equal for the same case and seed. */
  fixtureDigest: string | null;
  isolation: { scratch: string; repo: string; orchHome: string; trackerFile: string; daemonPids: number[] };
  observation: Record<string, unknown> | null;
  trace: TraceEntry[];
  cleanup: { ok: boolean; checks: CleanupCheck[] };
  diagnostics?: Record<string, unknown>;
}

export interface AttemptOptions {
  runId: string;
  c: LoadedCase;
  repeat: number;
  seed: number;
  operator: Operator;
  deadlineMs: number;
}

class Deadline extends Error {}

async function settle(p: Promise<unknown>, ms: number): Promise<void> {
  await Promise.race([p.catch(() => undefined), new Promise((r) => setTimeout(r, ms).unref())]);
}

/** When the process holding `pid` started (ms), or undefined when there is none or ps cannot tell. */
export function processStart(pid: number): number | undefined {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const t = Date.parse(out);
    return Number.isFinite(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether `pid` is still the process first seen at `seenAt`. Pids are reused quickly on a busy machine, so a process
 * that started after it was seen (ps reports whole seconds) is another process, and ours counts as gone.
 */
export function stillOurs(pid: number, seenAt: number): boolean {
  if (!pidAlive(pid)) return false;
  const start = processStart(pid);
  return start === undefined || start <= seenAt + 1000;
}

async function waitGone(pid: number, seenAt: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!stillOurs(pid, seenAt)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !stillOurs(pid, seenAt);
}

/** Never signals a pid that now belongs to another process. */
async function reapPid(what: CleanupCheck['what'], pid: number, seenAt: number, graceMs: number): Promise<CleanupCheck> {
  if (await waitGone(pid, seenAt, graceMs)) return { what, pid, ok: true };
  try {
    if (stillOurs(pid, seenAt)) process.kill(pid, 'SIGKILL');
  } catch {
    /* gone */
  }
  await waitGone(pid, seenAt, 2000);
  return { what, pid, ok: false, forced: true };
}

/** sha256 of the tracked files at a commit (paths and contents), with the attempt's own scratch path written as <scratch>. */
function commitDigest(ws: Workspace, sha: string, scratch: string): string {
  const h = createHash('sha256');
  for (const f of setupFiles(ws, sha)) h.update(`${f.path}\0${f.content.split(scratch).join('<scratch>')}\0`);
  return `sha256:${h.digest('hex')}`;
}

function setupFiles(ws: Workspace, sha: string): Array<{ path: string; content: string }> {
  return ws.git('ls-tree', '-r', '--name-only', sha).split('\n').filter(Boolean).map((p) => ({ path: p, content: ws.git('show', `${sha}:${p}`) }));
}

function daemonEvents(orchHome: string): Array<{ seq: number; ts: number; kind: string; taskId?: string; launchId?: string; payload?: Record<string, unknown> }> {
  const out: ReturnType<typeof daemonEvents> = [];
  const runs = path.join(orchHome, 'runs');
  if (!existsSync(runs)) return out;
  for (const d of readdirSync(runs).sort()) {
    const file = path.join(runs, d, 'store.sqlite');
    if (!existsSync(file)) continue;
    const store = new SqliteStore(file);
    try {
      for (const e of store.listEvents()) out.push(e as (typeof out)[number]);
    } finally {
      store.close();
    }
  }
  return out;
}

function compact(v: unknown, max = 600): unknown {
  const s = JSON.stringify(v);
  if (s === undefined || s.length <= max) return v;
  return `${s.slice(0, max)}…(${s.length} chars)`;
}

export async function runAttempt(opts: AttemptOptions): Promise<AttemptRecord> {
  const { c, operator } = opts;
  const t0 = Date.now();
  const attemptId = randomUUID();
  const trace = new Trace(t0);
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-plugin-eval-')));
  const orchHome = path.join(scratch, 'orch-home');
  const stateDir = path.join(scratch, 'state');
  const toolsDir = path.join(scratch, 'tools');
  for (const d of [orchHome, stateDir, toolsDir, path.join(scratch, 'project')]) mkdirSync(d, { recursive: true });
  const pidlog = path.join(stateDir, 'worker-pids.log');
  writeFileSync(pidlog, '');
  const repo = realpathSync(makeRepo(path.join(scratch, 'project')));
  const workspace = makeWorkspace(repo, trace);
  const tracker = makeTracker(path.join(stateDir, 'tracker.json'), trace);
  const env: NodeJS.ProcessEnv = { ...baseEnv(), ORCH_HOME: orchHome };
  // The scripted-worker wrapper: logs its pid, then runs test/agents/scripted.ts in-process.
  const agent = path.join(toolsDir, 'agent.mjs');
  writeFileSync(agent, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(pidlog)}, process.pid + ' ' + Date.now() + '\\n');\nawait import(${JSON.stringify(pathToFileURL(scriptedAgent).href)});\n`);
  const scriptedRunnerCommand = `node --import ${tsxLoader} ${agent} {briefJson}`;

  const abort = new AbortController();
  let outcome: Outcome = 'error';
  let reason = '';
  let revision: Revision | null = null;
  let plugin: PluginIdentity | null = null;
  let fixtureDigest: string | null = null;
  let observation: Record<string, unknown> | null = null;
  let run: OperatorRun | undefined;
  let fixtureServer: FixtureServer | undefined;
  let operatorPids = new Map<number, number>();
  let usage: Usage = { available: false, reason: 'the operator never started' };
  let setupSha: string | undefined;
  let prompt = '';
  const diagnostics: Record<string, unknown> = {};
  const daemonPids = new Map<number, number>();
  const preludePids = new Map<number, number>();
  const noteDaemons = async () => {
    for (const r of await listRuns(env)) if (r.pid && r.alive && !daemonPids.has(r.pid)) daemonPids.set(r.pid, Date.now());
  };
  const deadlineAt = t0 + opts.deadlineMs;

  try {
    const prepared = await operator.prepare({ scratch, env, trace, deadlineAt });
    if (Date.now() >= deadlineAt) throw new Deadline();
    revision = prepared.revision;
    plugin = prepared.identity;
    if (prepared.env) Object.assign(env, prepared.env);
    trace.add('harness', 'plugin.identity', { name: plugin.name, version: plugin.version, root: plugin.root, launcherSource: plugin.launcherSource, digest: plugin.digest, skills: plugin.skills.map((s) => s.qualified) });
    if (prepared.mismatch) throw new Error(`installed plugin is not the selected revision: ${prepared.mismatch}`);

    await c.def.setup({ caseId: c.id, seed: opts.seed, repeat: opts.repeat, rng: seededRng(opts.seed, c.id), workspace, tracker, scriptedRunnerCommand, stateDir });
    if (workspace.git('status', '--porcelain').trim()) workspace.commit(`eval fixture ${c.id}`);
    setupSha = workspace.git('rev-parse', 'HEAD').trim();
    fixtureDigest = commitDigest(workspace, setupSha, scratch);
    prompt = c.def.prompt({ seed: opts.seed, workspace: { dir: repo } });
    trace.add('harness', 'prompt', { text: prompt });

    const hooks = c.def.hooks;
    const hookCtx: HookContext = {
      repo, stateDir, signal: abort.signal, workspace, tracker,
      daemon: (method, route, body) => daemonCall(env, repo, method, route, body),
      note: (kind, fields = {}) => trace.add('fixture', kind, fields),
    };
    const ctx: AttemptContext = {
      attemptId, scratch, orchHome, repo, workspace, tracker, trace, prompt, def: c.def, signal: abort.signal, env,
      ...(hooks ? { afterMessage: (text: string) => hooks.afterMessage?.(text, hookCtx), afterResult: (e: ResultEvent) => hooks.afterResult(e, hookCtx) } : {}),
    };
    if (c.def.prelude) {
      // The previous operator: its own session against the same installed server, closed before the evaluated one starts.
      const pre = runPrelude({ root: plugin.root, env, repo, workspace, tracker, trace, signal: abort.signal, script: c.def.prelude });
      let preTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([pre.done, new Promise<never>((_, reject) => {
          preTimer = setTimeout(() => reject(new Deadline()), Math.max(0, deadlineAt - Date.now()));
        })]);
      } finally {
        clearTimeout(preTimer);
        for (const [pid, at] of pre.pids()) preludePids.set(pid, at);
        await settle(pre.stop(), 10_000);
        await noteDaemons().catch(() => undefined);
      }
      trace.add('fixture', 'prelude.end', { trackerMutations: tracker.mutations().length });
    }
    fixtureServer = await c.def.fixtureServer?.(stateDir, tracker);
    if (fixtureServer) ctx.fixtureServer = fixtureServer;
    run = await operator.start(ctx);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Deadline()), Math.max(0, opts.deadlineMs - (Date.now() - t0)));
    });
    // Track daemon pids while the run is live; the run may stop its own daemon.
    const poll = setInterval(() => void noteDaemons().catch(() => undefined), 500);
    try {
      await Promise.race([run.done, deadline]);
      outcome = 'passed'; // provisional: graded below
    } catch (err) {
      if (err instanceof Deadline) {
        outcome = 'timeout';
        reason = `deadline of ${opts.deadlineMs} ms reached before the operator finished`;
        trace.add('harness', 'deadline', { deadlineMs: opts.deadlineMs });
      } else {
        outcome = 'error';
        reason = `operator failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
    }
  } catch (err) {
    // A preparation step that ran out of the deadline (installForCodex marks it) is a timeout too.
    if (err instanceof Deadline || (err as { deadline?: boolean } | null)?.deadline) {
      outcome = 'timeout';
      reason = `deadline of ${opts.deadlineMs} ms reached while preparing the attempt${err instanceof Deadline ? '' : `: ${(err as Error).message}`}`;
      trace.add('harness', 'deadline', { deadlineMs: opts.deadlineMs, phase: 'prepare' });
    } else {
      outcome = 'error';
      reason = err instanceof Error ? err.message : String(err);
    }
  }

  // Teardown, part 1: end the operator and the daemon, then read what happened.
  abort.abort();
  if (run) {
    operatorPids = run.pids();
    await settle(run.stop(), 10_000);
    usage = run.usage();
  }
  if (fixtureServer && 'close' in fixtureServer) await fixtureServer.close();
  await noteDaemons().catch(() => undefined);
  for (const r of await listRuns(env).catch(() => [])) {
    if (r.alive && r.repo) await stopDaemon({ repo: r.repo, env, reap: true }).catch(() => undefined);
  }
  try {
    for (const e of daemonEvents(orchHome)) {
      trace.add('daemon', e.kind, { eventSeq: e.seq, ...(e.taskId ? { taskId: e.taskId } : {}), ...(e.launchId ? { launchId: e.launchId } : {}), ...(e.payload ? { payload: e.kind === 'operator.reject' ? e.payload : compact(e.payload) } : {}) }, e.ts);
    }
  } catch (err) {
    diagnostics['daemonEventsError'] = String(err);
  }

  // Observe and grade, only for an operator that finished on its own.
  if (outcome === 'passed') {
    try {
      observation = (await c.def.observe?.({ workspace, tracker, trace: trace.entries(), orchHome })) ?? {};
      const grader = await loadGrader(c.graderFile);
      const leak = setupSha ? findLeak(grader.labels ?? [], prompt, setupFiles(workspace, setupSha)) : undefined;
      if (leak) {
        outcome = 'error';
        reason = `grader label ${JSON.stringify(leak.label)} occurs in ${leak.where}; grader material must stay outside the workspace and prompt`;
      } else {
        const entries = trace.entries();
        const obs: Observation = { caseId: c.id, data: observation, trace: entries, tools: entries.filter((e) => e.source === 'operator' && e.kind === 'call').map((e) => String(e['tool'])) };
        const g = await grader.grade(obs);
        outcome = g.pass ? 'passed' : 'failed';
        reason = g.reason;
      }
    } catch (err) {
      outcome = 'error';
      reason = `observation or grading failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  if (outcome !== 'passed') {
    for (const d of existsSync(path.join(orchHome, 'runs')) ? readdirSync(path.join(orchHome, 'runs')) : []) {
      const log = path.join(orchHome, 'runs', d, 'daemon.log');
      if (existsSync(log)) diagnostics['daemonLogTail'] = readFileSync(log, 'utf8').slice(-3000);
    }
  }

  // Teardown, part 2: verify every process is gone and remove the scratch root.
  // Each pid is checked once, under the most specific role (the operator's tree also holds the daemon it spawned).
  const checks: CleanupCheck[] = [];
  const workers = new Map<number, number>();
  for (const l of readFileSync(pidlog, 'utf8').split('\n')) {
    const [pid, at] = l.split(' ').map(Number);
    if (pid && Number.isInteger(pid) && pid > 0 && at) workers.set(pid, at);
  }
  const seen = new Set<number>();
  const roles: Array<[CleanupCheck['what'], Map<number, number>]> = [['daemon', daemonPids], ['worker', workers], ['operator', operatorPids], ['operator', preludePids]];
  for (const [what, pids] of roles) {
    for (const [pid, seenAt] of pids) {
      if (seen.has(pid) || pid === process.pid) continue;
      seen.add(pid);
      checks.push(await reapPid(what, pid, seenAt, 5000));
    }
  }
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* checked below */
  }
  checks.push({ what: 'scratch', path: scratch, ok: !existsSync(scratch) });

  return {
    schema: RECORD_SCHEMA,
    runId: opts.runId,
    attemptId,
    case: c.id,
    repeat: opts.repeat,
    seed: opts.seed,
    operator: operator.kind,
    model: operator.model,
    effort: operator.effort,
    revision,
    plugin,
    startedAt: new Date(t0).toISOString(),
    elapsedMs: Date.now() - t0,
    deadlineMs: opts.deadlineMs,
    outcome,
    reason,
    usage,
    fixtureDigest,
    isolation: { scratch, repo, orchHome, trackerFile: tracker.file, daemonPids: [...daemonPids.keys()] },
    observation,
    trace: trace.entries(),
    cleanup: { ok: checks.every((k) => k.ok), checks },
    ...(Object.keys(diagnostics).length ? { diagnostics } : {}),
  };
}

export function findLeak(labels: string[], prompt: string, files: Array<{ path: string; content: string }>): { label: string; where: string } | undefined {
  for (const label of labels) {
    if (!label) continue;
    if (prompt.includes(label)) return { label, where: 'the prompt' };
    for (const f of files) if (f.content.includes(label) || f.path.includes(label)) return { label, where: `workspace file ${f.path}` };
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Run

export interface EvalOptions {
  cases: LoadedCase[];
  repeat: number;
  seed: number;
  operator: Operator;
  deadlineMs: number;
  /** Directory for attempts.jsonl; created; never inside a scratch root. */
  outDir: string;
  runId?: string;
  onAttempt?: (r: AttemptRecord) => void;
}

/** Every attempt is appended to attempts.jsonl as it ends, whatever its outcome; nothing is retried or dropped. */
export async function runEval(opts: EvalOptions): Promise<{ runId: string; file: string; records: AttemptRecord[] }> {
  const runId = opts.runId ?? `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  mkdirSync(opts.outDir, { recursive: true });
  const file = path.join(opts.outDir, 'attempts.jsonl');
  const records: AttemptRecord[] = [];
  for (const c of opts.cases) {
    for (let repeat = 1; repeat <= opts.repeat; repeat++) {
      const r = await runAttempt({ runId, c, repeat, seed: opts.seed, operator: opts.operator, deadlineMs: opts.deadlineMs }).catch((err: unknown): AttemptRecord => ({
        // The scratch root itself could not be made: still one record, so the run goes on and nothing is dropped.
        schema: RECORD_SCHEMA, runId, attemptId: randomUUID(), case: c.id, repeat, seed: opts.seed, operator: opts.operator.kind, model: opts.operator.model, effort: opts.operator.effort,
        revision: null, plugin: null, startedAt: new Date().toISOString(), elapsedMs: 0, deadlineMs: opts.deadlineMs, outcome: 'error',
        reason: `attempt setup failed: ${err instanceof Error ? err.message : String(err)}`, usage: { available: false, reason: 'the operator never started' },
        fixtureDigest: null, isolation: { scratch: '', repo: '', orchHome: '', trackerFile: '', daemonPids: [] }, observation: null, trace: [], cleanup: { ok: true, checks: [] },
      }));
      appendFileSync(file, `${JSON.stringify(r)}\n`);
      records.push(r);
      opts.onAttempt?.(r);
    }
  }
  return { runId, file, records };
}

export function readRecords(file: string): AttemptRecord[] {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as AttemptRecord);
}

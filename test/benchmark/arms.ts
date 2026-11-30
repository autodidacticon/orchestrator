/**
 * GH-252: the live arm drivers (opt-in; they spend model tokens and need a logged-in `codex`).
 *
 * - `codexSingleArm`: one `codex exec` session in the arm's repository, given the requirements as its prompt, in the
 *   `workspace-write` sandbox, under a fresh CODEX_HOME holding only the user's auth.json.
 * - `codexOrchestratedArm`: the installed plugin (test/plugin-eval/install.ts, the same installation the plugin eval
 *   harness uses) in a fresh CODEX_HOME. A coordinator `codex exec` session is told to run the fixture's task graph
 *   with the orchestrator in spawn mode, whose coding workers are Codex launches (`runner.kind: codex`) at the same
 *   model and effort. The coordinator's usage comes from its `turn.completed` events; every worker launch's usage
 *   from the run's store. All of it is charged to the arm.
 *
 * Both drivers report usage while they run, so the runner can stop the arm at the budget, and stop their process
 * group when the runner aborts.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { TOOL_NAMES } from '../../src/operator/mcp-server.js';
import { listRuns, stopDaemon } from '../../src/runs/lifecycle.js';
import { SqliteStore } from '../../src/state/sqlite.js';
import { installForCodex, type PluginSelection, withApprovals } from '../plugin-eval/install.js';
import type { Tokens, UsagePart } from './compare.js';
import type { ArmContext, ArmDriver, ArmRun } from './runner.js';

export interface Price {
  /** USD per million input tokens (uncached). */
  input: number;
  /** USD per million cached input tokens; default `input`. */
  cachedInput?: number;
  /** USD per million output tokens. */
  output: number;
}

/** Cost of a usage at a price; one formula for every part of both arms. */
export function priceTokens(t: Tokens, p: Price): number {
  const cached = t.cachedInput ?? 0;
  return ((t.input - cached) * p.input + cached * (p.cachedInput ?? p.input) + t.output * p.output) / 1e6;
}

export function withCost(parts: UsagePart[], price: Price | undefined): UsagePart[] {
  if (!price) return parts;
  return parts.map((p) => (p.known && p.costUsd === undefined ? { ...p, costUsd: priceTokens(p.tokens, price) } : p));
}

/**
 * A launch row's tokens in the comparison's convention (the `codex exec` stream's): `input` includes cached input, and
 * `output` includes reasoning. Every stored row counts cached input inside `input` (`priceUsage` subtracts it). The
 * spawned Codex runner (`usageSource: codex`) stores Codex's `output_tokens`, which already include reasoning. The
 * other readers (the native Codex adapter, posted worker usage) store reasoning apart from `output`, so it is added
 * back here.
 */
export function normalizeStoredTokens(t: { input: number; cachedInput?: number; output: number; reasoningOutput?: number }, source: string | undefined): Tokens {
  const reasoning = t.reasoningOutput ?? 0;
  const output = source === 'codex' ? t.output : t.output + reasoning;
  return { input: t.input, output, ...(t.cachedInput !== undefined ? { cachedInput: t.cachedInput } : {}), ...(t.reasoningOutput !== undefined ? { reasoningOutput: t.reasoningOutput } : {}) };
}

/** The run's launches as usage parts: every launch, retries and failures included; one without usage is unknown. */
export function workerParts(orchHome: string): { parts: UsagePart[]; questions: number; events: Record<string, number>; launches: Array<Record<string, unknown>> } {
  const parts: UsagePart[] = [];
  const events: Record<string, number> = {};
  const launches: Array<Record<string, unknown>> = [];
  let questions = 0;
  const runs = path.join(orchHome, 'runs');
  if (!existsSync(runs)) return { parts, questions, events, launches };
  for (const d of readdirSync(runs).sort()) {
    const file = path.join(runs, d, 'store.sqlite');
    if (!existsSync(file)) continue;
    const store = new SqliteStore(file);
    try {
      for (const l of store.listLaunches()) {
        const id = `${l.taskId}/${l.launchId}`;
        launches.push({ id, status: l.status, runner: l.runner, model: l.model, effort: l.effort, endReason: l.endReason, tokens: l.tokens, costUsd: l.costUsd, usageSource: l.usageSource });
        const who = { role: 'worker' as const, id, ...(l.model ? { model: l.model } : {}), ...(l.effort ? { effort: l.effort } : {}) };
        if (l.tokens) {
          parts.push({ ...who, known: true, tokens: normalizeStoredTokens(l.tokens, l.usageSource), ...(l.costUsd !== undefined ? { costUsd: l.costUsd } : {}) });
        } else if (l.status === 'live' || l.status === 'claimable' || l.status === 'preparing' || l.status === 'launching') {
          parts.push({ ...who, known: false, reason: `launch is ${l.status}; its usage is recorded only when it ends` });
        } else {
          parts.push({ ...who, known: false, reason: `launch ${l.status}${l.endReason ? ` (${l.endReason})` : ''} recorded no usage` });
        }
      }
      for (const e of store.listEvents()) {
        events[e.kind] = (events[e.kind] ?? 0) + 1;
        if (e.kind === 'agent.block') questions++;
      }
    } finally {
      store.close();
    }
  }
  return { parts, questions, events, launches };
}

/** A fresh CODEX_HOME holding only the user's auth.json, so user config and plugins do not leak into an arm. */
function freshCodexHome(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const auth = path.join(process.env['CODEX_HOME'] ?? path.join(homedir(), '.codex'), 'auth.json');
  if (existsSync(auth)) cpSync(auth, path.join(dir, 'auth.json'));
  return dir;
}

interface CodexSession {
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Usage so far; with `final`, unknown when a turn was open at exit or failed (a running total is a lower bound). */
  usage(final?: boolean): UsagePart;
  stop(): Promise<void>;
  tail(): { stderr: string; events: string[] };
  threadId(): string | undefined;
}

/** One `codex exec --json` session; usage from `turn.completed`, reported through `onUsage` as it arrives. */
function codexSession(o: { label: string; role: UsagePart['role']; cwd: string; env: NodeJS.ProcessEnv; model: string; effort: string; sandbox: string; prompt: string; logFile: string; onUsage: () => void }): CodexSession {
  const args = ['exec', '--json', '--skip-git-repo-check', '-C', o.cwd, '-m', o.model, '-c', `model_reasoning_effort=${JSON.stringify(o.effort)}`, '-s', o.sandbox, '-'];
  const child: ChildProcess = spawn('codex', args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  const acc: Record<string, number> = {};
  let sawUsage = false;
  // A turn started and not completed, or a failed turn: its usage is never reported, so the final usage is unknown.
  let openTurn = false;
  let failedTurns = 0;
  let thread: string | undefined;
  let buf = '';
  let stderr = '';
  const events: string[] = [];
  const onLine = (line: string) => {
    appendFileSync(o.logFile, `${line}\n`);
    const t = line.trim();
    if (!t.startsWith('{')) return;
    try {
      const e = JSON.parse(t) as { type?: string; usage?: Record<string, unknown>; thread_id?: string };
      events.push(t.slice(0, 400));
      if (events.length > 20) events.shift();
      if (e.type === 'thread.started') thread = e.thread_id;
      if (e.type === 'turn.started') openTurn = true;
      if (e.type === 'turn.failed') {
        openTurn = false;
        failedTurns++;
      }
      if (e.type === 'turn.completed' && e.usage) {
        openTurn = false;
        sawUsage = true;
        for (const [k, v] of Object.entries(e.usage)) if (typeof v === 'number') acc[k] = (acc[k] ?? 0) + v;
        o.onUsage();
      }
    } catch {
      /* not an event */
    }
  };
  child.stdout!.on('data', (d: Buffer) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      onLine(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  });
  child.stderr!.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
  child.stdin!.end(o.prompt);
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('error', (err) => {
      stderr += `\nspawn error: ${err.message}`;
      resolve({ code: -1, signal: null });
    });
    child.on('exit', (code, signal) => {
      if (buf) onLine(buf);
      resolve({ code, signal });
    });
  });
  const kill = (sig: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, sig);
    } catch {
      /* gone */
    }
  };
  return {
    done,
    usage: (final = false) => {
      if (final && openTurn) return { role: o.role, id: o.label, known: false, reason: `codex exec was stopped during a turn, whose usage is never reported (${sawUsage ? 'earlier turns reported some' : 'no turn completed'})` };
      if (final && failedTurns) return { role: o.role, id: o.label, known: false, reason: `${failedTurns} turn(s) failed; codex exec reports no usage for a failed turn` };
      return sawUsage
        ? { role: o.role, id: o.label, model: o.model, effort: o.effort, known: true, tokens: { input: acc['input_tokens'] ?? 0, output: acc['output_tokens'] ?? 0, cachedInput: acc['cached_input_tokens'], reasoningOutput: acc['reasoning_output_tokens'] } }
        : { role: o.role, id: o.label, known: false, reason: 'codex exec reported no turn.completed usage (stopped before a turn completed, or failed)' };
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      kill('SIGTERM');
      await Promise.race([done, new Promise((r) => setTimeout(r, 5000).unref())]);
      kill('SIGKILL');
      await Promise.race([done, new Promise((r) => setTimeout(r, 5000).unref())]);
    },
    tail: () => ({ stderr: stderr.slice(-1500), events: [...events] }),
    threadId: () => thread,
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
}

/** The single arm's prompt: the requirements, verbatim, after a fixed preamble that only names the repository. */
export function singlePrompt(ctx: Pick<ArmContext, 'workspace' | 'requirements'>): string {
  return [
    `You are working alone in the Git repository at ${ctx.workspace} (branch main).`,
    'Implement everything the requirements below ask for, run the public checks, and commit your work to main.',
    '',
    ctx.requirements,
  ].join('\n');
}

/** The coordinator's prompt: run the graph with the orchestrator; the same requirements follow verbatim. */
export function orchestratedPrompt(ctx: Pick<ArmContext, 'workspace' | 'requirements' | 'model' | 'effort'>, graphFile: string): string {
  return [
    `You coordinate an orchestrated run in the Git repository at ${ctx.workspace} (branch main) with the orchestrator plugin.`,
    `Use the orchestrator run skill: start the orchestrator for this repository in spawn mode with model ${ctx.model} and effort ${ctx.effort},`,
    `import the task graph in ${graphFile} (read the file and pass its content), answer any question a task asks from the requirements below,`,
    'wait until the run reports finished, then stop it. Do not write code yourself; the coding workers do.',
    '',
    ctx.requirements,
  ].join('\n');
}

export interface LiveOptions {
  /** Price for every part of both arms (Codex reports tokens, not cost); without it cost stays unknown. */
  price?: Price;
}

export function codexSingleArm(opts: LiveOptions = {}): ArmDriver {
  return {
    arm: 'single',
    async run(ctx): Promise<ArmRun> {
      const codexHome = freshCodexHome(path.join(ctx.scratch, 'codex-home'));
      const logFile = path.join(ctx.logDir, 'single.jsonl');
      let s: CodexSession | undefined;
      const report = () => s && ctx.reportUsage(withCost([s.usage()], opts.price));
      ctx.agentStarted();
      s = codexSession({ label: 'single', role: 'agent', cwd: ctx.workspace, env: { ...process.env, CODEX_HOME: codexHome }, model: ctx.model, effort: ctx.effort, sandbox: 'workspace-write', prompt: singlePrompt(ctx), logFile, onUsage: () => report() });
      const onAbort = () => void s!.stop();
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      const exit = await s.done;
      ctx.signal.removeEventListener('abort', onAbort);
      // The agent may leave its work uncommitted (the sandbox can refuse writes under .git): commit it so `main` is judged.
      let committedByHarness = false;
      let commitError: string | undefined;
      try {
        if (git(ctx.workspace, 'status', '--porcelain')) {
          git(ctx.workspace, 'add', '-A');
          git(ctx.workspace, '-c', 'user.name=benchmark', '-c', 'user.email=benchmark@invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--no-verify', '-m', 'benchmark: work left uncommitted by the single agent');
          committedByHarness = true;
        }
      } catch (err) {
        // Grading `main` without the agent's work would judge the stubs: the arm is an error instead.
        commitError = `the harness could not commit the work the agent left uncommitted: ${err instanceof Error ? err.message : String(err)}`;
      }
      const error = commitError ?? (exit.code !== 0 && !ctx.signal.aborted ? `codex exec exited ${exit.code ?? exit.signal}` : undefined);
      return {
        parts: withCost([s.usage(true)], opts.price),
        observed: [{ role: 'agent', id: 'single', model: ctx.model, effort: ctx.effort }],
        interventions: { count: 0, items: [] },
        questions: 0,
        evidence: { exit, threadId: s.threadId(), log: logFile, committedByHarness, head: safe(() => git(ctx.workspace, 'rev-parse', 'main')), ...s.tail() },
        ...(error ? { error } : {}),
      };
    },
  };
}

function safe<T>(f: () => T): T | string {
  try {
    return f();
  } catch (err) {
    return `error: ${String(err)}`;
  }
}

export function codexOrchestratedArm(sel: PluginSelection, opts: LiveOptions = {}): ArmDriver {
  return {
    arm: 'orchestrated',
    async run(ctx): Promise<ArmRun> {
      const inst = await installForCodex(sel, ctx.scratch, process.env, ctx.deadlineAt);
      if (inst.mismatch) throw new Error(`installed plugin does not match the selection: ${inst.mismatch}`);
      const config = path.join(inst.codexHome, 'config.toml');
      writeFileSync(config, withApprovals(existsSync(config) ? readFileSync(config, 'utf8') : '', TOOL_NAMES));
      const orchHome = path.join(ctx.scratch, 'orch-home');
      mkdirSync(orchHome, { recursive: true });
      // The run configuration stays untracked (and excluded), so the starting commit and tree equal the single arm's.
      writeFileSync(path.join(ctx.workspace, 'orchestrator.yaml'), [
        'runner:', '  mode: spawn', '  kind: codex', '  codex:', `    model: ${JSON.stringify(ctx.model)}`, `    effort: ${JSON.stringify(ctx.effort)}`, '',
      ].join('\n'));
      // The fixture repository is made without templates, so .git/info may not exist yet.
      mkdirSync(path.join(ctx.workspace, '.git', 'info'), { recursive: true });
      appendFileSync(path.join(ctx.workspace, '.git', 'info', 'exclude'), '\norchestrator.yaml\n');
      const graphFile = path.join(ctx.scratch, 'graph.json');
      writeFileSync(graphFile, `${JSON.stringify(ctx.graph, null, 2)}\n`);
      const env = { ...process.env, CODEX_HOME: inst.codexHome, ORCH_HOME: orchHome };
      const logFile = path.join(ctx.logDir, 'coordinator.jsonl');
      let s: CodexSession | undefined;
      let workers: ReturnType<typeof workerParts> = { parts: [], questions: 0, events: {}, launches: [] };
      const report = () => {
        if (s) ctx.reportUsage(withCost([s.usage(), ...workers.parts], opts.price));
      };
      ctx.agentStarted();
      s = codexSession({ label: 'coordinator', role: 'coordinator', cwd: ctx.workspace, env, model: ctx.model, effort: ctx.effort, sandbox: 'read-only', prompt: orchestratedPrompt(ctx, graphFile), logFile, onUsage: report });
      // Worker usage lands in the store when a launch ends: poll it so the budget sees it during the run.
      const poll = setInterval(() => {
        try {
          workers = workerParts(orchHome);
          report();
        } catch {
          /* the store may be mid-write; the next poll reads it */
        }
      }, 5000);
      const onAbort = () => void s!.stop();
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      const exit = await s.done;
      clearInterval(poll);
      ctx.signal.removeEventListener('abort', onAbort);
      // Stop the daemon (and reap its workers) so nothing of the arm still acts when the held check runs.
      const stopped: unknown[] = [];
      for (const r of await listRuns(env).catch(() => [])) {
        if (r.alive && r.repo) stopped.push(await stopDaemon({ repo: r.repo, env, reap: true }).catch((err: unknown) => ({ error: String(err) })));
      }
      workers = workerParts(orchHome);
      const coord = s.usage(true);
      return {
        parts: withCost([coord, ...workers.parts], opts.price),
        observed: [{ role: 'coordinator', id: 'coordinator', model: ctx.model, effort: ctx.effort }, ...workers.parts.map((p) => ({ role: p.role, id: p.id, model: p.model, effort: p.effort }))],
        // The coordinator answers questions; the benchmark has no human channel, so no human intervention happens.
        interventions: { count: 0, items: [] },
        questions: workers.questions,
        evidence: {
          exit, threadId: s.threadId(), log: logFile, plugin: { id: inst.identity.pluginId, root: inst.identity.root, revision: inst.revision },
          launches: workers.launches, eventCounts: workers.events, daemonsStopped: stopped, head: safe(() => git(ctx.workspace, 'rev-parse', 'main')), ...s.tail(),
        },
        ...(exit.code !== 0 && !ctx.signal.aborted ? { error: `coordinator codex exec exited ${exit.code ?? exit.signal}` } : {}),
        ...(exit.code === 0 && workers.launches.length === 0 ? { error: 'the coordinator exited without the run launching any worker' } : {}),
      };
    },
  };
}

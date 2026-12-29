import { execFileSync } from 'node:child_process';
import type { ApiTokens } from '../../src/agent/auth.js';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { ApiServer } from '../../src/agent/server.js';
import { checkCommandForTask, type Config, type ConfigInput, defaultConfig } from '../../src/config.js';
import { FileGraphSource, StaticGraphSource } from '../../src/graph/source.js';
import { Orchestrator } from '../../src/loop/orchestrator.js';
import { registerOperatorRoutes } from '../../src/operator/routes.js';
import { DEFAULT_CODEX_COMMAND, shQuote } from '../../src/runner/command.js';
import { CodexRunner } from '../../src/runner/codex.js';
import { pidAlive, SubprocessRunner } from '../../src/runner/subprocess.js';
import { JournaledStore, type JournalOptions, type JournalSink, SqliteSink } from '../../src/state/journal.js';
import { SqliteStore } from '../../src/state/sqlite.js';
import type { Launch, Store, VerifierJob } from '../../src/state/store.js';
import type { VerifierBackend, VerifierContext, VerifierOutcome } from '../../src/verify/job.js';
import { GitVerifierBackend } from '../../src/verify/verifier.js';
import { GitWorkspace } from '../../src/workspace/git-workspace.js';
import type { AgentFailure } from '../agents/agent-failures.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const scriptedAgent = path.resolve(here, '../agents/scripted.ts');
/** Absolute loader path: the agent runs with the worktree as cwd, where `tsx` cannot be resolved. */
export const tsxLoader = path.resolve(here, '../../node_modules/tsx/dist/loader.mjs');
export const fakeCodex = path.resolve(here, '../agents/fake-codex.ts');

/**
 * The shell words that run a TypeScript file under the tsx loader (or another `--import` entry point). Runner
 * commands and agent scripts go through `/bin/sh`, so each absolute path is one quoted word: a checkout whose path
 * holds a space or a quote still runs.
 */
export function tsxCommand(file: string, loader: string = tsxLoader): string {
  return `node --import ${shQuote(loader)} ${shQuote(file)}`;
}

/** The scripted agent as a runner command. */
export const scriptedCommand = `${tsxCommand(scriptedAgent)} {briefJson}`;
/** The real Codex template with the fake standing in for the `codex` executable, so no codex is needed on PATH. */
export const fakeCodexCommand = DEFAULT_CODEX_COMMAND.replace(/^codex /, () => `${tsxCommand(fakeCodex)} `);

/** Publishes the sealed sha without touching git; the real verifier is group 4. */
export class PassthroughVerifier implements VerifierBackend {
  async run(job: VerifierJob, ctx: VerifierContext): Promise<VerifierOutcome> {
    ctx.progress({ status: 'checking', expectedHead: job.baseSha });
    return { kind: 'published', publishedSha: job.sealedSha, verifiedSha: job.sealedSha };
  }
}

export function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } }).trim();
}

export function makeRepo(dir: string): string {
  const repo = path.join(dir, 'repo');
  mkdirSync(repo);
  gitIn(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'README.md'), '# toy\n');
  writeFileSync(path.join(repo, 'shared.txt'), 'base\n');
  gitIn(repo, 'add', '.');
  gitIn(repo, 'commit', '-q', '-m', 'initial');
  return repo;
}

export interface WaitDiagnostics {
  context?: () => string;
  abort?: () => string | undefined;
}

export interface SliceHarness {
  dir: string;
  repo: string;
  store: Store;
  orch: Orchestrator;
  server: ApiServer;
  runner: SubprocessRunner;
  workspace: GitWorkspace;
  source: StaticGraphSource;
  config: Config;
  graphPath: string;
  pidlog: string;
  /** Reopen the same store/repo with a fresh orchestrator (simulates a daemon restart); `freshStore` also closes the store and opens its file again, so nothing survives in memory. */
  restart(opts?: { freshStore?: boolean }): Promise<void>;
  /**
   * Tick until `pred` holds. `diag.context` is appended to the timeout error; `diag.abort`, read at every turn,
   * ends the wait at once with its reason (a fake agent that failed, a task that went blocked), so an early child
   * exit is reported as itself rather than as a timeout. Neither changes the timeout or the condition.
   */
  waitFor(pred: () => boolean, timeoutMs?: number, diag?: WaitDiagnostics): Promise<void>;
  launchOf(taskId: string): Launch;
  pidEvents(): string[];
  cleanup(): Promise<void>;
}

/**
 * The store a harness runs on: a plain SqliteStore, or with `journal` (or ORCH_TEST_STORE=journal) a
 * JournaledStore whose image is the same file, over the given sink or a SQLite sink beside it.
 */
export function harnessStore(file: string, journal?: { sink?: JournalSink; options?: JournalOptions }): Store {
  const image = new SqliteStore(file);
  if (!journal && process.env['ORCH_TEST_STORE'] !== 'journal') return image;
  const sink = journal?.sink ?? new SqliteSink(`${file}.sink`);
  return new JournaledStore(image, sink, journal?.options);
}

export async function makeSlice(opts: { graph: string; config?: ConfigInput; verifier?: VerifierBackend; realVerifier?: boolean; listen?: boolean; fileGraph?: boolean; dir?: string; repo?: string; unobserved?: boolean; kind?: 'codex'; journal?: { sink?: JournalSink; options?: JournalOptions }; clock?: () => number; tokens?: ApiTokens }): Promise<SliceHarness> {
  const dir = opts.dir ?? mkdtempSync(path.join(tmpdir(), 'orch-slice-'));
  const repo = opts.repo ?? makeRepo(dir);
  const dataDir = path.join(dir, 'run');
  mkdirSync(dataDir, { recursive: true });
  const pidlog = path.join(dir, 'pids.log');
  const config = defaultConfig({
    repoPath: repo,
    dataDir,
    integrationBranch: 'main',
    capacity: 4,
    maxWaiting: 4,
    leaseTtlMs: 5000,
    maxWaitMs: 60_000,
    retryWindowMs: 3000,
    checkCommand: 'true',
    runnerCommand: scriptedCommand,
    graphPath: path.join(dataDir, 'graph.yaml'),
    ...opts.config,
    // A codex slice: launches run the Codex runner with the fake as `runner.codex.command`.
    ...(opts.kind === 'codex' ? { runner: { ...opts.config?.runner, kind: 'codex' as const, codex: { command: fakeCodexCommand, ...opts.config?.runner?.codex } } } : {}),
  });
  const storeFile = path.join(dataDir, 'store.sqlite');
  let store = harnessStore(storeFile, opts.journal);
  const graphPath = path.join(dataDir, 'graph.yaml');
  if (opts.fileGraph) writeFileSync(graphPath, opts.graph);
  const source = opts.fileGraph ? new FileGraphSource(graphPath) : new StaticGraphSource(opts.graph);
  let orch!: Orchestrator;
  let server!: ApiServer;
  // The command and its allow list are read from the effective configuration at every spawn. See specs/toolchain-discovery "Runner command composition".
  const runner =
    opts.kind === 'codex'
      ? new CodexRunner({
          command: () => orch.effective().config.runner.codex.command ?? DEFAULT_CODEX_COMMAND,
          settings: () => orch.effective().config.runner.codex,
          maxWaitMs: config.maxWaitMs,
          retryWindowMs: config.retryWindowMs,
          logDir: path.join(dataDir, 'logs'),
          graceMs: 500,
          extraEnv: { ORCH_PIDLOG: pidlog },
        })
      : new SubprocessRunner({ command: () => orch.effective().config.runnerCommand, allowedTools: () => orch.effective().allowedTools.value, logDir: path.join(dataDir, 'logs'), graceMs: 500, extraEnv: { ORCH_PIDLOG: pidlog } });
  // A runner that cannot observe its processes: the lease TTL is the only bound on silence.
  if (opts.unobserved) runner.liveness = async () => 'unknown';
  const workspace = new GitWorkspace(repo, config.integrationBranch, path.join(dataDir, 'worktrees'));
  const verifier =
    opts.verifier ??
    (opts.realVerifier
      ? new GitVerifierBackend({
          repo,
          integrationBranch: config.integrationBranch,
          tempRoot: path.join(dataDir, 'verify'),
          // Read from the effective configuration when a job starts checking, so a runtime override applies to the next job.
          checkCommand: (taskId: string) => checkCommandForTask(orch.effective().config, taskId),
          checkTimeoutMs: config.checkTimeoutMs,
          baselineSha: gitIn(repo, 'rev-parse', config.integrationBranch),
          protectedPaths: config.verifier.protectedPaths,
        })
      : new PassthroughVerifier());

  const port = opts.listen === false ? undefined : config.apiPort || (await freePort());
  const boot = async () => {
    orch = new Orchestrator({ store, config, graphSource: source, runner, workspace, verifier, ...(opts.clock ? { clock: opts.clock } : {}) });
    server = new ApiServer(orch, { tokens: opts.tokens });
    registerOperatorRoutes(server, orch);
    if (port !== undefined) await server.listen(port);
    await orch.loadGraph();
  };
  await boot();

  const h: SliceHarness = {
    dir,
    repo,
    get store() {
      return store;
    },
    get orch() {
      return orch;
    },
    get server() {
      return server;
    },
    runner,
    workspace,
    source: source as StaticGraphSource,
    config,
    graphPath,
    pidlog,
    restart: async (restartOpts) => {
      if (restartOpts?.freshStore) {
        await orch.stop().catch(() => undefined);
        await server.close();
        store.close();
        store = harnessStore(storeFile, opts.journal);
      } else {
        await server.close();
      }
      await boot();
      const { recover } = await import('../../src/launch/recovery.js');
      await recover(orch);
    },
    waitFor: async (pred, timeoutMs = 15_000, diag) => {
      const deadline = Date.now() + timeoutMs;
      const context = () => (diag?.context ? `\n${diag.context()}` : '');
      for (;;) {
        await orch.tick();
        if (pred()) return;
        const aborted = diag?.abort?.();
        if (aborted) throw new Error(`waitFor ended early: ${aborted}${context()}`);
        if (Date.now() > deadline) throw new Error(`waitFor timed out${context()}`);
        await new Promise((r) => setTimeout(r, 60));
      }
    },
    launchOf: (taskId) => {
      const [l] = store.listLaunches({ taskId, status: 'live' });
      if (!l) throw new Error(`no live launch for ${taskId}`);
      return l;
    },
    pidEvents: () => {
      try {
        return readFileSync(pidlog, 'utf8').trim().split('\n').filter(Boolean);
      } catch {
        return [];
      }
    },
    cleanup: async () => {
      await orch.stop({ reap: true }).catch(() => undefined);
      await server.close().catch(() => undefined);
      store.close();
      // A reaped agent may still be writing into its worktree for a moment (longer on a loaded machine):
      // wait for the agents in the pid log to be gone, then retry rather than fail on ENOTEMPTY.
      const realDir = realpathSync(dir);
      const alive = () => [...new Set(h.pidEvents().map((l) => Number(l.split(' ')[0])).filter((p) => p > 0))].filter((p) => pidAlive(p));
      for (const deadline = Date.now() + 3_000; alive().length > 0 && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 100));
      // An agent this harness's own orchestrator spawned around the stop (a relaunch) outlives the reap:
      // end it, but only when its command line is under this harness's directory (never a recycled pid).
      for (const pid of alive()) {
        let command = '';
        try {
          command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
        } catch {
          continue;
        }
        if (command.includes(dir) || command.includes(realDir)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            /* gone */
          }
        }
      }
      for (const deadline = Date.now() + 15_000; ; await new Promise((r) => setTimeout(r, 250))) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          break;
        } catch (e) {
          if (Date.now() > deadline) throw e;
        }
      }
    },
  };
  return h;
}

/** The file the fake agents append their failures to (test/agents/agent-failures.ts); pass it as FAKE_AGENT_FAILURES. */
export function agentFailuresFile(h: Pick<SliceHarness, 'dir'>): string {
  return path.join(h.dir, 'agent-failures.jsonl');
}

/** The failures the fake agents of this harness recorded, oldest first. */
export function agentFailures(h: Pick<SliceHarness, 'dir'>): AgentFailure[] {
  try {
    return readFileSync(agentFailuresFile(h), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as AgentFailure);
  } catch {
    return [];
  }
}

/**
 * The diagnostics of a wait on a real work loop: it ends at the first fake-agent failure or blocked task, and the
 * message carries those failures and the tail of the loop's stderr.
 */
export function loopDiagnostics(h: Pick<SliceHarness, 'dir' | 'orch'>, loopStderr: () => string, taskIds: readonly string[] = []): WaitDiagnostics {
  return {
    abort: () => {
      const [failure] = agentFailures(h);
      if (failure) return `a fake agent failed: ${failure.agent} ${failure.taskId ?? ''} ${failure.error}`;
      const blocked = taskIds.find((t) => h.orch.entry(t).status.kind === 'blocked');
      return blocked ? `${blocked} is blocked` : undefined;
    },
    context: () => `fake agent failures: ${JSON.stringify(agentFailures(h))}\nwork loop stderr (tail):\n${loopStderr().slice(-4000)}`,
  };
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

export const single = (behavior: string, extra = '') => `nodes:\n  - { id: T1, deps: [], behavior: "${behavior}"${extra} }`;

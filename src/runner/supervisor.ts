/**
 * Shared process-group supervisor and silence/gap clock for `orchestrator-work` and `orchestrator-worker`.
 * Testable with injected fake time (`now`, `sleep`, `every`, `after`).
 * See specs/host-integration "Work loop ends a hung agent" and specs/worker-pool "Per-kind remote worker usage and supervision".
 */
import { type ChildProcess, spawn } from 'node:child_process';

export const DEFAULT_MAX_SILENCE_MS = 45 * 60_000;
export const DEFAULT_GAP_AFTER_MS = 60_000;
export const REPORT_GRACE_MS = 30_000;
export const KILL_GRACE_MS = 5000;

export interface SilenceClock {
  readonly lastOutputAt: number;
  output(t: number): void;
  waiting(t: number): void;
  note(t: number): number;
  silence(t: number): number;
}

/**
 * Silence clock that excludes host sleep gaps longer than `gapAfterMs`.
 * See specs/host-integration "Work loop silence leaves out a sleep".
 */
export function silenceClock(opts: { now: number; gapAfterMs?: number }): SilenceClock {
  const gapAfterMs = opts.gapAfterMs ?? DEFAULT_GAP_AFTER_MS;
  let lastOutputAt = opts.now;
  let lastNote = opts.now;
  return {
    get lastOutputAt() {
      return lastOutputAt;
    },
    output(t: number) {
      lastOutputAt = t;
    },
    waiting(t: number) {
      lastOutputAt = t;
    },
    note(t: number) {
      const step = t - lastNote;
      lastNote = t;
      if (!(gapAfterMs > 0) || step <= gapAfterMs) return 0;
      const before = lastOutputAt;
      lastOutputAt = Math.max(before, Math.min(t, before + step));
      return lastOutputAt - before;
    },
    silence(t: number) {
      return Math.max(0, t - lastOutputAt);
    },
  };
}

export function noteEveryMs(gapAfterMs: number): number {
  return Math.max(1, Math.min(1000, Math.floor(gapAfterMs / 4)));
}

export type SupervisedLaunchState = 'running' | 'waiting' | 'reported' | 'ended';

export interface WatchVerdict {
  why: string;
  hung: boolean;
}

export function watchVerdict(
  state: SupervisedLaunchState,
  opts: { now: number; lastOutputAt: number; reportedAt?: number; maxSilenceMs: number; reportGraceMs?: number },
): WatchVerdict | undefined {
  const reportGraceMs = opts.reportGraceMs ?? REPORT_GRACE_MS;
  if (state === 'ended') return { why: 'the daemon ended the launch', hung: true };
  if (state === 'reported') {
    return opts.reportedAt !== undefined && opts.now - opts.reportedAt >= reportGraceMs
      ? { why: `the launch reported ${Math.round(reportGraceMs / 1000)}s ago and the agent has not exited`, hung: false }
      : undefined;
  }
  if (state === 'waiting') return undefined;
  if (opts.maxSilenceMs > 0 && opts.now - opts.lastOutputAt >= opts.maxSilenceMs) {
    return { why: `no output for ${Math.round((opts.now - opts.lastOutputAt) / 1000)}s (limit ${opts.maxSilenceMs}ms)`, hung: true };
  }
  return undefined;
}

export function killProcessGroup(
  pid: number | undefined,
  graceMs = KILL_GRACE_MS,
  after: (fn: () => void, ms: number) => void = (fn, ms) => void setTimeout(fn, ms).unref?.(),
  killFn: (target: number, sig: NodeJS.Signals) => void = (t, sig) => void process.kill(t, sig),
): void {
  if (!pid || pid <= 0) return;
  const send = (sig: NodeJS.Signals) => {
    try {
      killFn(-pid, sig);
    } catch {
      return;
    }
  };
  send('SIGTERM');
  after(() => send('SIGKILL'), graceMs);
}

export interface SuperviseClock {
  now(): number;
  sleep(ms: number): Promise<void>;
  every?(fn: () => void, ms: number): () => void;
  after?(fn: () => void, ms: number): void;
}

const realSuperviseClock: SuperviseClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  every: (fn, ms) => {
    const t = setInterval(fn, ms);
    t.unref?.();
    return () => clearInterval(t);
  },
  after: (fn, ms) => void setTimeout(fn, ms).unref?.(),
};

export interface SuperviseOptions {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  pollMs: number;
  maxSilenceMs: () => number;
  gapAfterMs?: number;
  reportGraceMs?: number;
  killGraceMs?: number;
  inspect(): Promise<SupervisedLaunchState>;
  onSpawn?(child: ChildProcess): void;
  onFirstExit?(terminated: WatchVerdict | undefined): void;
  onStdout?(chunk: Buffer): void;
  onStderr?(chunk: Buffer): void;
  onGap?(gapMs: number): void;
  onTerminate?(verdict: WatchVerdict, pid: number | undefined): void;
  stopping?: () => boolean;
  clock?: SuperviseClock;
}

export interface SuperviseOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: unknown;
  terminated?: WatchVerdict;
}

/**
 * Spawn `/bin/sh -c command` in a detached process group and supervise it against `inspect()` and the silence clock.
 */
export async function superviseProcess(opts: SuperviseOptions): Promise<SuperviseOutcome> {
  const clk = opts.clock ?? realSuperviseClock;
  const every = clk.every ?? realSuperviseClock.every!;
  const after = clk.after ?? realSuperviseClock.after!;
  const gapAfterMs = opts.gapAfterMs ?? DEFAULT_GAP_AFTER_MS;
  const killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;

  let spawnError: unknown;
  let terminated: WatchVerdict | undefined;

  return await new Promise<SuperviseOutcome>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn('/bin/sh', ['-c', opts.command], {
        cwd: opts.cwd,
        env: opts.env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: null, signal: null, spawnError: err });
      return;
    }
    opts.onSpawn?.(child);
    let closed = false;
    const sc = silenceClock({ now: clk.now(), gapAfterMs });
    const note = (t: number) => {
      const left = sc.note(t);
      if (left > 0) opts.onGap?.(left);
    };
    const cancelNote = gapAfterMs > 0 ? every(() => note(clk.now()), noteEveryMs(gapAfterMs)) : undefined;
    let reportedAt: number | undefined;

    child.stdout?.on('data', (chunk: Buffer) => {
      sc.output(clk.now());
      opts.onStdout?.(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      sc.output(clk.now());
      opts.onStderr?.(chunk);
    });
    child.on('error', (err) => {
      spawnError = err;
    });
    child.on('exit', () => {
      opts.onFirstExit?.(terminated);
    });
    child.on('close', (code, signal) => {
      closed = true;
      cancelNote?.();
      resolve({ code, signal, ...(spawnError !== undefined ? { spawnError } : {}), ...(terminated ? { terminated } : {}) });
    });

    void (async () => {
      while (!closed && !terminated && !opts.stopping?.()) {
        await clk.sleep(opts.pollMs);
        if (closed || opts.stopping?.()) return;
        let state: SupervisedLaunchState;
        try {
          state = await opts.inspect();
        } catch {
          state = 'running';
        }
        const t = clk.now();
        note(t);
        if (state === 'waiting') sc.waiting(t);
        if (state === 'reported') reportedAt ??= t;
        const v = watchVerdict(state, {
          now: t,
          lastOutputAt: sc.lastOutputAt,
          reportedAt,
          maxSilenceMs: opts.maxSilenceMs(),
          ...(opts.reportGraceMs !== undefined ? { reportGraceMs: opts.reportGraceMs } : {}),
        });
        if (v && !closed) {
          terminated = v;
          opts.onTerminate?.(v, child.pid);
          killProcessGroup(child.pid, killGraceMs, after);
        }
      }
    })();
  });
}

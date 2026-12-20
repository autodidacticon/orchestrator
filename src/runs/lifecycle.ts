/**
 * Daemon lifecycle a session can drive: idempotent start, stop by route or
 * signal, run listing. See specs/operator-control "Daemon lifecycle and discovery".
 */
import { clientAuthHeaders } from '../agent/auth.js';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { existsSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pidAlive } from '../runner/subprocess.js';
import type { ToolchainRecord } from '../toolchain/detect.js';
import { type ConfigReport, type OverridableKey, type Overrides, overridesSchema, START_ONLY_KEYS } from './resolve.js';
import { DAEMON_PID, describeExit, ensureRunDir, orchHome, readDaemonJson, readRepoFile, remoteRunError, resolveRepoPath, runPaths, runStoreKind, type DaemonInfo, type ExitRecord, type RunPaths } from './runDir.js';
export { ancestorPids } from './ancestry.js';

export interface DaemonState {
  runDir: string;
  pid?: number;
  url?: string;
  port?: number;
  alive: boolean;
  healthy: boolean;
  /** The live daemon answered the probe 401: it has API tokens and this client sent none, or a wrong one. */
  unauthorized?: boolean;
  /** Why the last daemon exited; absent while alive, and after a crash. See specs/operator-control "Exit record". */
  exit?: ExitRecord;
}

/** A daemon that is up but refused this client's credential: never a reason to start another one. See specs/operator-control "API authentication: clients". */
export class DaemonUnauthorizedError extends Error {
  constructor(readonly url: string) {
    super(`the daemon at ${url} answered 401: it requires API tokens; set ORCH_OPERATOR_TOKEN (and ORCH_WORKER_TOKEN for worker calls) to its tokens`);
    this.name = 'DaemonUnauthorizedError';
  }
}

/**
 * A liveness probe; `probe=1` keeps it from counting as activity for the idle exit. Undefined when the daemon does not
 * answer or answers an error; a 401 throws `DaemonUnauthorizedError`, since the daemon is up.
 */
export async function health(url: string, timeoutMs = 1500, env: NodeJS.ProcessEnv = process.env): Promise<Record<string, unknown> | undefined> {
  let res: Response;
  try {
    res = await fetch(`${url}/v1/status?probe=1`, { headers: clientAuthHeaders('/v1/status', env), signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return undefined;
  }
  if (res.status === 401) throw new DaemonUnauthorizedError(url);
  try {
    if (!res.ok) return undefined;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** True for localhost, 127.0.0.0/8, and ::1; false for any other host or an unparseable URL. */
export function isLoopbackUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** `ORCH_REMOTE` set to `1` or `true`: the client's `ORCH_URL` is remote even on a loopback host (a `kubectl port-forward`). */
export function remoteForced(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env['ORCH_REMOTE']?.trim().toLowerCase();
  return v === '1' || v === 'true';
}

/**
 * `ORCH_URL` when it names a non-loopback host, or any host with `ORCH_REMOTE=1`: a daemon this machine did not spawn
 * and must not spawn. See specs/operator-control "Container mode: remote daemon URL" and "Container mode: port-forwarded daemon".
 */
export function remoteDaemonUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = env['ORCH_URL']?.trim();
  return url && (remoteForced(env) || !isLoopbackUrl(url)) ? url.replace(/\/+$/, '') : undefined;
}

function remoteUnreachable(url: string): Error {
  return new Error(`the daemon at ${url} (ORCH_URL) is unreachable; it runs remotely, so no local daemon is started`);
}

/** Refuse a local spawn for a remote daemon: it is reachable (and not ours to start) or reported unreachable. */
async function refuseRemote(url: string): Promise<never> {
  if (await health(url)) throw new Error(`the daemon runs remotely at ${url} (ORCH_URL); it is not started from this machine`);
  throw remoteUnreachable(url);
}

export async function daemonState(runDir: string, env: NodeJS.ProcessEnv = process.env): Promise<DaemonState> {
  let pid: number | undefined;
  try {
    const n = Number(readFileSync(path.join(runDir, DAEMON_PID), 'utf8').trim());
    if (Number.isInteger(n) && n > 0) pid = n;
  } catch {
    /* no pid file */
  }
  const info = readDaemonJson(runDir);
  const alive = pid !== undefined && pidAlive(pid);
  const url = info?.url;
  let healthy = false;
  let unauthorized = false;
  if (alive && url !== undefined && info?.pid === pid) {
    try {
      healthy = (await health(url, undefined, env)) !== undefined;
    } catch (err) {
      if (!(err instanceof DaemonUnauthorizedError)) throw err;
      unauthorized = true;
    }
  }
  return { runDir, pid, url, port: info?.port, alive, healthy, ...(unauthorized ? { unauthorized } : {}), ...(!alive && info?.exit ? { exit: info.exit } : {}) };
}

/** The daemon entrypoint: built .js next to this file's tree, else the .ts via tsx. */
export function daemonCommand(): { command: string; args: string[] } {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const js = path.resolve(here, '../main.js');
  if (existsSync(js)) return { command: process.execPath, args: [js] };
  const ts = path.resolve(here, '../main.ts');
  const loader = path.resolve(here, '../../node_modules/tsx/dist/loader.mjs');
  return { command: process.execPath, args: ['--import', loader, ts] };
}

export interface StartOptions {
  repo?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Extra environment for the daemon (and therefore its agents). */
  extraEnv?: Record<string, string>;
  timeoutMs?: number;
  awaitDestination?: boolean;
  /** Runner mode for the run: passed to a daemon this call spawns, set through the runner route on one already running. */
  mode?: 'spawn' | 'pull' | 'mixed';
  /** The mode a spawned daemon adopts when neither the store nor orchestrator.yaml chose one; ignored for a running daemon. */
  defaultMode?: 'spawn' | 'pull' | 'mixed';
  /** The profile hold a spawned daemon adopts when neither the store nor orchestrator.yaml chose one (`--default-confirm-profile`); ignored for a running daemon. See specs/operator-control "Profile hold default for a spawned daemon". */
  defaultConfirmProfile?: boolean;
  /** Configuration arguments: passed as `--set` flags to a daemon this call spawns, applied through `PUT /v1/config` to one already running. See specs/operator-control "Start arguments". */
  overrides?: Overrides;
}

export interface StartResult extends DaemonInfo {
  runDir: string;
  graphPath: string;
  started: boolean;
  /** The runner mode in force after the start. */
  mode?: 'spawn' | 'pull' | 'mixed';
  /**
   * Set when a running daemon refused the requested mode change (for example 409 bindingPending while a negotiated
   * binding is pending): the daemon's reason. `mode` is then the mode still in force.
   */
  modeRefused?: string;
  /** The profile hold in force (`runner.confirmProfile` from the status probe); absent when the probe failed. */
  confirmProfile?: boolean;
  /** The resolved configuration with value and source per key, read from the daemon once healthy. */
  config?: ConfigReport['config'];
  toolchain?: ToolchainRecord;
  needsConfig?: OverridableKey[];
  /** The store block as the daemon reports it: the database URL without its password. */
  store?: ConfigReport['store'];
  /** Override keys applied by this call, and those the daemon refused with its reason. */
  applied?: OverridableKey[];
  rejected?: Array<{ key: OverridableKey; reason: string }>;
}

async function readConfig(url: string, env: NodeJS.ProcessEnv = process.env): Promise<ConfigReport | undefined> {
  try {
    const res = await fetch(`${url}/v1/config`, { headers: clientAuthHeaders('/v1/config', env), signal: AbortSignal.timeout(3000) });
    return res.ok ? ((await res.json()) as ConfigReport) : undefined;
  } catch {
    return undefined;
  }
}

/** Runtime keys go through the route; start-only keys are refused here, so the rest still lands. */
async function applyOverrides(url: string, overrides: Overrides, env: NodeJS.ProcessEnv = process.env): Promise<{ applied: OverridableKey[]; rejected: Array<{ key: OverridableKey; reason: string }> }> {
  const rejected: Array<{ key: OverridableKey; reason: string }> = [];
  const runtime: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) continue;
    if ((START_ONLY_KEYS as readonly string[]).includes(k)) rejected.push({ key: k as OverridableKey, reason: `${k} is start-only: it applies when the daemon is spawned, and this daemon is already running` });
    else runtime[k] = v;
  }
  let applied: OverridableKey[] = [];
  if (Object.keys(runtime).length) {
    const res = await fetch(`${url}/v1/config`, { method: 'PUT', headers: { 'content-type': 'application/json', ...clientAuthHeaders('/v1/config', env) }, body: JSON.stringify(runtime), signal: AbortSignal.timeout(5000) });
    const body = (await res.json().catch(() => ({}))) as { applied?: OverridableKey[]; error?: string };
    if (res.ok) applied = body.applied ?? (Object.keys(runtime) as OverridableKey[]);
    else for (const k of Object.keys(runtime)) rejected.push({ key: k as OverridableKey, reason: body.error ?? `status ${res.status}` });
  }
  return { applied, rejected };
}

function configFields(report: ConfigReport | undefined): Pick<StartResult, 'config' | 'toolchain' | 'needsConfig' | 'store'> {
  return report ? { config: report.config, toolchain: report.toolchain, needsConfig: report.needsConfig, ...(report.store ? { store: report.store } : {}) } : {};
}

function modeOf(status: Record<string, unknown> | undefined): 'spawn' | 'pull' | 'mixed' | undefined {
  const m = (status?.['runner'] as { mode?: unknown } | undefined)?.mode;
  return m === 'spawn' || m === 'pull' || m === 'mixed' ? m : undefined;
}

/** The daemon's reason for refusing PUT /v1/runner, else its status code. */
function refusalOf(status: number, body: unknown): string {
  const b = body as { reason?: unknown; error?: unknown } | undefined;
  const r = typeof b?.reason === 'string' ? b.reason : typeof b?.error === 'string' ? b.error : undefined;
  return r ?? `PUT /v1/runner answered ${status}`;
}

function confirmProfileOf(status: Record<string, unknown> | undefined): Pick<StartResult, 'confirmProfile'> {
  const c = (status?.['runner'] as { confirmProfile?: unknown } | undefined)?.confirmProfile;
  return typeof c === 'boolean' ? { confirmProfile: c } : {};
}

/** Idempotent start: reuse a healthy daemon, otherwise spawn one detached and wait for health. */
export async function startDaemon(opts: StartOptions = {}): Promise<StartResult> {
  const env = opts.env ?? process.env;
  const repo = await resolveRepoPath({ repo: opts.repo, cwd: opts.cwd, env });
  const paths: RunPaths = ensureRunDir(repo, env);
  // Serialize discovery and spawn across independent CLIs and plugin servers. SQLite releases
  // this local run-directory lock on a crash, including for a Postgres-backed daemon.
  const lock = new DatabaseSync(path.join(paths.runDir, 'startup.lock'));
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  try {
    for (;;) {
      try {
        lock.exec('BEGIN IMMEDIATE');
        break;
      } catch (err) {
        if ((err as { errcode?: number }).errcode !== 5 || Date.now() >= deadline) throw err;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    return await startLocked(opts, repo, paths, env);
  } finally {
    lock.close();
  }
}

async function startLocked(opts: StartOptions, repo: string, paths: RunPaths, env: NodeJS.ProcessEnv): Promise<StartResult> {
  const checked = overridesSchema.safeParse(opts.overrides ?? {});
  if (!checked.success) {
    const issue = checked.error.issues[0];
    // The policy's refusal names the field inside it (profileEquivalence.aliases.1.alias); other keys name the key.
    const named = issue?.path[0] === 'profileEquivalence' ? issue.path.join('.') : String(issue?.path[0] ?? '');
    throw new Error(`invalid configuration argument ${named}: ${issue?.message ?? 'invalid value'}`);
  }
  const overrides = checked.data;
  const state = await daemonState(paths.runDir, env);
  // A live daemon that refused our credential is never replaced by a second one.
  if (state.unauthorized && state.url) throw new DaemonUnauthorizedError(state.url);
  if (state.healthy && state.pid && state.url) {
    const info = readDaemonJson(paths.runDir) as DaemonInfo;
    // A refused change (a pending negotiated binding, a remote run) leaves the daemon's mode in force: report that mode
    // and the refusal, never the requested one (provider-profile-equivalence 3.5).
    let modeRefused: string | undefined;
    if (opts.mode) {
      const res = await fetch(`${state.url}/v1/runner`, { method: 'PUT', headers: { 'content-type': 'application/json', ...clientAuthHeaders('/v1/runner', env) }, body: JSON.stringify({ mode: opts.mode }), signal: AbortSignal.timeout(3000) });
      if (!res.ok) modeRefused = refusalOf(res.status, await res.json().catch(() => undefined));
    }
    const outcome = modeRefused === undefined ? await applyOverrides(state.url, overrides, env) : {
      applied: [], rejected: Object.keys(overrides).map(key => ({ key: key as OverridableKey, reason: modeRefused })),
    };
    // The probe is made in every case: confirmProfile is reported also when a mode was passed.
    const status = await health(state.url, undefined, env);
    const mode = modeRefused === undefined ? (opts.mode ?? modeOf(status)) : modeOf(status);
    return {
      ...info,
      runDir: paths.runDir,
      graphPath: paths.graphPath,
      started: false,
      ...(mode ? { mode } : {}),
      ...(modeRefused !== undefined ? { modeRefused } : {}),
      ...confirmProfileOf(status),
      ...configFields(await readConfig(state.url, env)),
      applied: outcome.applied,
      rejected: outcome.rejected,
    };
  }
  const remote = remoteDaemonUrl(env);
  if (remote) await refuseRemote(remote);
  const { command, args } = daemonCommand();
  const fd = openSync(paths.daemonLog, 'a');
  const modeArgs = opts.mode ? ['--mode', opts.mode] : opts.defaultMode ? ['--default-mode', opts.defaultMode] : [];
  // Independent of the mode: adopted by the daemon only when neither the store nor the file chose.
  const confirmArgs = opts.defaultConfirmProfile !== undefined ? ['--default-confirm-profile', opts.defaultConfirmProfile ? 'on' : 'off'] : [];
  // Values become `--set` flags the daemon stores before resolving; a null (clear) goes through the route once it is up.
  const setArgs: string[] = [];
  const clears: Record<string, null> = {};
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) continue;
    if (v === null) clears[k] = null;
    else setArgs.push('--set', `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
  }
  const child = spawn(command, [...args, '--repo', repo, ...modeArgs, ...confirmArgs, ...setArgs, ...(opts.awaitDestination ? ['--await-destination'] : [])], {
    cwd: repo,
    env: { ...env, ...opts.extraEnv },
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  if (!child.pid) throw new Error('daemon spawn returned no pid');
  writeFileSync(paths.daemonPid, `${child.pid}\n`, 'utf8');
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  while (Date.now() < deadline) {
    const info = readDaemonJson(paths.runDir);
    const status = info && info.pid === child.pid ? await health(info.url, undefined, env) : undefined;
    if (info && status) {
      const mode = modeOf(status) ?? opts.mode;
      const applied = Object.entries(overrides).filter(([, v]) => v !== undefined && v !== null).map(([k]) => k as OverridableKey);
      const cleared = Object.keys(clears).length ? await applyOverrides(info.url, clears as Overrides, env) : { applied: [] as OverridableKey[], rejected: [] as Array<{ key: OverridableKey; reason: string }> };
      return { ...info, runDir: paths.runDir, graphPath: paths.graphPath, started: true, ...(mode ? { mode } : {}), ...confirmProfileOf(status), ...configFields(await readConfig(info.url, env)), applied: [...applied, ...cleared.applied], rejected: cleared.rejected };
    }
    if (!pidAlive(child.pid)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  let tail = '';
  try {
    tail = readFileSync(paths.daemonLog, 'utf8').slice(-2000);
  } catch {
    /* ignore */
  }
  throw new Error(`daemon did not become healthy (pid ${child.pid}); log tail:\n${tail}`);
}

export interface StopOptions {
  repo?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  reap?: boolean;
  timeoutMs?: number;
}

/** Stop via the shutdown route, falling back to SIGTERM. Resolves when the process is gone. */
export async function stopDaemon(opts: StopOptions = {}): Promise<{ stopped: boolean; pid?: number }> {
  const env = opts.env ?? process.env;
  const repo = await resolveRepoPath({ repo: opts.repo, cwd: opts.cwd, env });
  const paths = runPaths(repo, env);
  const state = await daemonState(paths.runDir, env);
  if (!state.alive || !state.pid) return { stopped: false, pid: state.pid };
  if (state.healthy && state.url) {
    try {
      await fetch(`${state.url}/v1/shutdown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...clientAuthHeaders('/v1/shutdown', env) },
        body: JSON.stringify({ reap: Boolean(opts.reap) }),
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      /* fall through to signal */
    }
  }
  const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
  let signalled = false;
  while (Date.now() < deadline) {
    if (!pidAlive(state.pid)) return { stopped: true, pid: state.pid };
    if (!signalled && Date.now() > deadline - 10_000) {
      try {
        process.kill(state.pid, 'SIGTERM');
      } catch {
        /* gone */
      }
      signalled = true;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { stopped: !pidAlive(state.pid), pid: state.pid };
}

export interface RunListing {
  runDir: string;
  repo: string | undefined;
  pid?: number;
  url?: string;
  alive: boolean;
  healthy: boolean;
  digest?: Record<string, unknown>;
  /** For a run whose daemon is not alive: why it exited, or absent after a crash. */
  exit?: ExitRecord;
}

/**
 * Start the daemon again for a run directory that holds a store, when the last
 * exit was idle or a crash; refuse after an explicit stop or signal. Returns
 * undefined when there is nothing to revive (no store, or a daemon already
 * healthy). When `ORCH_URL` names a non-loopback host nothing is spawned:
 * a reachable remote daemon needs no revival, an unreachable one is reported
 * as such. See specs/operator-control "Revive on demand" and "Container mode".
 */
export async function reviveDaemon(opts: StartOptions = {}): Promise<StartResult | undefined> {
  const env = opts.env ?? process.env;
  const remote = remoteDaemonUrl(env);
  if (remote) {
    if (await health(remote, undefined, env)) return undefined;
    throw remoteUnreachable(remote);
  }
  const repo = await resolveRepoPath({ repo: opts.repo, cwd: opts.cwd, env });
  const paths = runPaths(repo, env);
  if (!existsSync(path.join(paths.runDir, 'store.sqlite'))) {
    // A Postgres run has no store file. One a daemon started from this run directory (it left daemon.json) is revived
    // like any local run; one never started here is remote and is not revived from here.
    // See specs/operator-control "Revive on demand" and specs/state-backend "Store selection".
    if (runStoreKind(paths.runDir, repo) !== 'postgres') return undefined;
    const pg = await daemonState(paths.runDir, env);
    if (pg.unauthorized && pg.url) throw new DaemonUnauthorizedError(pg.url);
    if (pg.healthy) return undefined;
    if (!readDaemonJson(paths.runDir)) throw remoteRunError(`for ${repo}`);
  }
  const state = await daemonState(paths.runDir, env);
  if (state.unauthorized && state.url) throw new DaemonUnauthorizedError(state.url);
  if (state.healthy) return undefined;
  if (state.exit && state.exit.reason !== 'idle') {
    const by = state.exit.by;
    const who = by?.attachment ? ` by attachment ${by.attachment}` : by?.remote ? ` by a client at ${by.remote}` : '';
    throw new Error(`the daemon for ${repo} was stopped at ${new Date(state.exit.at).toISOString()} (${describeExit(state.exit)}${who}); call start to run it again`);
  }
  return startDaemon(opts);
}

export async function listRuns(env: NodeJS.ProcessEnv = process.env): Promise<RunListing[]> {
  const root = path.join(orchHome(env), 'runs');
  let dirs: string[] = [];
  try {
    dirs = readdirSync(root);
  } catch {
    return [];
  }
  const out: RunListing[] = [];
  for (const d of dirs.sort()) {
    const runDir = path.join(root, d);
    const state = await daemonState(runDir, env);
    let digest: Record<string, unknown> | undefined;
    if (state.healthy && state.url) {
      const s = await health(state.url, undefined, env);
      if (s) digest = { finished: s['finished'], stalled: s['stalled'], paused: s['paused'], running: (s['byStatus'] as Record<string, string[]> | undefined)?.['running'] };
    }
    out.push({ runDir, repo: readRepoFile(runDir), pid: state.pid, url: state.url, alive: state.alive, healthy: state.healthy, digest, ...(state.exit ? { exit: state.exit } : {}) });
  }
  return out;
}

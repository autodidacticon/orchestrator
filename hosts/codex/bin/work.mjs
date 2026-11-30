#!/usr/bin/env node
// Work loop by runner kind: the pull-mode worker of the Codex and OpenCode hosts, the counterpart
// of the Claude Code work workflow. N loops in one process claim prepared launches of one kind
// over HTTP (workerId <runTag>-<n>, runner "codex" or "opencode"), run the agent CLI in the claimed
// worktree with the command a spawned launch gets (composeCodexCommand or composeOpenCodeCommand),
// post the summed usage after it exits, and claim again until the stop rule holds. A small adapter
// per kind (ADAPTERS) holds everything that differs. While the agent runs, a watcher ends its process
// group when the daemon has ended the launch or the agent has been silent past the silence limit.
// See specs/host-integration "Work loop by runner kind" and "Work loop ends a hung agent".
//
//   orchestrator-work [--runner codex|opencode] [--workers N] [--run-tag T] [--capacity C] [--url URL]
//                     [--repo DIR] [--idle-exit-ms MS] [--poll-ms MS] [--max-failures N] [--max-silence-ms MS]
//                     [--gap-after-ms MS] [--execution-profile FILE] [--bind-wait-ms MS] [--opencode-routes FILE]
//
// With an execution profile (--execution-profile FILE or ORCH_EXECUTION_PROFILE, a JSON file the operator writes for
// this worker environment; never derived from a chat model), each cycle reads POST /v1/claims/preview, stops on the
// worker-specific verdict, and sends a negotiated claim with a claim key kept per worker for the process lifetime. A
// pending binding (202) is repeated with bounded backoff, and a translated binding's warning is printed once before
// the agent starts. See openspec/changes/provider-profile-equivalence and docs/local-profile-negotiation.md.
//
// An OpenCode claim with a binding or an opencode.profile runs only on the route built from this worker's own route
// material (--opencode-routes FILE or ORCH_OPENCODE_ROUTES: endpoint policy bodies and model inputs) and execution-profile
// inventory, after `opencode debug config --pure` in the worktree, with the exact child environment, equals the route.
// Otherwise the launch is released before opencode starts. See docs/opencode-profile-adapter.md "Route material".
//
// Dependency-light: node built-ins plus the orchestrator package this file ships in, found the
// way bin/orchestrator.mjs finds it (a checkout, the host-local install, else npx at the pinned
// version). Start it from a shell; a background process outliving an agent turn is unverified.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync, realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const PACKAGE_NAME = '@autodidacticon/orchestrator';
export const RUNNER_KINDS = ['codex', 'opencode'];
const DEFAULT_RUNNER = 'codex';
const WAKE_KINDS = 'launch.claimable,launch.ended,launch.released';
/** The silence limit when neither --max-silence-ms nor the daemon names a positive one (or the claim has no health field): the daemon's default health.stuckFailAfterMs. */
export const DEFAULT_MAX_SILENCE_MS = 45 * 60_000;
/** Two notes of the loop's clock further apart than this are a sleep of this machine (--gap-after-ms; the daemon's health.gapAfterMs default). */
export const DEFAULT_GAP_AFTER_MS = 60_000;
/** How long an agent whose launch has reported may keep running (its last output carries the usage) before it is ended. */
export const REPORT_GRACE_MS = 30_000;
/** SIGTERM to SIGKILL. */
export const KILL_GRACE_MS = 5000;
/** The execution-profile protocol this loop speaks (EXECUTION_PROFILE_PROTOCOL in src/runner/equivalence.ts). */
export const EXECUTION_PROFILE_PROTOCOL = 1;
/** How long one cycle repeats a pending negotiated claim (202) at most, whatever its receipt's expiry says (--bind-wait-ms). */
export const DEFAULT_BIND_WAIT_MS = 120_000;
/** How many times a work loop reads GET /v1/status for a launch's ownership after its agent exits, and the first backoff between reads (doubling). */
export const OWNERSHIP_READS = 3;
export const OWNERSHIP_BACKOFF_MS = 250;
/** The longest pause between two repeats of a pending negotiated claim. */
export const BIND_BACKOFF_CAP_MS = 5000;
/** How long past a receipt's expiresAt a cycle still repeats: the daemon rolls an expired reservation back on its next tick. */
const BIND_EXPIRY_GRACE_MS = 5000;
const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * The package modules the loop needs for `kind`, from the first source that applies: (a) a checkout
 * or an installed package (hosts/codex sits two levels below the package root): the built dist, or
 * the TypeScript source when this process runs under the tsx loader; (b) the host-local install.
 * `runner` is the kind's module (src/runner/<kind>); `codex` names it too for a codex loop.
 * Undefined when neither has them; the caller then re-runs itself through npx.
 */
export function packageModules(kind = DEFAULT_RUNNER) {
  const roots = [];
  const root = path.resolve(hostDir, '..', '..');
  if (readJson(path.join(root, 'package.json'))?.name === PACKAGE_NAME) roots.push({ root, checkout: true });
  roots.push({ root: path.join(hostDir, 'node_modules', ...PACKAGE_NAME.split('/')), checkout: false });
  const underTsx = process.execArgv.some((a) => a.includes('tsx'));
  const named = (runner, cli) => ({ runner, cli, ...(kind === 'codex' ? { codex: runner } : {}) });
  for (const { root: r, checkout } of roots) {
    const ts = path.join(r, 'src', 'runner', `${kind}.ts`);
    if (checkout && underTsx && existsSync(ts)) return named(ts, path.join(r, 'src', 'operator', 'cli.ts'));
    const js = path.join(r, 'dist', 'src', 'runner', `${kind}.js`);
    if (existsSync(js)) return named(js, path.join(r, 'dist', 'src', 'operator', 'cli.js'));
    const loader = path.join(r, 'node_modules', 'tsx', 'dist', 'loader.mjs');
    if (checkout && existsSync(ts) && existsSync(loader)) return { reexec: ['--import', loader] };
  }
  return undefined;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(line) {
  process.stderr.write(`${new Date().toISOString()} orchestrator-work: ${line}\n`);
}

/** Parse and clamp the arguments; `workers` is clamped to `capacity` with a log line. */
export function parseWorkArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      runner: { type: 'string', default: DEFAULT_RUNNER },
      workers: { type: 'string', default: '1' },
      'run-tag': { type: 'string' },
      capacity: { type: 'string' },
      url: { type: 'string' },
      repo: { type: 'string' },
      'idle-exit-ms': { type: 'string', default: '120000' },
      'poll-ms': { type: 'string', default: '2000' },
      'max-failures': { type: 'string', default: '3' },
      'max-silence-ms': { type: 'string' },
      'gap-after-ms': { type: 'string', default: String(DEFAULT_GAP_AFTER_MS) },
      'execution-profile': { type: 'string' },
      'bind-wait-ms': { type: 'string', default: String(DEFAULT_BIND_WAIT_MS) },
      'opencode-routes': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  });
  if (!RUNNER_KINDS.includes(values.runner)) throw new Error(`--runner must be one of ${RUNNER_KINDS.join(', ')}; got ${values.runner}`);
  if (values['opencode-routes'] && values.runner !== 'opencode') throw new Error('--opencode-routes applies only to --runner opencode');
  const requested = Math.max(1, Math.min(16, Number.parseInt(values.workers, 10) || 1));
  const capacity = values.capacity === undefined ? undefined : Number.parseInt(values.capacity, 10);
  // A loop beyond the daemon's capacity would only poll for a slot that is never filled.
  const workers = Number.isInteger(capacity) && capacity > 0 && capacity < requested ? capacity : requested;
  if (workers !== requested) log(`workers clamped from ${requested} to the run's capacity ${workers}`);
  return {
    help: values.help === true,
    runner: values.runner,
    workers,
    runTag: values['run-tag'] || `${values.runner}-${process.pid.toString(36)}`,
    url: values.url,
    repo: values.repo,
    idleExitMs: Math.max(0, Number(values['idle-exit-ms']) || 0),
    pollMs: Math.max(100, Number(values['poll-ms']) || 2000),
    maxFailures: Math.max(1, Number.parseInt(values['max-failures'], 10) || 3),
    // Undefined: learnt from the claim, then from each status read (silenceLimitMs). 0 turns the silence limit off.
    maxSilenceMs: values['max-silence-ms'] === undefined ? undefined : Math.max(0, Number(values['max-silence-ms']) || 0),
    // A step of the loop's clock longer than this is a sleep and is left out of the silence. 0 turns the rule off.
    gapAfterMs: Math.max(0, Number(values['gap-after-ms']) || 0),
    // The operator's execution profile for this worker environment, by path; undefined keeps the legacy exact loop.
    executionProfileFile: values['execution-profile'] || process.env.ORCH_EXECUTION_PROFILE || undefined,
    bindWaitMs: Math.max(1000, Number(values['bind-wait-ms']) || DEFAULT_BIND_WAIT_MS),
    // The OpenCode route material of this worker environment, by path (PPE repair 7.1); a bound OpenCode claim needs it.
    openCodeRoutesFile: values.runner === 'opencode' ? values['opencode-routes'] || process.env.ORCH_OPENCODE_ROUTES || undefined : undefined,
  };
}

/**
 * The configured execution profile, parsed from the file's text and checked against the loop's kind: an object with
 * protocol EXECUTION_PROFILE_PROTOCOL, runner equal to `kind` and a nonempty inventory. The daemon validates the rest
 * (and computes the digest); this check only refuses at startup a file that could never negotiate for this loop.
 * Throws with a message naming the problem.
 */
export function loadExecutionProfile(text, kind) {
  let p;
  try {
    p = JSON.parse(text);
  } catch (err) {
    throw new Error(`the execution profile is not JSON: ${err?.message ?? err}`);
  }
  if (p === null || typeof p !== 'object' || Array.isArray(p)) throw new Error('the execution profile must be a JSON object');
  if (p.protocol !== EXECUTION_PROFILE_PROTOCOL) throw new Error(`the execution profile's protocol ${JSON.stringify(p.protocol)} is not ${EXECUTION_PROFILE_PROTOCOL}, the protocol this loop speaks`);
  if (p.runner !== kind) throw new Error(`the execution profile is for runner ${JSON.stringify(p.runner)}, but this loop runs ${kind}`);
  if (!Array.isArray(p.inventory) || p.inventory.length === 0) throw new Error('the execution profile lists no inventory entry');
  return p;
}

/** A fresh claim key: 32 random bytes, base64url (43 characters, inside the daemon's 16..256). Never logged. */
export function newClaimKey() {
  return randomBytes(32).toString('base64url');
}

/** The refusals of a negotiated claim after which a holder claims exactly: its held launch is an exact one. */
const HELD_EXACT_CODES = new Set(['workerHoldsLaunch', 'negotiationUnavailable', 'disallowedTarget']);

/**
 * What to claim after a preview (POST /v1/claims/preview), as `{ claim, taskId? }`:
 * - `negotiated` when the run can negotiate and the worker has its own pending binding or a negotiated candidate (no
 *   task named: the claim picks the oldest it can bind, which is the preview's order);
 * - `exact` with the task named when the only candidates are exact ones on the negotiated path (a `profilePolicy:
 *   exact` task on this runner, which an unnamed negotiated claim declines);
 * - `exact` without a task when the preview says to claim exactly (equivalence off, spawn/mixed, or a held launch)
 *   and something is claimable;
 * - `none` when there is nothing to claim.
 * Recovery comes first (PPE repair 7.2): the worker's own negotiated record (`recovery`, or a `pendingBinding`) is
 * claimed again with the negotiated claim and this process's claim key, whatever `claimWith` and `negotiation` say
 * now. The daemon answers its owner's repeat from the record before any run check, so a policy turned off, a mode
 * change or a narrowed allowedTargets never turns it into an exact claim (which a negotiated record refuses with
 * claimNotOwned).
 */
export function claimPlan(p) {
  const eligible = Array.isArray(p?.eligible) ? p.eligible : [];
  if (p?.recovery?.claim === 'negotiated' || p?.pendingBinding) return { claim: 'negotiated' };
  if (p?.claimWith === 'negotiated') {
    if (p.pendingBinding || eligible.some((e) => e.claim === 'negotiated')) return { claim: 'negotiated' };
    const exact = eligible.find((e) => e.claim === 'exact');
    return exact ? { claim: 'exact', taskId: exact.taskId } : { claim: 'none' };
  }
  // A held launch is handed back by the claim that made it: a negotiated one only to its own key, an exact one by an
  // exact claim (a negotiated request for it is refused with workerHoldsLaunch, and the loop then claims exactly).
  if (p?.held) return p.negotiation?.available ? { claim: 'negotiated', thenExact: true } : { claim: 'exact' };
  return eligible.length > 0 ? { claim: 'exact' } : { claim: 'none' };
}

/**
 * The pause before repeat `n` (0-based) of a pending negotiated claim: the receipt's `retryAfterMs` (at least 100ms),
 * doubled each repeat, never above `capMs`.
 */
export function bindBackoffMs(n, retryAfterMs, capMs = BIND_BACKOFF_CAP_MS) {
  const first = Math.max(100, Number.isFinite(Number(retryAfterMs)) ? Number(retryAfterMs) : 1000);
  return Math.min(capMs, first * 2 ** Math.min(n, 20));
}

/**
 * The time after which a cycle stops repeating a pending claim: `bindWaitMs` from `startedAt`, and no later than the
 * receipt's `expiresAt` plus a short grace (the daemon rolls an expired reservation back; the next cycle previews again).
 */
export function bindDeadline(startedAt, receipt, bindWaitMs) {
  const cap = startedAt + bindWaitMs;
  const exp = Number(receipt?.expiresAt);
  return Number.isFinite(exp) && exp > 0 ? Math.min(cap, exp + BIND_EXPIRY_GRACE_MS) : cap;
}

const profileText = (p) => (p ? `${p.runner ?? '?'}/${p.model ?? '?'}/${p.effort === null || p.effort === undefined ? 'no effort' : p.effort}` : '?');

/**
 * The single warning line for a translated binding (the claim's `binding`), or undefined for an exact binding or none:
 * the daemon's message with the warning id, the rule, the requested and the effective profile. A target without
 * adjustable effort reads "no effort", never the requested level.
 */
export function translationWarning(binding) {
  const w = binding?.warning;
  if (!w || binding.outcome === 'exact') return undefined;
  const l = w.effortLoss;
  const loss = l ? `; effort ${l.direction === 'omitted' ? `requested ${l.requested}; the target has no adjustable effort` : `${l.requested} -> ${l.effective} (${l.direction})`}` : '';
  const requested = binding.source ?? w.requested;
  const effective = binding.target ?? w.effective;
  return `WARNING profile translated (warning ${w.id}, rule ${w.ruleId ?? binding.ruleId ?? '?'}): requested ${profileText(requested)}, executing ${profileText(effective)}${loss}${w.message ? `: ${w.message}` : ''}`;
}

/**
 * The stop rule, read from GET /v1/status. A status that carries `workByKind.<kind>.verdict` (#192) is read through
 * that verdict alone (stopByWorkVerdict). Without it (an older daemon): the run finished or stalled; or nothing is claimable
 * for the kind, nothing is being prepared for it (`preparingByKind`: launches whose prepare command
 * runs and tasks waiting for a prepare retry; a status without the field counts as 0) and no launch
 * of it is live while questions or reviews wait on a human; or that
 * quiet has lasted `idleExitMs` (a run whose remaining work is for another kind, or not yet
 * prepared). A paused run is never quiet, and neither is one with a task awaiting the verifier
 * (`verifying`): its result can unlock dependents or send it back for another launch. A review is
 * a milestone in `awaitingReview`; the verifying tasks listed there wait on no human.
 */
export function stopVerdict(s, quietSinceMs, now, idleExitMs, kind = DEFAULT_RUNNER) {
  const verdict = s.workByKind?.[kind]?.verdict;
  if (typeof verdict === 'string') return stopByWorkVerdict(verdict, quietSinceMs, now, idleExitMs, kind);
  if (s.finished === true) return { stop: true, why: 'the run is finished' };
  if (s.stalled === true) return { stop: true, why: 'the run is stalled' };
  const claimable = Number(s.claimableByKind?.[kind] ?? 0);
  const preparing = Number(s.preparingByKind?.[kind] ?? 0);
  const live = (s.liveLaunches ?? []).some((l) => (l.runner ?? 'claude-code') === kind);
  const verifying = new Set(s.verifying ?? []);
  const quiet = claimable === 0 && preparing === 0 && !live && verifying.size === 0 && s.paused !== true;
  if (!quiet) return { stop: false, quiet: false };
  const reviews = (s.awaitingReview ?? []).filter((id) => !verifying.has(id));
  if ((s.openQuestions ?? []).length || reviews.length) return { stop: true, why: `nothing is claimable for ${kind} and the run waits on a human` };
  if (quietSinceMs !== undefined && now - quietSinceMs >= idleExitMs) return { stop: true, why: `nothing claimable for ${kind} for ${idleExitMs}ms` };
  return { stop: false, quiet: true };
}

/**
 * The stop rule from the daemon's work verdict for the kind (`workByKind.<kind>.verdict`, see specs/operator-control
 * "Work verdict"): finished, stalled and human stop; idle stops once quiet has lasted `idleExitMs`; claim, standby,
 * paused and a word this loop does not know keep it polling with the idle timer reset.
 * See specs/host-integration "Work loop by runner kind: stop rule".
 */
function stopByWorkVerdict(verdict, quietSinceMs, now, idleExitMs, kind) {
  switch (verdict) {
    case 'finished':
      return { stop: true, why: 'the run is finished' };
    case 'stalled':
      return { stop: true, why: 'the run is stalled' };
    case 'human':
      return { stop: true, why: `nothing is claimable for ${kind} and the run waits on a human` };
    case 'idle':
      if (quietSinceMs !== undefined && now - quietSinceMs >= idleExitMs) return { stop: true, why: `nothing claimable for ${kind} for ${idleExitMs}ms` };
      return { stop: false, quiet: true };
    default:
      return { stop: false, quiet: false };
  }
}

/**
 * The silence limit for one claimed launch, in this order: --max-silence-ms when given, never replaced (0 is off).
 * Else, when the claim carries no `health` field (a 0.5.1 daemon), DEFAULT_MAX_SILENCE_MS, and `status` is not read
 * for it. Else, with a `status` body (`statusBody`, from GET /v1/status), its `budgets.stuckFailAfterMs` when that is
 * a number: positive is the limit, 0 is DEFAULT_MAX_SILENCE_MS, so a hung agent whose lease the loop renews is still
 * bounded. A status body that holds no number there, or none at all, keeps `previous`. With neither status nor
 * previous (the claim), the claim's `health.stuckFailAfterMs` when positive, else DEFAULT_MAX_SILENCE_MS.
 * See specs/host-integration "Work loop silence limit".
 */
export function silenceLimitMs(optMs, claim, statusBody, previous) {
  if (optMs !== undefined) return optMs;
  if (claim?.health === undefined || claim?.health === null) return DEFAULT_MAX_SILENCE_MS;
  const positive = (v) => (v > 0 ? v : DEFAULT_MAX_SILENCE_MS);
  const fromStatus = statusBody?.budgets?.stuckFailAfterMs;
  if (typeof fromStatus === 'number' && Number.isFinite(fromStatus) && fromStatus >= 0) return positive(fromStatus);
  if (previous !== undefined) return previous;
  const fromClaim = Number(claim.health.stuckFailAfterMs);
  return Number.isFinite(fromClaim) ? positive(fromClaim) : DEFAULT_MAX_SILENCE_MS;
}

/**
 * Where the daemon has the claimed launch, from GET /v1/status: 'running' or 'waiting' while the worker
 * still holds it; 'reported' when its task submitted or is done; 'ended' otherwise (failed, stuck, lease
 * expired, cancelled, released, superseded by a relaunch).
 */
export function launchState(s, workerId, c) {
  const by = s.byStatus ?? {};
  if ((by.submitted ?? []).includes(c.taskId) || (by.done ?? []).includes(c.taskId)) return 'reported';
  const holds = (s.workers ?? []).some((w) => w.id === workerId && w.launchId === c.launchId);
  if (holds && (by.waiting ?? []).includes(c.taskId)) return 'waiting';
  if (holds && (by.running ?? []).includes(c.taskId)) return 'running';
  return 'ended';
}

/**
 * The watcher's verdict for one look: `{ why, hung }` to end the agent, or undefined. Silence is not
 * counted while the task waits on an answer (the agent is in a long-poll); the caller resets its clock then.
 */
export function watchVerdict(state, { now, lastOutputAt, reportedAt, maxSilenceMs, reportGraceMs = REPORT_GRACE_MS }) {
  if (state === 'ended') return { why: 'the daemon ended the launch', hung: true };
  if (state === 'reported') {
    return reportedAt !== undefined && now - reportedAt >= reportGraceMs ? { why: `the launch reported ${Math.round(reportGraceMs / 1000)}s ago and the agent has not exited`, hung: false } : undefined;
  }
  if (state === 'waiting') return undefined;
  if (maxSilenceMs > 0 && now - lastOutputAt >= maxSilenceMs) return { why: `no output for ${Math.round((now - lastOutputAt) / 1000)}s (limit ${maxSilenceMs}ms)`, hung: true };
  return undefined;
}

/**
 * The agent's silence clock, with explicit times so it is testable without real time. The silence is the time since the
 * last output (or the last look that found the task waiting), less any sleep of this machine. A sleep is found as a gap:
 * two consecutive notes of the clock more than `gapAfterMs` apart (a step exactly at the threshold is not a gap, and a
 * note earlier than the one before it is not one either). The gap's length is added to `lastOutputAt`, capped at the
 * note's time, so the time asleep is not silence. `gapAfterMs` 0 turns the rule off. The first note is the creation.
 * `note(now)` returns the milliseconds it left out of the silence (0 when the step was not a gap).
 * See specs/host-integration "Work loop silence leaves out a sleep".
 */
export function silenceClock({ now, gapAfterMs = DEFAULT_GAP_AFTER_MS }) {
  let lastOutputAt = now;
  let lastNote = now;
  return {
    get lastOutputAt() {
      return lastOutputAt;
    },
    output(t) {
      lastOutputAt = t;
    },
    waiting(t) {
      lastOutputAt = t;
    },
    note(t) {
      const step = t - lastNote;
      lastNote = t;
      if (!(gapAfterMs > 0) || step <= gapAfterMs) return 0;
      const before = lastOutputAt;
      lastOutputAt = Math.max(before, Math.min(t, before + step));
      return lastOutputAt - before;
    },
    /** The silence at `t`: never below 0 and never above the wall time since the last output. */
    silence(t) {
      return Math.max(0, t - lastOutputAt);
    },
  };
}

/** How often a running agent's silence clock is noted: every second, or a quarter of the gap threshold when shorter. */
export function noteEveryMs(gapAfterMs) {
  return Math.max(1, Math.min(1000, Math.floor(gapAfterMs / 4)));
}

/** The renewal interval from the claim: lease.renewEveryMs, else a third of leaseTtlMs; undefined from a daemon that states no lease. */
export function renewEveryMs(claim) {
  const every = Number(claim?.lease?.renewEveryMs);
  if (Number.isFinite(every) && every > 0) return every;
  const ttl = Number(claim?.leaseTtlMs);
  return Number.isFinite(ttl) && ttl > 0 ? Math.max(1, Math.floor(ttl / 3)) : undefined;
}

/**
 * Renew a claimed launch's lease every `renewEveryMs(claim)` while the agent process lives, with
 * POST /v1/launches/:id/renew and the launch token. The renewal is not a progress signal, so a silent
 * agent still goes stuck. Stops for good on 401, 404 (an older daemon) or 409 (the launch no longer
 * holds its task); a network failure is retried on the next beat. Returns `{ stop }`; the caller stops it
 * when the agent exits. See specs/host-integration "Work loop renews the lease".
 */
export function startRenewal(http, claim, log = () => {}) {
  const every = renewEveryMs(claim);
  if (!every) return { stop() {}, every: undefined };
  let stopped = false;
  let inflight = false;
  const timer = setInterval(async () => {
    if (stopped || inflight) return;
    inflight = true;
    try {
      const r = await http('POST', `/v1/launches/${encodeURIComponent(claim.launchId)}/renew`, {}, { authorization: `Bearer ${claim.token}` });
      if (!stopped && (r.status === 401 || r.status === 404 || r.status === 409)) {
        log(`${claim.taskId}: lease renewal stopped (${r.status} ${r.body?.reason ?? r.body?.error ?? ''})`);
        stop();
      }
    } catch (err) {
      log(`${claim.taskId}: lease renewal failed (${err}); retrying on the next beat`);
    } finally {
      inflight = false;
    }
  }, every);
  timer.unref?.();
  function stop() {
    stopped = true;
    clearInterval(timer);
  }
  return { stop, every };
}

/** End a detached child's process group: SIGTERM, then SIGKILL after `graceMs`, sent even if the shell has gone, for the agent it started. */
export function killGroup(child, graceMs = KILL_GRACE_MS) {
  const send = (sig) => {
    try {
      process.kill(-child.pid, sig);
    } catch {
      /* gone */
    }
  };
  send('SIGTERM');
  setTimeout(() => send('SIGKILL'), graceMs).unref();
}

/** The text fed to the agent on stdin: a short preamble (credentials, the 401 rule), then the brief. */
export function workerPreamble(c, workerId, kind = DEFAULT_RUNNER) {
  const pending = c.pending;
  const [who, tools] =
    kind === 'opencode'
      ? ['an OpenCode worker started by the orchestrator\'s work loop', 'the orchestrator MCP server\'s tools (orchestrator_heartbeat, orchestrator_report, orchestrator_block, orchestrator_inbox, orchestrator_log)']
      : ["a Codex worker started by the orchestrator's Codex work loop", "the orchestrator MCP server's tools (heartbeat, report, block, inbox, log)"];
  return [
    `You are ${who} (worker ${workerId}). You hold claimed launch ${c.launchId} for task ${c.taskId}; work only in ${c.worktree}.`,
    `Credentials: ${tools} already carry this launch's identity and token. Use them for every report and question; do not call the HTTP API from a command.`,
    'If any orchestrator tool returns 401, your launch has been revoked: stop immediately.',
    'Never write a fallback report file, whatever the brief says about one: this launch has no process the orchestrator watches, so the file is never read. If a tool call fails because the orchestrator cannot be reached, retry it.',
    ...(renewEveryMs(c)
      ? [
          `Lease: the claim states a lease of ${c.lease?.ttlMs ?? c.leaseTtlMs}ms. Call an orchestrator tool (heartbeat with a short progress text will do) at least every ${renewEveryMs(c)}ms, a third of the lease. Run any command expected to take longer than that in the background and call heartbeat while it runs. This loop keeps the lease alive while you run, but only your own calls and changes in the worktree count as progress: a long silence is still reported stuck.`,
        ]
      : []),
    ...(pending
      ? [`A question was asked earlier with seq ${pending.seq}${pending.answer !== undefined ? ` and the answer is: ${pending.answer}` : '; call block with that seq to collect the answer before continuing'}.`]
      : []),
    '',
    'The brief:',
    '',
  ].join('\n');
}

/**
 * The thread id of a codex session: the first `--json` event is `{"type":"thread.started","thread_id":...}`.
 * `codex exec resume <id>` resumes the session when it was not run with `--ephemeral`. See
 * hosts/codex/README.md "Workers in a Codex session".
 */
export function codexThreadId(text) {
  const m = /"type"\s*:\s*"thread\.started"\s*,\s*"thread_id"\s*:\s*"([^"]+)"/.exec(text);
  return m ? m[1] : undefined;
}

/**
 * The per-kind adapter: `block(claim)` is the claim's settings block (undefined from an older daemon);
 * `prepare(launch, block)` writes what the shim needs and returns the env additions for the CLI;
 * `compose(launch, block, promptFile)` is the shell command; `started(text, failure)` says whether a
 * turn began; `parseUsage` and `classifyFailure` read the combined output; codex's `session(text, block)`
 * is the line naming the session's thread id, once it is in the output. Built from the kind's module.
 */
export function makeAdapter(kind, mod, worker = {}) {
  if (kind === 'opencode') {
    const { composeOpenCodeCommand, enforceClaimedOpenCodeRoute, claimNeedsOpenCodeRoute, verifyOpenCodeRoute, parseOpenCodeUsage, classifyOpenCodeFailure } = mod;
    // PPE repair 7.1: the route each prepared launch was verified on, by launch id; compose refuses a bound launch without one.
    const routes = new Map();
    const facts = (oc) => ({ bound: oc.claimBound === true, ...(oc.claimRunner !== undefined ? { runner: oc.claimRunner } : {}), ...(oc.profile ? { profile: oc.profile } : {}) });
    return {
      kind,
      label: 'opencode run',
      // The block with what the route check needs of the claim: whether it is a negotiated binding, and its runner.
      block: (c) => c.opencode && { ...c.opencode, claimBound: Boolean(c.binding), claimRunner: c.binding?.target?.runner ?? c.runner },
      /**
       * The launch's environment additions. A claim with a binding or an `opencode.profile` runs only on the route built
       * from this worker's own route material and execution-profile inventory, after OpenCode's resolved configuration in
       * the worktree, with the exact child environment, was checked against it (enforceClaimedOpenCodeRoute). A refusal
       * throws OpenCodeRouteRefused; nothing has been started then.
       */
      async prepare(launch, oc) {
        // The MCP child inherits this environment, so the shim gets its identity from it; no env file.
        const retry = { ORCH_RETRY_WINDOW_MS: String(oc.retryWindowMs ?? 60_000) };
        routes.delete(launch.launchId);
        const done = await enforceClaimedOpenCodeRoute({
          claim: facts(oc),
          worker: { material: worker.material, inventory: worker.inventory },
          launch,
          settings: oc.settings,
          allowedTools: oc.allowedTools ?? [],
          maxWaitMs: oc.maxWaitMs,
          template: oc.settings.command,
          childEnv: (extra) => launchProcessEnv(oc, { ...retry, ...extra }),
          verify: verifyOpenCodeRoute,
          ...(worker.resolveConfig ? { resolveConfig: worker.resolveConfig } : {}),
        });
        if (done.route) routes.set(launch.launchId, done.route);
        return { ...retry, ...done.extra };
      },
      compose(launch, oc, brief) {
        const route = routes.get(launch.launchId);
        if (claimNeedsOpenCodeRoute(facts(oc)) && !route) throw new Error(`opencode launch ${launch.launchId}: a bound launch is composed only after its route was verified (prepare)`);
        return composeOpenCodeCommand(launch, { template: oc.settings.command, settings: oc.settings, brief, ...(route ? { route } : {}) });
      },
      // No JSONL event at all means opencode never began a session (exitBeforeTurn, startupContended).
      started: (_text, failure) => !failure || (failure.reason !== 'exitBeforeTurn' && failure.reason !== 'startupContended'),
      parseUsage: parseOpenCodeUsage,
      classifyFailure: classifyOpenCodeFailure,
    };
  }
  const { composeCodexCommand, writeCodexShimEnv, parseCodexUsage, classifyCodexFailure } = mod;
  return {
    kind,
    label: 'codex exec',
    block: (c) => c.codex,
    async prepare(launch, cx) {
      await writeCodexShimEnv(launch, cx.env ?? {}, cx.retryWindowMs ?? 60_000);
      return {};
    },
    compose: (launch, cx, brief) => composeCodexCommand(launch, { template: cx.settings.command, settings: cx.settings, maxWaitMs: cx.maxWaitMs, brief }),
    started: (text) => text.includes('"turn.started"'),
    session: (text, cx) => {
      const id = codexThreadId(text);
      return id && `codex session ${id} (${cx.settings?.ephemeral === false ? `kept: codex exec resume ${id}` : 'ephemeral: not kept'})`;
    },
    parseUsage: parseCodexUsage,
    classifyFailure: classifyCodexFailure,
  };
}

/**
 * The API credential this worker loop sends on a route: ORCH_WORKER_TOKEN on a worker route (src/agent/auth.ts
 * isWorkerRoute), and on GET /v1/status, which the daemon accepts with either token: the worker token when it is set,
 * so a stale or missing ORCH_OPERATOR_TOKEN cannot hide the loop's own launch from it (GH-244), else the operator
 * token. Every other route (the operator-only event stream) gets ORCH_OPERATOR_TOKEN. None when the variable is unset.
 */
export function authHeaders(route, env = process.env) {
  const p = String(route).split('?')[0];
  const worker = p === '/v1/claims' || p === '/v1/claims/preview' || /^\/v1\/launches\/[^/]+\/(release|usage)$/.test(p) || p.startsWith('/v1/verify/');
  const workerToken = (env.ORCH_WORKER_TOKEN ?? '').trim();
  const operatorToken = (env.ORCH_OPERATOR_TOKEN ?? '').trim();
  const token = worker ? workerToken : p === '/v1/status' ? workerToken || operatorToken : operatorToken;
  return token ? { authorization: `Bearer ${token}` } : {};
}

/**
 * Whether a 200 GET /v1/status body can say anything about ownership: an object with a `workers` array and a `byStatus`
 * object, each of whose running, waiting, submitted and done lists is an array when present (a missing one is empty). The client turns a body that is not JSON into
 * `{}`, and a body cut short or from something other than the daemon may lack these; such a body is no evidence that a
 * launch ended, and is read as an unreadable status (GH-244).
 */
export function usableStatus(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.workers)) return false;
  const by = body.byStatus;
  return Boolean(by) && typeof by === 'object' && !Array.isArray(by) && ['running', 'waiting', 'submitted', 'done'].every((k) => by[k] === undefined || Array.isArray(by[k]));
}

/**
 * The daemon's 409 answers to a release that mean the launch is no longer this claim's: it is not a live claimed launch
 * (ended, or never claimed), or its task's lease names another launch (superseded). See Orchestrator.release. Any other
 * 409 is no confirmation.
 */
export const RELEASE_GONE_REASON = /^launch \S+ is (not a live claimed launch|superseded; task is \w+)$/;

/**
 * Whether this worker still holds a claimed launch, from a GET /v1/status answer (or a thrown call, `status`
 * undefined): 'held' when the daemon lists the worker on that launch and the task is running or waiting, 'gone' when a
 * 200 status says otherwise, and 'unknown' when status could not be read (401, 5xx, the daemon unreachable). Unknown
 * is never read as gone: a credential or transport failure is not a loss of ownership (GH-244).
 */
export function ownershipOf(s, workerId, c) {
  if (!s || s.status !== 200 || !usableStatus(s.body)) return 'unknown';
  const holds = (s.body.workers ?? []).some((w) => w.id === workerId && w.launchId === c.launchId);
  const by = s.body.byStatus ?? {};
  return holds && ((by.running ?? []).includes(c.taskId) || (by.waiting ?? []).includes(c.taskId)) ? 'held' : 'gone';
}

export function makeClient(base, retryWindowMs = 60_000) {
  return async function http(method, route, body, headers = {}) {
    const deadline = Date.now() + retryWindowMs;
    let delay = 200;
    for (;;) {
      try {
        const res = await fetch(`${base}${route}`, {
          method,
          headers: { 'content-type': 'application/json', ...authHeaders(route), ...headers },
          body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
        });
        let json = {};
        try {
          json = await res.json();
        } catch {
          /* empty body */
        }
        return { status: res.status, body: json };
      } catch (err) {
        if (Date.now() + delay > deadline) throw err;
        await sleep(delay);
        delay = Math.min(delay * 2, 2000);
      }
    }
  };
}

/** The child environment: this process's minus every ORCH_* variable, then the launch's agent environment; an empty value removes a key. */
function agentProcessEnv(agentEnv) {
  const merged = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('ORCH_')) merged[k] = v;
  // Only the launch's own entries are overrides: an empty or undefined one removes the key, any other sets it. An
  // inherited variable whose value is empty is kept as it is (GH-242: GIT_CONFIG_COUNT/KEY_n paired with an empty
  // GIT_CONFIG_VALUE_n must survive; specs/agent-protocol: an omitted entry preserves the worker's own value).
  for (const [k, v] of Object.entries(agentEnv ?? {})) {
    if (v === '' || v === undefined) delete merged[k];
    else merged[k] = v;
  }
  return merged;
}

/** The exact environment a launch's agent runs with: the claim block's agent environment plus the launch's additions. The route check reads the resolved config with this, and the spawn uses it. */
export function launchProcessEnv(blk, extraEnv) {
  return agentProcessEnv({ ...blk.env, ...extraEnv });
}

/**
 * The OpenCode route material of this worker environment (--opencode-routes FILE or ORCH_OPENCODE_ROUTES): the endpoint
 * policy bodies and per-model adapter inputs, validated by the package's parseOpenCodeRouteMaterial. Throws naming the
 * problem. See docs/opencode-profile-adapter.md "Route material".
 */
export function loadOpenCodeRoutes(text, mod) {
  return mod.openCodeRouteMaterialFromText(text);
}

export async function runWork(opts, mods) {
  const kind = opts.runner ?? DEFAULT_RUNNER;
  const mod = await import(pathToFileURL(mods.runner ?? mods.codex).href);
  // The operator's profile for this worker environment (opts.executionProfile wins over the file, for embedding callers).
  const profile = opts.executionProfile ?? (opts.executionProfileFile ? loadExecutionProfile(await readFile(opts.executionProfileFile, 'utf8'), kind) : undefined);
  // PPE repair 7.1: the OpenCode route material (opts.openCodeRoutes wins over the file); a bound OpenCode claim runs only with it.
  const material = kind === 'opencode' ? (opts.openCodeRoutes ?? (opts.openCodeRoutesFile ? loadOpenCodeRoutes(await readFile(opts.openCodeRoutesFile, 'utf8'), mod) : undefined)) : undefined;
  if (kind === 'opencode' && profile && !material) log('warning: an execution profile without --opencode-routes (ORCH_OPENCODE_ROUTES): every claim bound to an OpenCode route is released before opencode starts');
  const adapter = makeAdapter(kind, mod, { material, inventory: profile?.inventory, ...(opts.resolveConfig ? { resolveConfig: opts.resolveConfig } : {}) });
  let base = opts.url ?? process.env.ORCH_URL;
  if (!base) {
    const { resolveUrl } = await import(pathToFileURL(mods.cli).href);
    base = await resolveUrl({ repo: opts.repo });
  }
  base = base.replace(/\/+$/, '');
  const http = makeClient(base);
  const active = new Map();
  let stopping = false;
  const outcomes = [];
  // One claim key per worker id for the life of this process: a repeat after a 202, a network failure or a lost answer
  // presents the same key, so the daemon hands the binding back to its owner. Never logged, never in a prompt.
  const claimKeys = new Map();
  const claimKeyOf = (workerId) => {
    if (!claimKeys.has(workerId)) claimKeys.set(workerId, newClaimKey());
    return claimKeys.get(workerId);
  };
  const warned = new Set();
  // Every launch id this process has spawned (or tried to): a claim that hands one back is never run again (GH-244).
  const executed = new Set();
  // The keep of the last release this process sent for a launch id: a repeated launch is released the same way again.
  const releasedKeep = new Map();
  // Set once a preview answered 404 (a daemon without the route): the loop then claims exactly, as before.
  let previewMissing = false;

  const onSignal = (sig) => {
    if (stopping) return;
    stopping = true;
    log(`${sig}: stopping; live ${kind} processes are terminated and their launches released with keep`);
    for (const { child } of active.values()) killGroup(child);
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => onSignal(sig));

  /**
   * Whether this worker still holds the launch: 'held', 'gone' or 'unknown' (ownershipOf). An unreadable status is
   * read again OWNERSHIP_READS times in all, with a short backoff, before the loop settles on 'unknown'.
   */
  async function ownership(workerId, c) {
    let last;
    for (let n = 0; n < OWNERSHIP_READS; n++) {
      if (n > 0) await sleep(OWNERSHIP_BACKOFF_MS * 2 ** (n - 1));
      let s;
      try {
        s = await http('GET', '/v1/status');
      } catch (err) {
        s = { status: 0, body: { error: String(err) } };
      }
      const own = ownershipOf(s, workerId, c);
      if (own !== 'unknown') return own;
      last = s;
    }
    log(`${workerId}: ${c.taskId} ownership of launch ${c.launchId.slice(0, 8)} cannot be confirmed: GET /v1/status -> ${last.status} ${last.body?.error ?? last.body?.reason ?? ''}`.trimEnd());
    return 'unknown';
  }

  /** Hand a launch back; the daemon's answer (`{ status, body }`; status 0 when the daemon could not be reached). Never throws. */
  async function release(c, reason, keep) {
    let r;
    try {
      releasedKeep.set(c.launchId, keep);
      r = await http('POST', `/v1/launches/${c.launchId}/release`, { reason, keep });
    } catch (err) {
      r = { status: 0, body: { reason: String(err) } };
    }
    log(`${c.taskId}: released (${reason}; keep ${keep}) -> ${r.status} ${r.body?.outcome ?? r.body?.reason ?? r.body?.error ?? ''}`);
    return r;
  }

  /** One claimed launch: compose, run, post usage, hand back what the agent did not report. 'started' | 'startFailed' | 'refused' | 'contended' | 'noReport' | 'hung' | 'unconfirmed' (neither status nor the release could confirm who holds it). Every result but 'started' counts toward --max-failures. */
  async function work(workerId, c) {
    // A claim is executed only by the kind it names: a bound negotiated launch names its target runner, which must be this loop's.
    const named = c.binding?.target?.runner ?? c.runner;
    if (named !== undefined && named !== kind) {
      await release(c, `the claim is for runner ${named}; this loop runs ${kind}`, true);
      return 'startFailed';
    }
    const blk = adapter.block(c);
    if (!blk) {
      await release(c, `the daemon sent no ${kind} settings with the claim (an older daemon)`, false);
      return 'startFailed';
    }
    // The translation warning, once per binding, before anything of the agent runs (pull-runner "Negotiation protocol compatibility").
    const warning = translationWarning(c.binding);
    if (warning && !warned.has(c.binding.warning.id)) {
      warned.add(c.binding.warning.id);
      log(`${workerId}: ${c.taskId} ${warning}`);
    }
    const orchDir = path.join(c.worktree, '.orchestrator');
    // A negotiated omission binding states effort null: the agent gets no effort at all, never a default.
    const launch = { worktree: c.worktree, launchId: c.launchId, taskId: c.taskId, token: c.token, model: c.model, effort: c.effort ?? undefined, checkCommand: c.brief?.checkCommand };
    let extraEnv;
    let cmd;
    const promptFile = path.join(orchDir, `${kind}-work-prompt.md`);
    try {
      extraEnv = await adapter.prepare(launch, blk);
      const brief = await readFile(c.briefPath ?? path.join(orchDir, 'brief.md'), 'utf8').catch(() => '');
      await writeFile(promptFile, workerPreamble(c, workerId, kind) + brief, 'utf8');
      cmd = adapter.compose(launch, blk, promptFile);
    } catch (err) {
      // Nothing of the agent has run (a bound route that cannot be enforced, a template that cannot carry it): fail closed.
      const why = err?.message ?? String(err);
      log(`${workerId}: ${c.taskId} refused before ${adapter.label} started: ${why}`);
      await release(c, `${kind} was not started: ${why}`, false);
      return 'refused';
    }
    const logFile = path.join(orchDir, `${kind}-work.log`);
    const out = createWriteStream(logFile, { flags: 'a' });
    let text = '';
    let spawnError;
    let terminated;
    let renewal;
    // Follows the daemon's health.stuckFailAfterMs from status at every look, unless --max-silence-ms pins it.
    let maxSilenceMs = silenceLimitMs(opts.maxSilenceMs, c);
    log(`${workerId}: ${c.taskId} (launch ${c.launchId.slice(0, 8)}) ${adapter.label} -m ${c.model ?? '(default)'}; log ${logFile}; silence limit ${maxSilenceMs ? `${maxSilenceMs}ms` : 'off'}`);
    const exit = await new Promise((resolve) => {
      let child;
      try {
        child = spawn('/bin/sh', ['-c', `${cmd}\n# orch-launch:${c.launchId}`], { cwd: c.worktree, env: launchProcessEnv(blk, extraEnv), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        spawnError = err;
        resolve({ code: null, signal: null });
        return;
      }
      active.set(workerId, { child, launchId: c.launchId });
      // The agent cannot call while one long command runs, so this loop keeps the lease while the process lives.
      renewal = startRenewal(http, c, log);
      let closed = false;
      // The silence clock leaves a sleep of this machine out of the silence. It is noted by its own short timer, not between
      // two looks of the watcher: a look can take over a minute while awake (the client retries for up to 60s).
      const gapAfterMs = opts.gapAfterMs ?? DEFAULT_GAP_AFTER_MS;
      const clock = silenceClock({ now: Date.now(), gapAfterMs });
      const note = (now) => {
        const left = clock.note(now);
        if (left > 0) log(`${workerId}: ${c.taskId} a clock gap (this machine was asleep): ${left}ms left out of the agent's silence`);
      };
      const noter = gapAfterMs > 0 ? setInterval(() => note(Date.now()), noteEveryMs(gapAfterMs)) : undefined;
      noter?.unref?.();
      let reportedAt;
      let sessionNamed = false;
      const take = (chunk) => {
        clock.output(Date.now());
        text += chunk.toString('utf8');
        // Once per launch, before the trim below can drop the first event.
        if (!sessionNamed && adapter.session && text.length < 65536) {
          const line = adapter.session(text, blk);
          if (line) {
            sessionNamed = true;
            log(`${workerId}: ${c.taskId} ${line}`);
          }
        }
        if (text.length > 1024 * 1024) text = text.slice(text.length - 512 * 1024);
        out.write(chunk);
      };
      child.stdout.on('data', take);
      child.stderr.on('data', take);
      child.on('error', (err) => {
        spawnError = err;
      });
      // Renewal follows the agent process itself: it stops at `exit`, not at `close`, which waits for every holder of
      // the output pipes; a grandchild that keeps stdout open must not keep the lease alive. While the watcher is ending
      // the process group the loop holds the launch until the group is gone and then releases it, so renewal goes on
      // until `close` there. See specs/host-integration "Work loop renews the lease".
      child.on('exit', () => {
        if (!terminated) renewal?.stop();
      });
      child.on('close', (code, signal) => {
        closed = true;
        if (noter) clearInterval(noter);
        renewal?.stop();
        resolve({ code, signal });
      });
      // The watcher: an agent that hangs (a provider stream error, a turn that never ends) is ended here, not waited on.
      void (async () => {
        while (!closed && !terminated && !stopping) {
          await sleep(opts.pollMs);
          if (closed || stopping) return;
          let state;
          try {
            const s = await http('GET', '/v1/status');
            // A 200 whose body is unusable is no evidence the launch ended: only the silence limit applies, as when unreachable.
            state = s.status === 200 && usableStatus(s.body) ? launchState(s.body, workerId, c) : 'running';
            // An answer that is not 200 keeps the limit the loop had.
            if (s.status === 200 && usableStatus(s.body)) {
              const limit = silenceLimitMs(opts.maxSilenceMs, c, s.body, maxSilenceMs);
              if (limit !== maxSilenceMs) log(`${workerId}: ${c.taskId} silence limit ${maxSilenceMs}ms -> ${limit}ms (the daemon's health.stuckFailAfterMs)`);
              maxSilenceMs = limit;
            }
          } catch {
            state = 'running'; // the daemon is unreachable: only the silence limit applies
          }
          const now = Date.now();
          // After a wake this look can run before the timer fires, so the clock is noted before every verdict.
          note(now);
          if (state === 'waiting') clock.waiting(now);
          if (state === 'reported') reportedAt ??= now;
          const v = watchVerdict(state, { now, lastOutputAt: clock.lastOutputAt, reportedAt, maxSilenceMs });
          if (v && !closed) {
            terminated = v;
            log(`${workerId}: ${c.taskId} ending ${kind} (process group ${child.pid}): ${v.why}`);
            killGroup(child);
          }
        }
      })();
    });
    renewal?.stop();
    active.delete(workerId);
    await new Promise((r) => out.end(r));

    const usage = adapter.parseUsage(text);
    if (usage?.tokens) {
      // opencode reports a cost per step; codex reports none, and the daemon prices the tokens.
      const cost = typeof usage.costUsd === 'number' && usage.costUsd > 0 ? { costUsd: usage.costUsd } : {};
      try {
        const r = await http('POST', `/v1/launches/${c.launchId}/usage`, { workerId, usage: { tokens: usage.tokens, ...(c.model ? { model: c.model } : {}), ...cost } });
        if (r.status !== 200) log(`${c.taskId}: usage post -> ${r.status} ${r.body.reason ?? r.body.error ?? ''}`);
      } catch (err) {
        log(`${c.taskId}: usage post failed: ${err}`);
      }
    }
    const failure = spawnError ? { reason: 'exitBeforeTurn', detail: String(spawnError) } : adapter.classifyFailure(text);
    const startFailed = Boolean(spawnError) || exit.code === 127 || !adapter.started(text, failure);
    const own = await ownership(workerId, c);
    log(`${workerId}: ${c.taskId} ${kind} exited (code ${exit.code}${exit.signal ? `, ${exit.signal}` : ''})${terminated ? ` terminated: ${terminated.why}` : failure ? ` ${failure.reason}${failure.detail ? `: ${failure.detail}` : ''}` : ''}${own === 'held' ? '; no report' : own === 'unknown' ? '; ownership unknown' : ''}`);
    // A launch held or of unknown ownership is released; for an unknown one the release's answer is the confirmation:
    // 200 means this loop still held it (the held outcome), 409 that the daemon no longer has it live as a claim (gone),
    // anything else (a refused worker token, an unreachable daemon) leaves it 'unconfirmed', a failed outcome. GH-244.
    const settle = async (reason, keep, heldResult, goneResult) => {
      const r = await release(c, reason, keep);
      if (own === 'held' || r.status === 200) return heldResult;
      // Only the daemon's own not-held answers confirm the launch is gone; another 409 (a proxy, a different refusal) does not.
      if (r.status === 409 && RELEASE_GONE_REASON.test(String(r.body?.reason ?? ''))) return goneResult;
      log(`${workerId}: ${c.taskId} launch ${c.launchId.slice(0, 8)} is unconfirmed: neither status nor the release could confirm who holds it; counted as a failure`);
      return 'unconfirmed';
    };
    if (terminated && !stopping) {
      // Ended by the watcher, not a start failure, whatever the output says. The daemon's own verdict (failed, stuck, lease
      // expired) stands; a launch still held was silent past the limit and is handed back as an agent failure, without keep.
      const result = terminated.hung ? 'hung' : 'started';
      if (own === 'gone') return result;
      return settle(`${kind} was terminated by the work loop: ${terminated.why}`, false, result, result);
    }
    if (own === 'gone') return 'started';
    if (stopping) return settle(`the ${kind} work loop was stopped`, true, 'started', 'started');
    if (startFailed) {
      // Nothing ran: hand the launch back with whatever is on the branch so the next claim starts from it.
      // A startupContended death (another opencode held the shared database) is released the same way, for a relaunch at no cost.
      return settle(`${kind} failed to start${failure ? `: ${failure.reason}${failure.detail ? ` (${failure.detail})` : ''}` : ''}`, true, failure?.reason === 'startupContended' ? 'contended' : 'startFailed', 'started');
    }
    return settle(`${kind} exited without a report${failure ? `: ${failure.reason}` : ''}`, false, 'noReport', 'started');
  }

  async function loop(n) {
    const workerId = `${opts.runTag}-${n}`;
    // Stagger the loops' first claims, so that agents sharing one data directory do not all start in the same instant.
    if (n > 1) await sleep((n - 1) * 300);
    let errors = 0;
    while (!stopping) {
      try {
        if ((await cycle(workerId)) === 'stop') break;
        errors = 0;
      } catch (err) {
        // The daemon was unreachable for a whole retry window (each call retries for a minute): try again, up to ten windows.
        if (++errors >= 10) {
          log(`${workerId}: the daemon has been unreachable for ${errors} retry windows; this loop stops: ${err}`);
          break;
        }
        log(`${workerId}: ${err}; retrying`);
        await sleep(2000);
      }
    }
  }

  const loopState = new Map();
  /** One claim attempt: work a claimed launch, or read status and wait. 'stop' when the loop should end. */
  async function cycle(workerId) {
    const st = loopState.get(workerId) ?? { failures: 0, quietSince: undefined };
    loopState.set(workerId, st);
    if (profile && !previewMissing) return profileCycle(workerId, st);
    const c = await http('POST', '/v1/claims', { workerId, access: 'local', runner: kind });
    if (c.status === 200) return afterClaim(workerId, st, c.body);
    if (c.status === 400 || c.status === 401) {
      // A malformed claim or a refused worker token (ORCH_WORKER_TOKEN): neither changes by waiting.
      log(`${workerId}: claim -> ${c.status} ${c.body?.error ?? c.body?.reason ?? ''}; this loop stops`.trimEnd());
      return 'stop';
    }
    if (c.status !== 404 && c.status !== 409) log(`${workerId}: claim -> ${c.status} ${JSON.stringify(c.body).slice(0, 200)}`);
    const s = await http('GET', '/v1/status');
    if (s.status === 200) {
      const now = Date.now();
      const v = stopVerdict(s.body, st.quietSince, now, opts.idleExitMs, kind);
      if (v.stop) {
        log(`${workerId}: stops: ${v.why}`);
        return 'stop';
      }
      st.quietSince = v.quiet ? (st.quietSince ?? now) : undefined;
      await waitForWork(s.body.latestSeq);
    } else {
      statusUnreadable(workerId, s);
      await sleep(opts.pollMs);
    }
    await sleep(250);
    return 'continue';
  }

  const unreadableLogged = new Set();
  /** Logged once per worker: status could not be read while idle, so the loop waits a poll interval between claims. */
  function statusUnreadable(workerId, s) {
    if (unreadableLogged.has(workerId)) return;
    unreadableLogged.add(workerId);
    log(`${workerId}: GET /v1/status -> ${s.status} ${s.body?.error ?? s.body?.reason ?? ''}; no stop rule while it is unreadable, claiming every ${opts.pollMs}ms`.replace(/ +;/, ';'));
  }

  let eventsUnavailable = false;
  /**
   * Long-poll for a newly parked or ended launch, so a new launch is claimed promptly. The event stream is an operator
   * route: without a valid ORCH_OPERATOR_TOKEN (auth on) it answers 401, and the loop then waits a plain poll interval
   * instead, logged once, never a tight loop (GH-244).
   */
  async function waitForWork(latestSeq) {
    if (!eventsUnavailable) {
      // Only those kinds wake the poll: every claim appends operator.claim, and idle loops would wake each other.
      // latestSeq is the durable sequence number, so the cursor names no event a crash could give to another. See specs/state-backend "Durable cursor in the status".
      const r = await http('GET', `/v1/events?after=${Number(latestSeq ?? 0)}&limit=1&kinds=${WAKE_KINDS}&wait=${opts.pollMs}`);
      if (r.status === 200) return;
      if (r.status === 401 || r.status === 403) {
        eventsUnavailable = true;
        log(`the event stream answered ${r.status} (an operator route; ORCH_OPERATOR_TOKEN is missing or not accepted); idle loops wait ${opts.pollMs}ms between claims instead`);
      }
    }
    await sleep(opts.pollMs);
  }

  /** A claim answered 200: work it, and count a launch that ended without the agent running or reporting. */
  async function afterClaim(workerId, st, body) {
    st.quietSince = undefined;
    let result;
    if (executed.has(body.launchId)) {
      // The daemon handed back a launch this process already ran: its end was never confirmed (an unreadable status, a
      // release that did not land). It is not run again; it is released as this loop last released it
      // (with keep when it never was), and counted as a failure (GH-244).
      log(`${workerId}: ${body.taskId} launch ${body.launchId.slice(0, 8)} was already run by this loop; not running it again`);
      await release(body, `the ${kind} work loop already ran launch ${body.launchId} and could not confirm its end`, releasedKeep.get(body.launchId) ?? true);
      result = 'repeated';
    } else {
      executed.add(body.launchId);
      result = await work(workerId, body);
    }
    outcomes.push({ worker: workerId, taskId: body.taskId, launchId: body.launchId, result, ...(body.binding ? { bindingId: body.binding.bindingId, outcome: body.binding.outcome } : {}) });
    // A contended start still counts, so a database that stays locked cannot spin the loop forever.
    st.failures = result === 'started' ? 0 : st.failures + 1;
    if (st.failures >= opts.maxFailures) {
      log(`${workerId}: ${st.failures} launches in a row ended without ${kind} running or reporting; this loop stops`);
      return 'stop';
    }
    // Back off a little after a contended start so the other agent's startup can finish.
    if (result === 'contended') await sleep(500 + Math.floor(Math.random() * 1000));
    // And after a launch whose end could not be confirmed, so a daemon that cannot be read is not claimed from at once.
    if (result === 'unconfirmed' || result === 'repeated') await sleep(opts.pollMs);
    return 'continue';
  }

  /**
   * A negotiated claim: the configured profile and this worker's claim key, with the revisions the preview saw. A 202
   * (the binding is being prepared) is repeated with the identical body after the receipt's retryAfterMs, doubling to
   * BIND_BACKOFF_CAP_MS, until it answers otherwise or bindDeadline passes. Returns the last answer, or `{ status: 0 }`
   * when the wait ended (deadline or stop) with the binding still pending; the next cycle previews again and repeats it.
   */
  async function negotiate(workerId, pv) {
    const body = {
      workerId,
      access: 'local',
      runner: kind,
      executionProfile: profile,
      claimKey: claimKeyOf(workerId),
      ...(typeof pv.graphRev === 'string' ? { graphRev: pv.graphRev } : {}),
      ...(typeof pv.policyDigest === 'string' ? { policyDigest: pv.policyDigest } : {}),
    };
    let r = await http('POST', '/v1/claims', body);
    if (r.status !== 202) return r;
    const startedAt = Date.now();
    const deadline = bindDeadline(startedAt, r.body, opts.bindWaitMs);
    log(`${workerId}: ${r.body.taskId} binding ${r.body.bindingId} is being prepared; repeating the claim with backoff`);
    for (let n = 0; !stopping; n++) {
      const wait = bindBackoffMs(n, r.body.retryAfterMs);
      if (Date.now() + wait > deadline) {
        log(`${workerId}: ${r.body.taskId} binding ${r.body.bindingId} still pending after ${Date.now() - startedAt}ms; previewing again`);
        return { status: 0, body: r.body };
      }
      await sleep(wait);
      if (stopping) break;
      r = await http('POST', '/v1/claims', body);
      if (r.status !== 202) return r;
    }
    return { status: 0, body: r.body };
  }

  /**
   * One cycle of a loop with an execution profile: read this worker's preview, claim what it offers (negotiated or
   * exact), and otherwise stop or wait on the worker-specific verdict, never on workByKind. A daemon without the
   * preview route (404) turns the loop back to the legacy exact cycle. A refused profile stops the loop: retrying the
   * same file cannot succeed.
   */
  async function profileCycle(workerId, st) {
    const pv = await http('POST', '/v1/claims/preview', { workerId, access: 'local', runner: kind, executionProfile: profile });
    if (pv.status === 404) {
      previewMissing = true;
      log(`${workerId}: the daemon has no claims preview (an older daemon); claiming exactly without the execution profile`);
      return 'continue';
    }
    if (pv.status >= 400 && pv.status < 500) {
      log(`${workerId}: the daemon refused this loop's execution profile: ${pv.status} ${pv.body.code ?? ''} ${pv.body.error ?? pv.body.reason ?? ''}; this loop stops`);
      return 'stop';
    }
    if (pv.status === 200) {
      const plan = claimPlan(pv.body);
      let r;
      if (plan.claim === 'negotiated') {
        r = await negotiate(workerId, pv.body);
        if (r.status === 200) return afterClaim(workerId, st, r.body);
        const code = r.body?.code;
        // A held exact launch is handed back by the exact claim below, whatever the negotiation checks now refuse.
        const toExact = plan.thenExact && r.status === 409 && HELD_EXACT_CODES.has(code);
        if (!toExact && (r.status === 400 || code === 'disallowedTarget' || code === 'profileChanged')) {
          log(`${workerId}: negotiated claim -> ${r.status} ${code ?? ''} ${r.body?.error ?? ''}; this loop stops`);
          return 'stop';
        }
        if (r.status !== 0 && r.status !== 404) log(`${workerId}: negotiated claim -> ${r.status} ${code ?? ''} ${r.body?.error ?? ''}`.trimEnd());
        if (r.status === 0) return 'continue';
      }
      if (plan.claim === 'exact' || (plan.thenExact && r?.status === 409 && HELD_EXACT_CODES.has(r?.body?.code))) {
        r = await http('POST', '/v1/claims', { workerId, access: 'local', runner: kind, ...(plan.taskId ? { taskId: plan.taskId } : {}) });
        if (r.status === 200) return afterClaim(workerId, st, r.body);
        if (r.status !== 404 && r.status !== 409) log(`${workerId}: claim -> ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
      }
      const now = Date.now();
      const verdict = typeof pv.body.verdict === 'string' ? pv.body.verdict : undefined;
      const v = stopByWorkVerdict(verdict, st.quietSince, now, opts.idleExitMs, kind);
      if (v.stop) {
        log(`${workerId}: stops: ${v.why} (this worker's preview verdict)`);
        return 'stop';
      }
      st.quietSince = v.quiet ? (st.quietSince ?? now) : undefined;
    } else {
      log(`${workerId}: preview -> ${pv.status}; retrying`);
    }
    const s = await http('GET', '/v1/status');
    if (s.status === 200) await waitForWork(s.body.latestSeq);
    else {
      statusUnreadable(workerId, s);
      await sleep(opts.pollMs);
    }
    await sleep(250);
    return 'continue';
  }

  log(
    `${opts.workers} ${kind} loop(s) as ${opts.runTag}-1..${opts.workers} against ${base}${profile ? `; execution profile ${kind} with ${profile.inventory.length} inventory entr${profile.inventory.length === 1 ? 'y' : 'ies'} (${profile.inventory.map((e) => e.model).join(', ')}): stop rule from the claims preview` : ''}`,
  );
  await Promise.all(Array.from({ length: opts.workers }, (_, i) => loop(i + 1)));
  return { runTag: opts.runTag, runner: kind, workers: opts.workers, outcomes };
}

const USAGE = `usage: orchestrator-work [--runner <codex|opencode>] [--workers N] [--run-tag T] [--capacity C]
                         [--url URL] [--repo DIR] [--idle-exit-ms MS] [--poll-ms MS] [--max-failures N]
                         [--max-silence-ms MS] [--gap-after-ms MS] [--execution-profile FILE]
                         [--bind-wait-ms MS] [--opencode-routes FILE]
Claims launches of one runner kind from the orchestrator daemon and runs the agent CLI for each:
codex exec for --runner codex (the default), opencode run for --runner opencode. The daemon is
found by --url, ORCH_URL, or the run directory of --repo (default: the current directory).
The agent's process group is ended when the daemon ends its launch, or when the agent writes no
output for the silence limit. --max-silence-ms MS fixes it (0 is off). Without it the limit follows
the daemon's health.stuckFailAfterMs: the claim's value first, then budgets.stuckFailAfterMs from
status at every poll; 0 there, or a claim with no health field, means 45 minutes.
A step of the loop's own clock longer than --gap-after-ms (default 60000; 0 is off) is a sleep of
this machine, and is left out of the agent's silence.
--execution-profile FILE (or ORCH_EXECUTION_PROFILE) names a JSON execution profile (protocol 1, runner
equal to --runner, the models this worker environment runs) for profile negotiation in a pull run with
runner.profileEquivalence on. The loop then reads POST /v1/claims/preview each cycle, stops on that
worker-specific verdict, claims translated work with a claim key kept for the process lifetime, repeats
a pending (202) claim with backoff for at most --bind-wait-ms (default 120000), and prints one WARNING
line per translated binding before the agent starts. Without it the loop claims exactly, as before.
--opencode-routes FILE (or ORCH_OPENCODE_ROUTES; --runner opencode only) names this worker's OpenCode route
material: the endpoint policy bodies and per-model adapter inputs of the routes its execution profile lists.
A claim bound to an OpenCode route runs only when the route built from it matches the binding and OpenCode's
resolved configuration (opencode debug config --pure) equals it; otherwise it is released before opencode starts.\n`;

async function main() {
  let opts;
  try {
    opts = parseWorkArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`orchestrator-work: ${err?.message ?? err}\n${USAGE}`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (opts.executionProfileFile) {
    try {
      loadExecutionProfile(readFileSync(opts.executionProfileFile, 'utf8'), opts.runner);
    } catch (err) {
      process.stderr.write(`orchestrator-work: --execution-profile ${opts.executionProfileFile}: ${err?.message ?? err}\n`);
      process.exit(2);
    }
  }
  const mods = packageModules(opts.runner);
  if (!mods || mods.reexec) {
    // No package modules beside this file: run the same executable from the pinned package, or this file under tsx.
    const version = readJson(path.join(hostDir, 'package.json'))?.dependencies?.[PACKAGE_NAME] ?? 'latest';
    const [command, args] = mods?.reexec
      ? [process.execPath, [...mods.reexec, fileURLToPath(import.meta.url), ...process.argv.slice(2)]]
      : ['npx', ['--yes', `--package=${PACKAGE_NAME}@${version}`, 'orchestrator-work', ...process.argv.slice(2)]];
    const child = spawn(command, args, { stdio: 'inherit' });
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => child.kill(sig));
    child.on('exit', (code) => process.exit(code ?? 1));
    return;
  }
  const result = await runWork(opts, mods);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

// Entry guard through any symlink or alias path (npm bins, /var vs /private/var on macOS).
function isEntrypoint() {
  if (!process.argv[1]) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(path.resolve(process.argv[1])) === real(fileURLToPath(import.meta.url));
}

if (isEntrypoint()) {
  main().catch((err) => {
    log(`error: ${err?.stack ?? err}`);
    process.exit(1);
  });
}

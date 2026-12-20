/**
 * Agent-call validation and durable shim readiness tracking for `Orchestrator`.
 * See specs/agent-protocol "Shim readiness announcement" and specs/worker-runners "Unannounced shim startup classification".
 */
import type { RunnerFailure } from '../runner/runner.js';
import { resolveShimStartupFailure } from '../runner/shim-command.js';
import { accessOf, type Launch, type Store } from '../state/store.js';
import { FINGERPRINT_PATTERN } from '../workspace/workspace.js';
import type { AgentOp, ApiResponse } from './orchestrator.js';

/**
 * A 400 naming the field when an agent call's integer field is present and not a safe non-negative integer; undefined
 * otherwise. Checked before the call writes anything. See specs/agent-protocol "Integer fields".
 */
export function agentIntegerError(body: Record<string, unknown>): ApiResponse | undefined {
  const s = body['seq'];
  if (s === undefined) return undefined;
  if (typeof s === 'number' && Number.isSafeInteger(s) && s >= 0) return undefined;
  return { status: 400, body: { error: `seq must be a non-negative safe integer, got ${typeof s === 'number' ? String(s) : typeof s}`, field: 'seq' } };
}

/**
 * A 400 naming `fingerprint` when a remote launch's heartbeat carries one that is not `<full hex sha>:<hex hash>`;
 * undefined otherwise. Checked before the call writes anything. See specs/health-monitoring "Progress signals".
 */
export function heartbeatFingerprintError(body: Record<string, unknown>): ApiResponse | undefined {
  const fp = body['fingerprint'];
  if (fp === undefined || (typeof fp === 'string' && FINGERPRINT_PATTERN.test(fp))) return undefined;
  return { status: 400, body: { error: 'fingerprint must be a full hex head sha, a colon and a hex hash', field: 'fingerprint' } };
}

/**
 * Record `shimReadyAt` idempotently on `launch` without renewing its lease or touching stuck/progress timers.
 * See specs/agent-protocol "Shim readiness announcement".
 */
export function announceLaunchShimReady(store: Store, launch: Launch, now: number): ApiResponse {
  const cur = store.getLaunch(launch.launchId) ?? launch;
  if (cur.shimReadyAt !== undefined) {
    return { status: 200, body: { ok: true, recorded: false, shimReadyAt: cur.shimReadyAt } };
  }
  store.transaction(() => {
    store.updateLaunch(cur.launchId, { shimReadyAt: now });
    store.appendEvent({ kind: 'launch.shimReady', taskId: cur.taskId, launchId: cur.launchId, payload: {} }, now);
  });
  return { status: 200, body: { ok: true, recorded: true, shimReadyAt: now } };
}

/**
 * Record first agent/shim contact on `launch`, ignoring `orchestrator-worker`'s background clone-fingerprint heartbeats.
 */
export function noteShimContact(store: Store, launch: Launch, op: AgentOp, body: Record<string, unknown>, fromShim: boolean, now: number): void {
  const cur = store.getLaunch(launch.launchId) ?? launch;
  if (cur.shimContactedAt !== undefined) return;
  if (op === 'heartbeat' && !fromShim && accessOf(cur) === 'remote' && body['progress'] === undefined) return;
  store.updateLaunch(cur.launchId, { shimContactedAt: now });
}

/**
 * Combine the runner's log diagnosis with the launch's durable readiness state when a spawned launch exits without a report.
 */
export function diagnoseLaunchExit(store: Store, launch: Launch, failure: RunnerFailure | undefined): RunnerFailure | undefined {
  const cur = store.getLaunch(launch.launchId) ?? launch;
  const reported =
    cur.reportedAt !== undefined ||
    store.getReport(cur.launchId) !== undefined ||
    store.listEvents({ kind: 'agent.report', launchId: cur.launchId, limit: 1 }).length > 0;
  return resolveShimStartupFailure(failure, {
    reported,
    native: Boolean(cur.worker?.native),
    shimAnnounces: Boolean(cur.shimAnnounces),
    shimReady: cur.shimReadyAt !== undefined,
    shimContacted: cur.shimContactedAt !== undefined,
  });
}

/** The optional `shimReady` / `shimContacted` fields `status.workers[]` exposes for non-native claimed launches. */
export function workerShimFields(launch: Launch): { shimReady?: boolean; shimContacted?: boolean } {
  if (launch.worker?.native) return {};
  return {
    shimReady: launch.shimReadyAt !== undefined,
    shimContacted: launch.shimContactedAt !== undefined,
  };
}

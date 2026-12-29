/**
 * The MCP shim as every runner starts it: the entrypoint, the variables that
 * identify the launch to it, and the readiness-announcement classifier. The shim
 * reads its identity only from its own environment (or an env file), never from
 * the agent's, so each runner forwards the same list. See specs/agent-protocol
 * "Agent environment" and "Shim readiness announcement".
 */
import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Launch } from '../state/store.js';
import type { RunnerFailure } from './runner.js';

export interface ShimSpec {
  command: string;
  args: string[];
  /** Explicit override for whether the shim posts `/v1/launches/:id/ready` after MCP `initialize`. */
  announces?: boolean;
}

/** The shim entrypoint: the built .js if present, else the .ts via tsx. */
export function shimCommand(): ShimSpec {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const js = path.resolve(here, '../agent/mcp-shim.js');
  if (existsSync(js)) return { command: 'node', args: [js], announces: true };
  const ts = path.resolve(here, '../agent/mcp-shim.ts');
  const loader = path.resolve(here, '../../node_modules/tsx/dist/loader.mjs');
  return { command: 'node', args: ['--import', loader, ts], announces: true };
}

function readScriptHead(file: string, maxBytes = 65_536): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Whether `shim` is expected to post `/v1/launches/:id/ready` on MCP `initialize`.
 * Built-in `shimCommand()` and missing or crashing shim binaries return true; an
 * existing legacy MCP server script on disk that lacks `/ready` returns false.
 * See specs/worker-runners "Unannounced shim startup classification".
 */
export function isAnnouncingShim(shim?: ShimSpec): boolean {
  if (!shim) return true;
  if (typeof shim.announces === 'boolean') return shim.announces;
  const candidates: string[] = [];
  if (/\.(m?js|cjs|ts)$/.test(shim.command)) candidates.push(shim.command);
  for (let i = 0; i < shim.args.length; i++) {
    const a = shim.args[i]!;
    if (a === '--import' || a === '--loader' || a === '--orch-env-file') {
      i++;
      continue;
    }
    if (/\.(m?js|cjs|ts)$/.test(a)) candidates.push(a);
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const head = readScriptHead(candidate);
    if (head === undefined) continue;
    if (head.includes('announceReady') || (head.includes('/v1/launches/') && head.includes('/ready'))) return true;
    if (head.includes('@modelcontextprotocol') || head.includes('StdioServerTransport') || head.includes('tools/list') || head.includes('orchestrator-agent-api')) {
      return false;
    }
  }
  return true;
}

/** Specific failure diagnoses that outrank a missing shim readiness announcement. */
export const STRONG_SHIM_FAILURE_REASONS: ReadonlySet<string> = new Set([
  'mcpStartupFailed',
  'authFailed',
  'unknownModel',
  'unknownFlag',
  'printTimeout',
  'startupContended',
  'providerLimit',
  'permissionDenied',
  'sandboxDenied',
  'mcpApprovalRefused',
]);

export interface ShimStartupFacts {
  reported?: boolean;
  native?: boolean;
  shimAnnounces?: boolean;
  shimReady?: boolean;
  shimContacted?: boolean;
  spawnFailed?: boolean;
  exitCode?: number | null;
}

/**
 * Upgrade an unannounced exit-without-report to `mcpStartupFailed` when no stronger
 * failure reason applies, preserving reported launches, legacy shims, and native workers.
 * See specs/worker-runners "Unannounced shim startup classification".
 */
export function resolveShimStartupFailure(failure: RunnerFailure | undefined, facts: ShimStartupFacts): RunnerFailure | undefined {
  if (facts.reported) return undefined;
  if (failure && STRONG_SHIM_FAILURE_REASONS.has(failure.reason)) return failure;
  if (facts.native || !facts.shimAnnounces || facts.shimReady || facts.shimContacted || facts.spawnFailed || facts.exitCode === 127) {
    return failure;
  }
  return { reason: 'mcpStartupFailed', ...(failure?.detail ? { detail: failure.detail } : {}) };
}

/**
 * The shim's variables for a launch: ORCH_API, ORCH_LAUNCH_ID, ORCH_TOKEN, ORCH_RETRY_WINDOW_MS,
 * ORCH_COMMIT_POLICY when the agent environment carries it, then `extra`.
 */
export function shimEnv(launch: Pick<Launch, 'launchId' | 'token'>, env: Record<string, string>, retryWindowMs: number, extra?: Record<string, string>): Record<string, string> {
  return {
    ORCH_API: env['ORCH_API'] ?? '',
    ORCH_LAUNCH_ID: launch.launchId,
    ORCH_TOKEN: launch.token,
    ORCH_RETRY_WINDOW_MS: String(retryWindowMs),
    ...(env['ORCH_COMMIT_POLICY'] ? { ORCH_COMMIT_POLICY: env['ORCH_COMMIT_POLICY'] } : {}),
    ...extra,
  };
}

/** `KEY=VALUE` lines for the shim's `--orch-env-file`; a value with a line break is refused. */
export function formatEnvFile(vars: Record<string, string>): string {
  return Object.entries(vars)
    .map(([k, v]) => {
      if (/[\r\n]/.test(v)) throw new Error(`${k}: a value for the shim env file must not contain a line break`);
      return `${k}=${v}\n`;
    })
    .join('');
}

/** The inverse of `formatEnvFile`: blank lines and `#` comments are skipped, the first `=` splits. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i <= 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1);
  }
  return out;
}

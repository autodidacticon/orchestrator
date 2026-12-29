/**
 * Pure model/effort selection, stream-json usage parser, and exit failure classifier for `agy` (Google Antigravity CLI).
 * Re-exported by `src/runner/agy.ts`. See specs/worker-runners, specs/model-selection, and specs/health-monitoring.
 */
import { LIMIT, providerLimitOf } from '../limits/index.js';
import type { RunnerFailure, TokenUsage, Usage } from './runner.js';
import type { Effort } from './selection.js';

export type AgyFailureReason =
  | 'unknownModel'
  | 'authFailed'
  | 'unknownFlag'
  | 'printTimeout'
  | 'permissionDenied'
  | 'mcpStartupFailed'
  | 'turnFailed'
  | 'exitBeforeTurn';

export type AgyEffort = 'low' | 'medium' | 'high' | 'xhigh';

export const AGY_SERVING_PROVIDER = 'antigravity' as const;

const AGY_EFFORTS: readonly AgyEffort[] = ['low', 'medium', 'high', 'xhigh'];
const NO_EFFORT_SLUGS: ReadonlySet<string> = new Set(['gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon']);
const THREE_STEP_BASES: ReadonlySet<string> = new Set(['gemini-4-carbon', 'claude-opus-5-5', 'claude-sonnet-5-5']);
const MEDIUM_ONLY_BASES: ReadonlySet<string> = new Set(['gpt-oss-120b']);

export class UnsupportedAgySelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedAgySelectionError';
  }
}

/** Infer the canonical model author for known `agy` catalog prefixes (`google`, `anthropic`, `openai`). */
export function agyKnownAuthorOf(model: string): 'google' | 'anthropic' | 'openai' | undefined {
  if (model.startsWith('gemini-')) return 'google';
  if (model.startsWith('claude-')) return 'anthropic';
  if (model.startsWith('gpt-')) return 'openai';
  return undefined;
}

function supportedEffortsForBase(base: string): readonly AgyEffort[] {
  if (THREE_STEP_BASES.has(base)) return ['low', 'medium', 'high'];
  if (MEDIUM_ONLY_BASES.has(base)) return ['medium'];
  return AGY_EFFORTS;
}

export interface ResolvedAgySelection {
  requested: { model: string; effort?: Effort };
  effective: {
    model: string;
    cliModel: string;
    effort: AgyEffort | null;
    effortArg: string;
  };
  author?: 'google' | 'anthropic' | 'openai';
}

/**
 * Validate and resolve an `agy` model + effort combination before spawning.
 * Refuses unsupported effort ladders (`claude-opus-5-5` at `xhigh`, `gemini-4-carbon` at `xhigh`,
 * `gpt-oss-120b` outside `medium`) and conflicting explicit efforts on suffixed or no-effort slugs.
 */
export function resolveAgySelection(
  rawModel: string | undefined,
  rawEffort: Effort | undefined,
  opts?: { effortExplicit?: boolean },
): ResolvedAgySelection {
  const model = (rawModel ?? 'gemini-4-neon').trim();
  if (!model || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(model)) {
    throw new UnsupportedAgySelectionError(`invalid agy model ${JSON.stringify(rawModel)}`);
  }
  const normalizedEffort: AgyEffort | undefined =
    rawEffort === undefined
      ? undefined
      : rawEffort === 'max' || rawEffort === 'ultra'
        ? 'xhigh'
        : rawEffort;
  const author = agyKnownAuthorOf(model);

  if (NO_EFFORT_SLUGS.has(model)) {
    if (normalizedEffort !== undefined && (opts?.effortExplicit === true || normalizedEffort !== 'medium')) {
      throw new UnsupportedAgySelectionError(`agy model ${model} has no adjustable effort level; omit effort rather than requesting ${rawEffort}`);
    }
    return {
      requested: { model, ...(rawEffort !== undefined ? { effort: rawEffort } : {}) },
      effective: { model, cliModel: model, effort: null, effortArg: '' },
      ...(author ? { author } : {}),
    };
  }

  const suffixMatch = /^(.+)-(low|medium|high|xhigh)$/.exec(model);
  if (suffixMatch) {
    const base = suffixMatch[1]!;
    const slugEffort = suffixMatch[2] as AgyEffort;
    const ladder = supportedEffortsForBase(base);
    if (!ladder.includes(slugEffort)) {
      throw new UnsupportedAgySelectionError(`agy model ${model} is unsupported: ${base} supports effort levels ${ladder.join(', ')}`);
    }
    if (normalizedEffort !== undefined && normalizedEffort !== slugEffort && (opts?.effortExplicit === true || normalizedEffort !== 'medium')) {
      throw new UnsupportedAgySelectionError(`agy model ${model} fixes effort ${slugEffort} and conflicts with requested effort ${rawEffort}`);
    }
    return {
      requested: { model, ...(rawEffort !== undefined ? { effort: rawEffort } : {}) },
      effective: { model, cliModel: model, effort: slugEffort, effortArg: '' },
      ...(author ? { author } : {}),
    };
  }

  const targetEffort: AgyEffort = normalizedEffort ?? 'medium';
  const ladder = supportedEffortsForBase(model);
  if (!ladder.includes(targetEffort)) {
    throw new UnsupportedAgySelectionError(
      `agy model ${model} does not support effort ${targetEffort} (requested ${rawEffort ?? targetEffort}); supported levels: ${ladder.join(', ')}`,
    );
  }
  return {
    requested: { model, ...(rawEffort !== undefined ? { effort: rawEffort } : {}) },
    effective: {
      model: `${model}-${targetEffort}`,
      cliModel: model,
      effort: targetEffort,
      effortArg: `--effort ${targetEffort}`,
    },
    ...(author ? { author } : {}),
  };
}

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return undefined;
  let candidate = trimmed;
  if (!candidate.endsWith('}')) {
    const end = candidate.lastIndexOf('}');
    if (end <= 0) return undefined;
    candidate = candidate.slice(0, end + 1);
  }
  try {
    const obj: unknown = JSON.parse(candidate);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? (obj as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function nonNegInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
}

/**
 * Parse `agy --output-format stream-json` logs into `Usage` (`source: 'agy'`).
 * `input = input_tokens + cache_read_tokens`, `cachedInput = cache_read_tokens`, `output = output_tokens`.
 * `reasoningOutput` and `costUsd` are omitted so `thinking_tokens` is never double-charged and unpriced slugs remain unpriced.
 */
export function parseAgyUsage(text: string): Usage | undefined {
  if (!text) return undefined;
  const stepIds = new Set<string>();
  let lastResult: Record<string, unknown> | undefined;

  for (const rawLine of text.split('\n')) {
    const ev = parseJsonLine(rawLine);
    if (!ev) continue;
    const kind = ev['event'];
    if (kind === 'step_update') {
      const su = ev['step_update'] as Record<string, unknown> | undefined;
      const idx = su?.['step_index'];
      if (typeof idx === 'number' || typeof idx === 'string') stepIds.add(String(idx));
    } else if (kind === 'agent_step') {
      const step = ev['step'];
      if (typeof step === 'number' || typeof step === 'string') stepIds.add(String(step));
    } else if (kind === 'result') {
      const inner = ev['result'] && typeof ev['result'] === 'object' && !Array.isArray(ev['result']) ? (ev['result'] as Record<string, unknown>) : ev;
      if (inner['usage'] && typeof inner['usage'] === 'object' && !Array.isArray(inner['usage'])) {
        lastResult = inner;
      }
    } else if (kind === undefined && ev['usage'] && typeof ev['usage'] === 'object' && !Array.isArray(ev['usage'])) {
      lastResult = ev;
    }
  }

  if (!lastResult) return undefined;
  const lastUsage = lastResult['usage'] as Record<string, unknown>;
  const uncachedInput = nonNegInt(lastUsage['input_tokens']);
  const cachedRead = nonNegInt(lastUsage['cache_read_tokens']);
  const output = nonNegInt(lastUsage['output_tokens']);
  if (uncachedInput === undefined || output === undefined) return undefined;
  const numTurns = nonNegInt(lastResult['num_turns']);
  const turns = numTurns && numTurns > 0 ? numTurns : stepIds.size;
  if (lastResult['status'] === 'ERROR' && uncachedInput === 0 && (cachedRead ?? 0) === 0 && output === 0 && turns === 0) {
    return undefined;
  }
  const durSec = typeof lastResult['duration_seconds'] === 'number' && Number.isFinite(lastResult['duration_seconds']) && lastResult['duration_seconds'] > 0
    ? Math.round(lastResult['duration_seconds'] * 1000)
    : undefined;
  const tokens: TokenUsage = {
    input: uncachedInput + (cachedRead ?? 0),
    ...(cachedRead !== undefined ? { cachedInput: cachedRead } : {}),
    output,
  };
  return {
    tokens,
    ...(turns > 0 ? { turns } : {}),
    ...(durSec !== undefined ? { durationMs: durSec } : {}),
    source: 'agy',
  };
}

const UNKNOWN_FLAG_RE =
  /\bunknown (?:option|flag)\b|\bunrecognized (?:option|flag)\b|\bflags? provided but not defined:|\b--settings:\s*unknown setting\b|\bunexpected argument\b/i;
const UNKNOWN_MODEL_RE = /\binvalid model selection\b|\bunknown model\b|\bmodel\b.*\b(?:not found|does not exist|not supported)\b/i;
const AUTH_FAILED_RE = new RegExp(
  'accounts\\.google\\.com/o/oauth2|authenticate at:|authentication (?:failed|required|error|timed out)|not logged in|sign in to antigravity|api_key_invalid|invalid api key',
  'i',
);
const PRINT_TIMEOUT_RE = /\bprint_timeout\b|\bprint timeout\b/i;
const MCP_STARTUP_RE = /\bmcp server\b.*\b(?:failed to start|failed to initiali[sz]e)\b|\bfailed to connect to mcp server\b/i;

function firstMatchingLine(text: string, re?: RegExp): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return ((re && lines.find((l) => re.test(l))) ?? lines[0] ?? text.trim()).slice(0, 240);
}

/**
 * Classify why an `agy` launch exited without submitting a report.
 */
export function classifyAgyFailure(text: string, exitCode?: number | null): RunnerFailure | undefined {
  const trimmed = text.trim();
  if (!trimmed && exitCode === 2) return { reason: 'unknownFlag', detail: 'agy exited with code 2 (CLI flag error)' };
  if (!trimmed && exitCode === 3) return { reason: 'printTimeout', detail: 'agy exited with code 3 (print_timeout)' };
  if (!trimmed) return undefined;

  let sawInitOrStep = false;
  let deniedDetail: string | undefined;
  let errorDetail: string | undefined;
  let printTimeoutDetail: string | undefined;
  const diagLines: string[] = [];
  let terminalDiag: string | undefined;

  for (const rawLine of trimmed.split('\n')) {
    const lineTrimmed = rawLine.trim();
    if (!lineTrimmed) continue;
    const agyErrIdx = lineTrimmed.indexOf('AGY_ERROR:');
    const jsonCandidate = agyErrIdx >= 0 ? lineTrimmed.slice(agyErrIdx + 'AGY_ERROR:'.length).trim() : lineTrimmed;
    const ev = parseJsonLine(jsonCandidate);
    if (!ev) {
      diagLines.push(lineTrimmed);
      continue;
    }
    const kind = ev['event'];
    if (kind === 'init' || kind === 'step_update' || kind === 'agent_step') {
      sawInitOrStep = true;
      terminalDiag = undefined;
    }
    if (kind === 'error' || agyErrIdx >= 0) {
      const reason = typeof ev['reason'] === 'string' ? ev['reason'] : '';
      const msg =
        typeof ev['short_error'] === 'string'
          ? ev['short_error']
          : typeof ev['message'] === 'string'
            ? ev['message']
            : JSON.stringify(ev);
      diagLines.push(msg);
      terminalDiag = msg;
      if (reason === 'print_timeout' || PRINT_TIMEOUT_RE.test(msg)) printTimeoutDetail ??= msg.slice(0, 240);
      else errorDetail ??= msg.slice(0, 240);
    }
    if (kind === 'result' || (kind === undefined && ('status' in ev || 'denied_actions' in ev || 'finished_reason' in ev))) {
      const res = kind === 'result' && ev['result'] && typeof ev['result'] === 'object' && !Array.isArray(ev['result'])
        ? (ev['result'] as Record<string, unknown>)
        : ev;
      if (typeof res['num_turns'] === 'number' && res['num_turns'] > 0) sawInitOrStep = true;
      const denied = res['denied_actions'];
      if (Array.isArray(denied) && denied.length > 0) {
        deniedDetail = JSON.stringify(denied[0]).slice(0, 240);
      }
      const finishedReason =
        typeof res['finished_reason'] === 'string'
          ? res['finished_reason']
          : typeof res['reason'] === 'string'
            ? res['reason']
            : '';
      if (finishedReason === 'print_timeout') printTimeoutDetail ??= `result finished_reason: ${finishedReason}`;
      if (res['status'] === 'ERROR' && typeof res['error'] === 'string') {
        diagLines.push(res['error']);
        terminalDiag = res['error'];
        errorDetail ??= res['error'].slice(0, 240);
      } else if (res['status'] !== 'ERROR') {
        terminalDiag = undefined;
      }
    }
  }

  const diagText = diagLines.join('\n');
  if (exitCode === 2 || UNKNOWN_FLAG_RE.test(diagText)) {
    return { reason: 'unknownFlag', detail: firstMatchingLine(diagText || trimmed, UNKNOWN_FLAG_RE) };
  }
  if (UNKNOWN_MODEL_RE.test(diagText)) {
    return { reason: 'unknownModel', detail: firstMatchingLine(diagText, UNKNOWN_MODEL_RE) };
  }
  if (AUTH_FAILED_RE.test(diagText)) {
    return { reason: 'authFailed', detail: firstMatchingLine(diagText, AUTH_FAILED_RE) };
  }
  // INVARIANT: only the last structured error record, with no agent step or successful result after it, is a provider limit; a plain line or an earlier 429 the agent recovered from is not.
  if (terminalDiag && LIMIT.test(terminalDiag)) return providerLimitOf(firstMatchingLine(terminalDiag, LIMIT), terminalDiag);
  if (printTimeoutDetail || exitCode === 3 || PRINT_TIMEOUT_RE.test(diagText)) {
    return { reason: 'printTimeout', detail: printTimeoutDetail ?? firstMatchingLine(diagText || trimmed, PRINT_TIMEOUT_RE) };
  }
  if (deniedDetail) {
    return { reason: 'permissionDenied', detail: `denied_actions: ${deniedDetail}` };
  }
  if (MCP_STARTUP_RE.test(diagText)) {
    return { reason: 'mcpStartupFailed', detail: firstMatchingLine(diagText, MCP_STARTUP_RE) };
  }
  if (errorDetail) {
    return { reason: 'turnFailed', detail: errorDetail };
  }
  if (!sawInitOrStep) {
    return { reason: 'exitBeforeTurn', detail: firstMatchingLine(diagText || trimmed) };
  }
  return undefined;
}

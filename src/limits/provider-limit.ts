/**
 * Provider rate and usage limit recognition for a launch log, and the reset time it names.
 * See specs/task-lifecycle "Uncharged providerLimit deaths".
 */
import type { RunnerFailure } from '../runner/runner.js';

/** A line that names a limit: the phrases providers and CLIs print when an account or API key is throttled or out of quota. */
const LIMIT = /\brate[ _-]?limit(?:ed|s)?\b|\busage limit\b|\bquota (?:exceeded|exhausted|reached)\b|\binsufficient_quota\b|\btoo many requests\b|\bresource_exhausted\b|\bhit your (?:\w+ )?limit\b|\bHTTP 429\b|\bstatus(?: code)?[:= ]+429\b|\b429 /i;
/** A limit phrase in a log also appears in ordinary agent output, so the line must read as an error as well. */
const FAILURE_WORDING = /\berror\b|\bfailed\b|\bexceeded\b|\breached\b|\btry again\b|\bretry\b|\bresets?\b|\bhit your\b|\b429\b/i;
const TAIL_CHARS = 64 * 1024;
const MAX_DETAIL = 240;

/** Reasons a classifier may already have named that a limit line outranks: the limit is their cause, not a separate fault. */
const SUPERSEDED = new Set(['turnFailed', 'exitBeforeTurn']);

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000, h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000 };

/** "1h 30m", "20s" or "2.5 seconds" as milliseconds; undefined when the text holds no duration. */
function durationMs(text: string): number | undefined {
  let total = 0;
  let found = false;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/gi)) {
    total += Number(m[1]) * (UNIT_MS[(m[2] as string).toLowerCase()] as number);
    found = true;
  }
  return found ? Math.round(total) : undefined;
}

/**
 * The reset a limit line names: an epoch after `|` (Claude's usage-limit message), an ISO time after "reset(s)",
 * a "retry-after" in seconds, or a duration after "try again in" / "retry after" / "resets in".
 */
export function parseLimitReset(line: string): { resetAt?: number; resetAfterMs?: number } {
  const epoch = /\busage limit[^|]*\|(\d{10})(?:\d{3})?\b/i.exec(line);
  if (epoch) return { resetAt: Number(epoch[1]) * 1000 };
  const iso = /\breset(?:s|ting)?(?: at| on)?[:\s]+(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2}))/i.exec(line);
  if (iso) {
    const at = Date.parse(iso[1] as string);
    if (Number.isFinite(at)) return { resetAt: at };
  }
  const header = /\bretry-after[:=\s]+(\d+(?:\.\d+)?)\b/i.exec(line);
  if (header) return { resetAfterMs: Math.round(Number(header[1]) * 1000) };
  const relative = /\b(?:try again|retry|resets?)(?: after| in)\s+((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+)?)+)/i.exec(line);
  const ms = relative ? durationMs(relative[1] as string) : undefined;
  return ms === undefined ? {} : { resetAfterMs: ms };
}

/** The limit failure in a log, from its last matching error line; undefined when no line reads as a limit error. */
export function detectProviderLimit(text: string): RunnerFailure | undefined {
  const tail = text.length > TAIL_CHARS ? text.slice(text.length - TAIL_CHARS) : text;
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] as string).trim();
    if (!line || !LIMIT.test(line) || !FAILURE_WORDING.test(line)) continue;
    return { reason: 'providerLimit', detail: line.slice(0, MAX_DETAIL), ...parseLimitReset(line) };
  }
  return undefined;
}

/** `failure`, or the limit failure when the log shows one and the classifier named nothing more specific. */
export function withProviderLimit<F extends RunnerFailure>(text: string, failure: F | undefined): F | RunnerFailure | undefined {
  if (failure && !SUPERSEDED.has(failure.reason)) return failure;
  return detectProviderLimit(text) ?? failure;
}

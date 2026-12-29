/**
 * Provider rate and usage limit recognition for a launch log, and the reset time it names.
 * See specs/task-lifecycle "Uncharged providerLimit deaths".
 */

/**
 * A line that names a limit: the phrases providers and CLIs print when an account or API key is throttled or out of quota. Only a runner classifier's error channels are matched against it, never raw log output.
 */
export const LIMIT = /\brate[ _-]?limit(?:ed|s)?\b|\busage limit\b|\bquota (?:exceeded|exhausted|reached)\b|\binsufficient_quota\b|\btoo many requests\b|\bresource_exhausted\b|\bhit your (?:\w+ )?limit\b|\bHTTP 429\b|\bstatus(?: code)?[:= ]+429\b|\bAPI Error:? 429\b|"status":\s*429\b|\b429 Too Many/i;
const MAX_DETAIL = 240;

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

/**
 * A limit failure from a line a runner's own classifier already read as an error. The reset is read from `diagnostic`,
 * the whole terminal diagnostic the line came from (bounded), so a reset past the displayed clip or on a following line counts.
 */
export function providerLimitOf(line: string, diagnostic: string = line): LimitFailure {
  return { reason: 'providerLimit', detail: line.trim().slice(0, MAX_DETAIL), ...parseLimitReset(diagnostic.slice(0, MAX_DIAGNOSTIC)) };
}

/** A runner diagnosis that names a limit: the reason, its log line and the reset the line names. */
export interface LimitFailure {
  reason: 'providerLimit';
  detail: string;
  resetAt?: number;
  resetAfterMs?: number;
}

/** Characters of one terminal diagnostic searched for a reset. */
const MAX_DIAGNOSTIC = 4000;

/** The latest time a `Date` can hold; a reset past it cannot be formatted. */
const MAX_DATE_MS = 8.64e15;

/**
 * When the pool a limit failure exhausted resets: the time the log or worker named when it lies ahead of `now` and
 * is representable as a date, else `now` plus `defaultMs` clamped to the same bound.
 */
export function limitResetAt(failure: Pick<LimitFailure, 'resetAt' | 'resetAfterMs'>, now: number, defaultMs: number): number {
  const named = failure.resetAt ?? (failure.resetAfterMs === undefined ? undefined : now + failure.resetAfterMs);
  if (named !== undefined && Number.isFinite(named) && named > now && named <= MAX_DATE_MS) return Math.round(named);
  return Math.min(now + defaultMs, MAX_DATE_MS);
}

/**
 * The limit a worker reports on release: an object with a non-empty `detail` or a finite non-negative `resetAt` or
 * `resetAfterMs`. Anything else, an empty object included, is no limit.
 */
export function limitFailureOf(raw: unknown): LimitFailure | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const full = typeof o['detail'] === 'string' ? o['detail'].trim() : '';
  const detail = full.slice(0, MAX_DETAIL);
  const named = num(o['resetAt']) === undefined && num(o['resetAfterMs']) === undefined ? parseLimitReset(full) : {};
  const resetAt = num(o['resetAt']) ?? named.resetAt;
  const resetAfterMs = num(o['resetAfterMs']) ?? named.resetAfterMs;
  if (!detail && resetAt === undefined && resetAfterMs === undefined) return undefined;
  return {
    reason: 'providerLimit',
    detail: detail || 'provider limit reported by the worker',
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(resetAfterMs !== undefined ? { resetAfterMs } : {}),
  };
}

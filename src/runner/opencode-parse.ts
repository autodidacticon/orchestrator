/**
 * OpenCode log failure classification and streamed usage parsing.
 * See specs/worker-runners "OpenCode usage parsing" and specs/task-lifecycle "Health failure reasons".
 */
import { createReadStream } from 'node:fs';
import { LIMIT, type LimitFailure, providerLimitOf } from '../limits/index.js';
import type { TokenUsage, Usage } from './runner.js';

export const OPENCODE_MCP_ID = 'orchestrator';

/** The reasons `classifyOpenCodeFailure` names. Runner detail on `exitedWithoutReport`, not failure kinds. */
export type OpenCodeFailureReason =
  | 'mcpStartupFailed'
  | 'unknownModel'
  | 'authFailed'
  | 'unknownFlag'
  | 'startupContended'
  | 'permissionDenied'
  | 'turnFailed'
  | 'exitBeforeTurn';

const MCP_UNAVAILABLE = new RegExp(`server unavailable"?\\s+key=${OPENCODE_MCP_ID}\\b`);
const ERROR_LINE = /\blevel=ERROR\b|^Error\b/;
const UNKNOWN_FLAG = /\bunknown (option|flag|argument)\b|\bunrecognized (option|flag|argument)\b|\bunexpected argument\s+'-[^']*'\s+found\b|\bflag provided but not defined:/i;
const UNKNOWN_MODEL = /ProviderModelNotFoundError|Model not found/i;
const AUTH_FAILED = /\b401\b|unauthori[sz]ed|invalid api key|api key\b.*\b(missing|not set)|token (has )?expired|authentication (failed|error|required)/i;
const DB_LOCKED = /database is locked/i;
const REJECTED = /rejected permission/i;
const AUTO_REJECTING = /auto-rejecting/i;
const SKILL_NOISE = /duplicate skill name/;
const ANSI = /\x1b\[[0-9;]*m/g;

function record(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
}

function nonEmpty(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** The `error="..."` value of a log line, else the line. */
function logError(line: string): string {
  return /\berror="((?:[^"\\]|\\.)*)"/.exec(line)?.[1] ?? line;
}

/**
 * Why an OpenCode launch ended without a report, from its combined stdout JSONL and stderr log tail.
 * See specs/task-lifecycle "Health failure reasons".
 */
export function classifyOpenCodeFailure(text: string): { reason: OpenCodeFailureReason; detail?: string } | LimitFailure | undefined {
  const tail = text.length > 256 * 1024 ? text.slice(text.length - 256 * 1024) : text;
  const stderr: string[] = [];
  const errors: Array<{ message?: string; ref?: string }> = [];
  const rejected: string[] = [];
  let events = 0;
  let completed = false;
  let terminal: { message?: string; ref?: string; rateLimited?: boolean; provider?: boolean } | undefined;
  for (const line of tail.split('\n')) {
    const trimmed = line.replace(ANSI, '').trim();
    if (!trimmed) continue;
    let o: Record<string, unknown> | undefined;
    if (trimmed.startsWith('{')) {
      try {
        o = record(JSON.parse(trimmed));
      } catch {
        o = undefined;
      }
    }
    if (!o || typeof o['type'] !== 'string') {
      if (!SKILL_NOISE.test(trimmed)) stderr.push(trimmed);
      continue;
    }
    events++;
    const part = record(o['part']);
    if (o['type'] === 'error') {
      const err = record(o['error']);
      const data = record(err?.['data']);
      const message = nonEmpty(data?.['message']) ?? nonEmpty(err?.['message']) ?? nonEmpty(o['error']) ?? nonEmpty(err?.['name']);
      const ref = nonEmpty(data?.['ref']);
      errors.push({ ...(message ? { message } : {}), ...(ref ? { ref } : {}) });
      const provider = err?.['name'] === 'APIError';
      terminal = { ...(message ? { message } : {}), ...(ref ? { ref } : {}), ...(provider ? { provider } : {}), ...(provider && data?.['statusCode'] === 429 ? { rateLimited: true } : {}) };
    } else if (o['type'] === 'tool_use' && part) {
      const state = record(part['state']);
      const error = nonEmpty(state?.['error']);
      if (state?.['status'] === 'error' && error && REJECTED.test(error)) {
        const command = nonEmpty(record(state['input'])?.['command']);
        rejected.push(`${String(part['tool'] ?? 'tool')}${command ? ` (${command})` : ''}: ${error}`);
      }
    } else if (o['type'] === 'step_start') {
      terminal = undefined;
    } else if (o['type'] === 'step_finish' && part?.['reason'] === 'stop') {
      completed = true;
      terminal = undefined;
    }
  }
  const mcp = stderr.find((l) => MCP_UNAVAILABLE.test(l));
  if (mcp) return { reason: 'mcpStartupFailed', detail: mcp };
  const flagLine = stderr.find((l) => UNKNOWN_FLAG.test(l));
  if (flagLine) return { reason: 'unknownFlag', detail: logError(flagLine) };
  const errorLines = stderr.filter((l) => ERROR_LINE.test(l));
  const messages = errors.map((e) => e.message).filter((m): m is string => m !== undefined);
  for (const [reason, re] of [['unknownModel', UNKNOWN_MODEL], ['authFailed', AUTH_FAILED]] as const) {
    const line = errorLines.find((l) => re.test(l));
    if (line) return { reason, detail: logError(line) };
    const message = messages.find((m) => re.test(m));
    if (message) return { reason, detail: message };
  }
  // INVARIANT: only the error that ends the run, with no completed step after it, is a provider limit; a recovered 429 is not.
  const refLine = terminal?.provider && terminal.ref ? errorLines.find((l) => l.includes(terminal?.ref as string)) : undefined;
  const limited = [terminal?.provider ? terminal.message : undefined, refLine, events === 0 ? errorLines[errorLines.length - 1] : undefined].find((t) => t !== undefined && LIMIT.test(t));
  if (limited) return providerLimitOf(logError(limited), limited);
  if (terminal?.rateLimited) return providerLimitOf(terminal.message ?? 'HTTP 429');
  if (events === 0) {
    const locked = stderr.find((l) => DB_LOCKED.test(l));
    if (locked) return { reason: 'startupContended', detail: locked };
  }
  if (rejected.length) {
    return { reason: 'permissionDenied', detail: rejected.length > 1 ? `${rejected[0]} (and ${rejected.length - 1} more)` : (rejected[0] as string) };
  }
  const autoRejected = stderr.find((l) => AUTO_REJECTING.test(l));
  if (autoRejected) return { reason: 'permissionDenied', detail: autoRejected };
  const last = errors[errors.length - 1];
  if (last) {
    const refLine = last.ref ? errorLines.find((l) => l.includes(last.ref as string)) : undefined;
    const detail = refLine ? logError(refLine) : last.message;
    return { reason: 'turnFailed', ...(detail ? { detail } : {}) };
  }
  if (completed) return undefined;
  if (events === 0) {
    const fatal = [...stderr].reverse().find((l) => /error|fatal|failed/i.test(l));
    return { reason: 'exitBeforeTurn', ...(fatal ? { detail: fatal } : {}) };
  }
  return undefined;
}

/**
 * Lines of more UTF-8 bytes than this are skipped unparsed by the usage parser.
 */
export const OPENCODE_USAGE_LINE_CAP = 64 * 1024;

/** The running sum of `parseOpenCodeUsage`: `add` one log line at a time, `usage` at the end. */
class OpenCodeUsageSum {
  private tokens: TokenUsage | undefined;
  private costUsd: number | undefined;
  private turns = 0;

  add(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.includes('step_finish')) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const o = parsed as Record<string, unknown> | null;
    if (!o || typeof o !== 'object' || o['type'] !== 'step_finish' || !o['part'] || typeof o['part'] !== 'object') return;
    const part = o['part'] as Record<string, unknown>;
    const t = part['tokens'];
    if (!t || typeof t !== 'object') return;
    const num = (src: unknown, k: string) => {
      const v = src && typeof src === 'object' ? (src as Record<string, unknown>)[k] : undefined;
      return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
    };
    const input = num(t, 'input');
    const output = num(t, 'output');
    if (input === undefined || output === undefined) return;
    const cache = (t as Record<string, unknown>)['cache'];
    const cacheRead = num(cache, 'read') ?? 0;
    const acc: TokenUsage = this.tokens ?? { input: 0, cachedInput: 0, cacheWriteInput: 0, output: 0, reasoningOutput: 0 };
    acc.input += input + cacheRead;
    acc.cachedInput = (acc.cachedInput ?? 0) + cacheRead;
    acc.cacheWriteInput = (acc.cacheWriteInput ?? 0) + (num(cache, 'write') ?? 0);
    acc.output += output;
    acc.reasoningOutput = (acc.reasoningOutput ?? 0) + (num(t, 'reasoning') ?? 0);
    this.tokens = acc;
    const cost = num(part, 'cost');
    if (cost !== undefined) this.costUsd = (this.costUsd ?? 0) + cost;
    if (part['reason'] === 'stop') this.turns++;
  }

  usage(): Usage | undefined {
    const { tokens, costUsd, turns } = this;
    return tokens ? { tokens, ...(costUsd !== undefined ? { costUsd } : {}), turns, source: 'opencode' } : undefined;
  }
}

/**
 * The usage of an OpenCode log: every `step_finish` line of the whole log summed.
 * See specs/worker-runners "OpenCode usage parsing".
 */
export function parseOpenCodeUsage(text: string): Usage | undefined {
  const sum = new OpenCodeUsageSum();
  for (let start = 0; start <= text.length; ) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? text.length : nl;
    if (end - start <= OPENCODE_USAGE_LINE_CAP) {
      const line = text.slice(start, end);
      if (Buffer.byteLength(line) <= OPENCODE_USAGE_LINE_CAP) sum.add(line);
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return sum.usage();
}

/** `parseOpenCodeUsage` over a log file, streamed: memory stays bounded by the chunk size and the line cap. */
export async function readOpenCodeUsage(file: string): Promise<Usage | undefined> {
  const sum = new OpenCodeUsageSum();
  for await (const line of cappedLines(file, OPENCODE_USAGE_LINE_CAP)) sum.add(line);
  return sum.usage();
}

/** The lines of a file of at most `cap` bytes; a longer line is dropped while it streams past. */
async function* cappedLines(file: string, cap: number): AsyncGenerator<string> {
  let parts: Buffer[] = [];
  let size = 0;
  let over = false;
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    for (let start = 0; ; ) {
      const nl = chunk.indexOf(10, start);
      const end = nl === -1 ? chunk.length : nl;
      if (!over && size + end - start > cap) {
        over = true;
        parts = [];
        size = 0;
      }
      if (!over && end > start) {
        parts.push(chunk.subarray(start, end));
        size += end - start;
      }
      if (nl === -1) break;
      if (!over) yield Buffer.concat(parts, size).toString('utf8');
      parts = [];
      size = 0;
      over = false;
      start = nl + 1;
    }
  }
  if (!over && size) yield Buffer.concat(parts, size).toString('utf8');
}

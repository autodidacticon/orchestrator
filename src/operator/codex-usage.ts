/** Local Codex runtime history adapter. No transcript paths or token counts from model output. */
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { TokenUsage } from '../runner/runner.js';

export const threadIdSchema = z.string().uuid();
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const rowSchema = z.object({ type: z.string(), payload: z.record(z.unknown()) });
const metaSchema = z.object({ id: z.string(), source: z.object({ subagent: z.object({ thread_spawn: z.object({ parent_thread_id: z.string() }) }) }) });
const counts = z.object({ input_tokens: count, cached_input_tokens: count, cache_write_input_tokens: count, output_tokens: count, reasoning_output_tokens: count, total_tokens: count });
type Counts = z.infer<typeof counts>;
export type NativeUsage = { state: 'ready'; tokens: TokenUsage; responses: number } | { state: 'pending' | 'unmetered'; reason: string };
const unavailable = (reason: string, state: 'pending' | 'unmetered' = 'unmetered') => ({ state, reason });
const fields = Object.keys(counts.shape) as Array<keyof Counts>;

/** Versioned format: Codex 0.171.0-alpha.13.2 and CLI 0.171.0, one fresh child with one completed turn. */
export function parseCodexUsage(text: string, childId: string, parentId: string, model: string): NativeUsage {
  if (!text.endsWith('\n')) return unavailable('runtime history is still being flushed', 'pending');
  const rows: Array<z.infer<typeof rowSchema>> = [];
  try {
    for (const line of text.split('\n').filter(Boolean)) {
      const row = rowSchema.safeParse(JSON.parse(line));
      if (!row.success) return unavailable('unsupported runtime history record');
      rows.push(row.data);
    }
  } catch { return unavailable('runtime history contains an incomplete record', 'pending'); }
  const meta = rows.filter((r) => r.type === 'session_meta');
  const identity = metaSchema.safeParse(meta[0]?.payload);
  if (meta.length !== 1 || !identity.success || identity.data.id !== childId || identity.data.source.subagent.thread_spawn.parent_thread_id !== parentId) {
    return unavailable('runtime history does not identify this child and its direct coordinator');
  }
  const starts = rows.filter((r) => r.type === 'event_msg' && r.payload?.type === 'task_started');
  if (!starts.length) return unavailable('child has not started a turn', 'pending');
  if (starts.length !== 1 || typeof starts[0]?.payload?.turn_id !== 'string') return unavailable('child was reused or its turn identity is unsupported; use a fresh child per launch');
  const turnId = starts[0]!.payload.turn_id;
  const contexts = rows.filter((r) => r.type === 'turn_context');
  if (!contexts.length || contexts.some((r) => r.payload?.model !== model)) return unavailable('runtime model does not match the claimed model');
  let complete = -1;
  rows.forEach((r, i) => { if (r.type === 'event_msg' && r.payload?.type === 'task_complete' && r.payload.turn_id === turnId) complete = i; });
  if (complete < 0) return unavailable('child has not completed its turn', 'pending');
  const totals: Counts = { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
  const seen = new Map<string, Counts>();
  let lastTotal: Counts | undefined;
  for (const [index, row] of rows.entries()) {
    if (row.type !== 'token_usage_record') continue;
    const p = row.payload;
    if (index > complete || p?.thread_id !== childId || p.turn_id !== turnId || typeof p.response_id !== 'string' || !p.response_id) return unavailable('usage identity or terminal order is inconsistent');
    const usage = counts.safeParse(p.usage);
    const cumulative = counts.safeParse(p.thread_token_usage);
    if (!usage.success || !cumulative.success) return unavailable('unsupported runtime usage record');
    const u = usage.data;
    if (u.cached_input_tokens > u.input_tokens || u.reasoning_output_tokens > u.output_tokens || u.total_tokens !== u.input_tokens + u.output_tokens) return unavailable('runtime token counts are inconsistent');
    const previous = seen.get(p.response_id);
    if (previous) {
      if (fields.some((k) => previous[k] !== u[k])) return unavailable('duplicate response has conflicting counts');
      continue;
    }
    seen.set(p.response_id, u);
    for (const key of fields) totals[key] += u[key];
    if (fields.some((k) => !Number.isSafeInteger(totals[k]))) return unavailable('runtime token count overflow');
    lastTotal = cumulative.data;
  }
  if (!seen.size) return unavailable('runtime emitted no supported usage records');
  if (!lastTotal || fields.some((k) => totals[k] !== lastTotal[k])) return unavailable('response totals do not match the final thread totals');
  // Codex output_tokens includes reasoning; our priceUsage prices the two output buckets separately.
  return { state: 'ready', responses: seen.size, tokens: { input: totals.input_tokens, cachedInput: totals.cached_input_tokens, cacheWriteInput: totals.cache_write_input_tokens, output: totals.output_tokens - totals.reasoning_output_tokens, reasoningOutput: totals.reasoning_output_tokens } };
}

/** Search only Codex-owned session roots; reject symlinks, duplicates, oversized or changing files. */
async function readHistory<T>(env: NodeJS.ProcessEnv, childId: string, parentId: string, parse: (text: string) => T): Promise<T | Exclude<NativeUsage, { state: 'ready' }>> {
  if (!threadIdSchema.safeParse(childId).success || !threadIdSchema.safeParse(parentId).success) return unavailable('invalid bound thread identity');
  const home = path.resolve(env['CODEX_HOME'] || path.join(homedir(), '.codex'));
  const files: string[] = [];
  async function scan(dir: string, depth: number): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const file = path.join(dir, e.name);
      if (e.isDirectory() && depth > 0) await scan(file, depth - 1);
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith(`-${childId}.jsonl`)) files.push(file);
    }
  }
  await Promise.all([scan(path.join(home, 'sessions'), 3), scan(path.join(home, 'archived_sessions'), 3)]);
  if (!files.length) return unavailable('child runtime history is not available locally', 'pending');
  if (files.length !== 1) return unavailable('more than one runtime history matches the child');
  try {
    const file = files[0]!;
    const canonicalHome = await realpath(home);
    if (!(await realpath(file)).startsWith(canonicalHome + path.sep)) return unavailable('runtime history is outside Codex home');
    const before = await stat(file);
    if (before.size > 128 * 1024 * 1024) return unavailable('runtime history exceeds the adapter size limit');
    const text = await readFile(file, 'utf8');
    const after = await stat(file);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) return unavailable('runtime history is still changing', 'pending');
    return parse(text);
  } catch { return unavailable('child runtime history could not be read', 'pending'); }
}

export function readCodexUsage(env: NodeJS.ProcessEnv, childId: string, parentId: string, model: string): Promise<NativeUsage> {
  return readHistory(env, childId, parentId, text => parseCodexUsage(text, childId, parentId, model));
}

/** Match the actual rollout and its first active turn, including the unique native spawn name. */
export async function verifyCodexChild(env: NodeJS.ProcessEnv, child: string, parent: string, name: string, model: string, effort?: string) {
  return readHistory(env, child, parent, text => {
    const rows = text.trimEnd().split('\n').map(line => rowSchema.parse(JSON.parse(line)));
    const metas = rows.filter(row => row.type === 'session_meta');
    const identity = z.object({ id: threadIdSchema, source: z.object({ subagent: z.object({ thread_spawn: z.object({
      parent_thread_id: threadIdSchema, agent_path: z.string(),
    }) }) }) }).safeParse(metas[0]?.payload);
    if (metas.length !== 1 || !identity.success || identity.data.id !== child ||
        identity.data.source.subagent.thread_spawn.parent_thread_id !== parent ||
        identity.data.source.subagent.thread_spawn.agent_path.split('/').pop() !== name)
      return unavailable('child runtime identity does not match the launch');
    const starts = rows.filter(row => row.type === 'event_msg' && row.payload.type === 'task_started');
    const contexts = rows.filter(row => row.type === 'turn_context');
    if (!starts.length || !contexts.length) return unavailable('child startup is still being recorded', 'pending');
    if (starts.length !== 1 || rows.some(row => row.type === 'event_msg' && row.payload.type === 'task_complete') ||
        contexts.some(row => row.payload.model !== model || (effort && row.payload.effort !== effort)))
      return unavailable('expected the first active turn at the offered profile');
    return { state: 'verified' as const };
  });
}

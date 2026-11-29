import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCodexUsage, readCodexUsage } from '../../src/operator/codex-usage.js';
const child = '22222222-2222-4222-8222-222222222222'; const parent = '11111111-1111-4111-8111-111111111111';
const model = 'gpt-6-astra';
const u = { input_tokens: 100, cached_input_tokens: 80, cache_write_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 10, total_tokens: 120 };
const record = (id: string, factor: number) => ({ type: 'token_usage_record', payload: { thread_id: child, turn_id: 'turn', response_id: id, usage: u, thread_token_usage: Object.fromEntries(Object.entries(u).map(([k, v]) => [k, v * factor])) } });
const fixture = () => [
  { type: 'session_meta', payload: { id: child, source: { subagent: { thread_spawn: { parent_thread_id: parent } } } } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
  { type: 'turn_context', payload: { model } }, record('r1', 1), record('r1', 1), record('r2', 2),
  { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } },
];
const lines = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const parse = (rows = fixture()) => parseCodexUsage(lines(rows), child, parent, model);
let dir: string;
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });
describe('Codex native runtime usage', () => {
  it('counts runtime responses once, excludes parent totals and validates cumulative totals', () => {
    expect(parse()).toEqual({ state: 'ready', responses: 2, tokens: { input: 200, cachedInput: 160, cacheWriteInput: 0, output: 20, reasoningOutput: 20 } });
    const rows = fixture(); rows.splice(5, 1);
    expect(parse(rows)).toMatchObject({ state: 'ready', responses: 1 });
    const conflicting = fixture(); conflicting.splice(5, 0, record('r1', 5));
    // Duplicate identical response does not change totals even if repeated later.
    expect(parse(conflicting)).toMatchObject({ state: 'ready', responses: 2 });
    const wrongTotal = fixture(); wrongTotal[5] = record('r2', 3);
    expect(parse(wrongTotal)).toMatchObject({ state: 'unmetered', reason: expect.stringContaining('totals') });
  });
  it('never fabricates totals for incomplete, foreign, reused or unsupported histories', () => {
    expect(parseCodexUsage('null\n', child, parent, model)).toMatchObject({ state: 'unmetered' });
    expect(parse(fixture().slice(0, -1))).toMatchObject({ state: 'pending' });
    expect(parseCodexUsage(lines(fixture()), child, child, model)).toMatchObject({ state: 'unmetered' });
    expect(parseCodexUsage(lines(fixture()), child, parent, 'other')).toMatchObject({ state: 'unmetered' });
    expect(parseCodexUsage(lines(fixture()).slice(0, -1), child, parent, model)).toMatchObject({ state: 'pending' });
    const reused = fixture(); reused.push(reused[1]!);
    expect(parse(reused)).toMatchObject({ state: 'unmetered', reason: expect.stringContaining('reused') });
    expect(parse(fixture().filter((r) => r.type !== 'token_usage_record'))).toMatchObject({ state: 'unmetered' });
    const foreign = fixture(); foreign[5] = { ...record('r2', 2), payload: { ...record('r2', 2).payload, thread_id: parent } };
    expect(parse(foreign)).toMatchObject({ state: 'unmetered' });
  });
  it('discovers only the bound child inside Codex session roots, rejecting ambiguity and symlinks', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'codex-usage-'));
    const env = { CODEX_HOME: dir }; const sessions = path.join(dir, 'sessions/2026/11/27');
    await mkdir(sessions, { recursive: true });
    const name = `rollout-2026-11-27-${child}.jsonl`;
    expect(await readCodexUsage(env, child, parent, model)).toMatchObject({ state: 'pending' });
    await writeFile(path.join(sessions, name), lines(fixture()));
    expect(await readCodexUsage(env, child, parent, model)).toMatchObject({ state: 'ready' });
    await mkdir(path.join(dir, 'archived_sessions'));
    await symlink(path.join(sessions, name), path.join(dir, 'archived_sessions', name));
    expect(await readCodexUsage(env, child, parent, model)).toMatchObject({ state: 'ready' });
    await rm(path.join(dir, 'archived_sessions', name));
    await writeFile(path.join(dir, 'archived_sessions', name), lines(fixture()));
    expect(await readCodexUsage(env, child, parent, model)).toMatchObject({ state: 'unmetered' });
  });
});

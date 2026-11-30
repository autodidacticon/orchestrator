/**
 * GH-252: the live single-arm driver run offline against a fake `codex` on PATH (test/benchmark/fake-codex/codex):
 * usage from the JSON event stream, the harness commit of uncommitted work, a session stopped mid-turn (unknown usage,
 * never a partial total), and a failed turn. The orchestrated driver's store reader is covered in compare.test.ts.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codexSingleArm, normalizeStoredTokens } from './arms.js';
import { loadFixtureModule, runComparison } from './runner.js';

const FAKE = path.join(__dirname, 'fake-codex');
const SLOW = 180_000;
let tmp: string;
let src: string;
const saved = { PATH: process.env['PATH'], MODE: process.env['FAKE_CODEX_MODE'], SRC: process.env['FAKE_CODEX_SRC'], HOME: process.env['CODEX_HOME'] };

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'bench-live-driver-'));
  chmodSync(path.join(FAKE, 'codex'), 0o755);
  src = path.join(tmp, 'variant');
  mkdirSync(src, { recursive: true });
  (await loadFixtureModule()).applyVariant('ledger-roundtrip', 'reference', src);
  process.env['PATH'] = `${FAKE}${path.delimiter}${saved.PATH}`;
  process.env['FAKE_CODEX_SRC'] = src;
  // No user auth is copied into the arm's CODEX_HOME.
  process.env['CODEX_HOME'] = path.join(tmp, 'no-codex-home');
});
afterAll(() => {
  for (const [k, v] of [['PATH', saved.PATH], ['FAKE_CODEX_MODE', saved.MODE], ['FAKE_CODEX_SRC', saved.SRC], ['CODEX_HOME', saved.HOME]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmp, { recursive: true, force: true });
});

const run = (name: string, mode: string, deadlineMs = 60_000) => {
  process.env['FAKE_CODEX_MODE'] = mode;
  return runComparison({ runId: name, model: 'm-1', effort: 'low', budget: { tokens: 100_000 }, deadlineMs, repeats: 1, drivers: { single: codexSingleArm({ price: { input: 1, output: 10 } }) }, outDir: path.join(tmp, name), stopGraceMs: 20_000 });
};

describe('codexSingleArm against a fake codex', () => {
  it('counts the stream usage, commits work left uncommitted, and grades it after execution', async () => {
    const { pairs } = await run('work', 'work');
    const r = pairs[0]!.arms.single!;
    expect(r).toMatchObject({ outcome: 'completed', grade: 'passed', evidence: { committedByHarness: true, exit: { code: 0 } } });
    expect(r.usage).toMatchObject({ state: 'known', tokens: 1300 });
    // 800 uncached + 200 cached at 1 USD/Mtok, 300 output at 10 USD/Mtok.
    expect(r.usage.costUsd).toBeCloseTo((800 + 200 + 3000) / 1e6);
    // The session log is kept under the output directory, not in the removed scratch.
    const log = String(r.evidence['log']);
    expect(log.startsWith(path.join(tmp, 'work'))).toBe(true);
    expect(readFileSync(log, 'utf8')).toMatch(/turn\.completed/);
  }, SLOW);

  it('a session stopped during a turn has unknown usage, not the earlier turns as a total', async () => {
    const { pairs } = await run('hang', 'hang', 1500);
    const r = pairs[0]!.arms.single!;
    expect(r).toMatchObject({ outcome: 'timeout', evidence: { abort: 'timeout' } });
    expect(r.usage.state).toBe('unknown');
    expect(r.usage.unknown.join('\n')).toMatch(/stopped during a turn.*earlier turns reported some/);
    expect(r.grade).toBe('failed');
    expect(pairs[0]!.valid).toBe(false);
  }, SLOW);

  it('a failed turn is an error with unknown usage and the event as evidence', async () => {
    const { pairs } = await run('badmodel', 'badmodel');
    const r = pairs[0]!.arms.single!;
    expect(r).toMatchObject({ outcome: 'error', reason: 'codex exec exited 1', evidence: { exit: { code: 1 } } });
    expect(r.usage.unknown.join('\n')).toMatch(/failed|no turn\.completed/);
    expect(JSON.stringify(r.evidence['events'])).toMatch(/turn\.failed/);
    expect(existsSync(String(r.evidence['log']))).toBe(true);
  }, SLOW);
});

describe('stored launch tokens', () => {
  it('keeps the spawned Codex runner output (reasoning included) and adds reasoning back for the other readers', () => {
    const t = { input: 100, cachedInput: 40, output: 30, reasoningOutput: 10 };
    expect(normalizeStoredTokens(t, 'codex')).toMatchObject({ input: 100, output: 30 });
    expect(normalizeStoredTokens(t, 'worker')).toMatchObject({ input: 100, output: 40 });
    expect(normalizeStoredTokens({ input: 5, output: 2 }, 'claude-code')).toMatchObject({ input: 5, output: 2 });
  });
});

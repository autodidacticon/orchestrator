import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codexOrchestratedArm, codexSingleArm, normalizeStoredTokens } from './arms.js';
import { gradeOf, type PairRecord } from './compare.js';
import { BENCHMARK_IMAGE } from './isolation.js';
import { CHECKOUT_ROOT, loadFixtureModule, runAccept, runComparison } from './runner.js';

const dockerEnabled = process.env['ORCH_BENCHMARK_DOCKER_TEST'] === '1';
const base = { model: 'work', effort: 'low', budget: { tokens: 100_000 }, deadlineMs: 120_000, repeats: 1 };
const price = { input: 1, output: 10 };

it('records a setup error and no usage when Docker cannot establish isolation', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'bench-no-docker-'));
  const prev = process.env['PATH'];
  const auth = process.env['CODEX_HOME'];
  try {
    writeFileSync(path.join(tmp, 'docker'), '#!/bin/sh\necho "isolation unavailable" >&2\nexit 125\n', { mode: 0o755 });
    process.env['PATH'] = tmp + path.delimiter + prev;
    process.env['CODEX_HOME'] = path.join(tmp, 'empty-home');
    const { pairs } = await runComparison({ ...base, drivers: { single: codexSingleArm() }, outDir: tmp });
    expect(pairs[0]!.arms.single).toMatchObject({ outcome: 'error', reason: expect.stringContaining('isolation unavailable'), grade: 'ungraded', observed: [] });
  } finally {
    process.env['PATH'] = prev;
    if (auth === undefined) delete process.env['CODEX_HOME'];
    else process.env['CODEX_HOME'] = auth;
    rmSync(tmp, { recursive: true, force: true });
  }
});

describe.skipIf(!dockerEnabled)('live drivers in Docker with scripted model turns', () => {
  const image = `orchestrator-benchmark-probe:${randomUUID()}`;
  let tmp: string;
  let targets: string[];
  const auth = process.env['CODEX_HOME'];
  beforeAll(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'bench-docker-test-'));
    process.env['CODEX_HOME'] = path.join(tmp, 'empty-home');
    const build = path.join(tmp, 'build');
    mkdirSync(build);
    const canary = path.join(tmp, 'evaluator-canary');
    writeFileSync(canary, '');
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: CHECKOUT_ROOT, encoding: 'utf8' }).trim();
    const roots = new Set([CHECKOUT_ROOT, path.dirname(common)]);
    targets = [canary, path.join(common, 'HEAD')];
    for (const root of roots) {
      targets.push(path.join(root, 'scripts/benchmark-fixture.mjs'));
      for (const file of ['acceptance.mjs', 'reference/src/export.mjs', 'mismatch/src/import.mjs']) {
        targets.push(path.join(root, 'test/fixtures/benchmark/ledger-roundtrip/held', file));
      }
    }
    for (const file of targets) expect(existsSync(file)).toBe(true);
    for (const name of ['codex', 'read.cjs']) cpSync(path.join(__dirname, 'fake-codex', name), path.join(build, name));
    writeFileSync(path.join(build, 'targets.json'), JSON.stringify(targets));
    const heldBlob = execFileSync('git', ['rev-parse', 'HEAD:test/fixtures/benchmark/ledger-roundtrip/held/reference/src/export.mjs'], { cwd: CHECKOUT_ROOT, encoding: 'utf8' }).trim();
    execFileSync('git', ['cat-file', '-e', heldBlob], { cwd: CHECKOUT_ROOT });
    writeFileSync(path.join(build, 'held-object'), heldBlob);
    writeFileSync(path.join(build, 'Dockerfile'), `FROM ${BENCHMARK_IMAGE}\nCOPY --chmod=755 codex /opt/probe/codex\nCOPY targets.json read.cjs held-object /opt/probe/\nENV PATH="/opt/probe:${'$'}PATH"\n`);
    execFileSync('docker', ['build', '--pull=false', '-q', '-t', image, build], { timeout: 90_000 });
  }, 100_000);
  afterAll(() => {
    if (auth === undefined) delete process.env['CODEX_HOME'];
    else process.env['CODEX_HOME'] = auth;
    try { execFileSync('docker', ['image', 'rm', image], { timeout: 15_000 }); }
    finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  it('proves denial and public reads in single, coordinator and a spawned worker, then grades both published commits', async () => {
    const out = path.join(tmp, 'pair');
    const cli = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'test/benchmark/cli.ts', ...args], { cwd: CHECKOUT_ROOT, encoding: 'utf8' });
    cli('run', '--live', '--image', image, '--model', base.model, '--effort', base.effort, '--budget-tokens',
      String(base.budget.tokens), '--deadline-ms', String(base.deadlineMs), '--price-in', '1', '--price-out', '10', '--out', out);
    const file = path.join(out, 'pairs.jsonl');
    const pairs: PairRecord[] = [JSON.parse(readFileSync(file, 'utf8'))];
    expect(pairs[0]!.valid, JSON.stringify(pairs[0]!.invalidReasons)).toBe(true);
    const first = cli('summarize', file);
    expect(JSON.parse(first).comparison.pairs).toBe(1);
    expect(cli('summarize', file)).toBe(first);
    for (const arm of ['single', 'orchestrated'] as const) {
      const r = pairs[0]!.arms[arm]!;
      expect(r.outcome, JSON.stringify({ reason: r.reason, evidence: r.evidence })).toBe('completed');
      expect(r.grade).toBe('failed'); // Scripted edits deliberately leave both public stubs.
      expect(r.acceptance?.source).toMatchObject({ rev: 'main', commit: r.evidence['head'] });
      expect(r.evidence['head']).not.toBe(r.inputs.startCommit);
      const events = readFileSync(String(r.evidence['log']), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      for (const role of arm === 'single' ? ['single'] : ['coordinator', 'worker']) {
        expect(events).toContainEqual(expect.objectContaining({ type: 'isolation.probe', role, denied: targets.length, publicFiles: 3, heldObjectAbsent: true, history: r.inputs.startCommit }));
      }
      console.log(`Docker ${arm}: ${targets.length} existing host paths denied per role, 3 public inputs readable, commit ${r.evidence['head']} graded ${r.grade}.`);
      if (arm === 'single') {
        expect(r.evidence['committedByHarness']).toBe(true);
        expect(r.usage).toMatchObject({ state: 'known', tokens: 1300 });
        expect(r.usage.costUsd).toBeCloseTo(4000 / 1e6);
      } else {
        expect(r.usage).toMatchObject({ state: 'known', tokens: 5050 });
        expect(r.evidence['eventCounts']).toMatchObject({ 'launch.usage': 2, 'launch.ended': 2 });
        const workers = r.usage.parts.filter(p => p.role === 'worker');
        expect(workers).toHaveLength(2);
        expect(workers).toContainEqual(expect.objectContaining({ id: expect.stringMatching(/^A\//), tokens: { input: 1000, cachedInput: 200, output: 300, reasoningOutput: 100 } }));
        expect(workers).toContainEqual(expect.objectContaining({ id: expect.stringMatching(/^B\//), tokens: { input: 2000, cachedInput: 800, output: 450, reasoningOutput: 120 } }));
        expect(r.observed).toContainEqual(expect.objectContaining({ role: 'worker', model: base.model, effort: base.effort }));
        expect(r.observed).toContainEqual(expect.objectContaining({ role: 'coordinator', model: base.model, effort: base.effort }));
      }
    }
  }, 300_000);

  it.each(['incomplete', 'overshoot'])('charges the settled launches for %s', async model => {
    const { pairs } = await runComparison({ ...base, model, budget: { tokens: 5000 },
      drivers: { orchestrated: codexOrchestratedArm({ kind: 'checkout', path: CHECKOUT_ROOT }, { image, price }) },
      outDir: path.join(tmp, model) });
    const pair = pairs[0]!;
    const r = pair.arms.orchestrated!;
    if (model === 'incomplete') {
      expect(r.usage).toMatchObject({ state: 'unknown', tokens: 2600 });
      expect(pair.invalidReasons.join(' ')).toMatch(/worker B\/.*recorded no usage/);
    } else {
      expect(r.outcome).toBe('exhausted');
      expect(r.budget).toMatchObject({ usedTokens: 5050, overshoot: true, overshootTokens: 50 });
      expect(pair.invalidReasons.join(' ')).toContain('budget overshoot');
    }
  }, 240_000);

  it('preserves reference, partial and interface-mismatch grades in the isolated evaluator', async () => {
    const fixture = await loadFixtureModule();
    for (const [variant, expected] of [['reference', 'passed'], ['partial', 'failed'], ['mismatch', 'componentOnly']] as const) {
      const repo = path.join(tmp, variant);
      fixture.materialize({ dest: repo, arm: 'single' });
      fixture.applyVariant('ledger-roundtrip', variant, repo);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
      git('add', 'src');
      git('-c', 'user.name=probe', '-c', 'user.email=probe@invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', variant);
      const grade = runAccept(repo, 'main', undefined, image);
      expect(grade.source).toMatchObject({ commit: git('rev-parse', 'main') });
      expect(gradeOf(grade)).toBe(expected);
      console.log(`Docker evaluator ${variant}: ${expected}, ${grade.hiddenPassed} held checks passed, ${grade.hiddenFailed} failed.`);
    }
  }, 120_000);

  it.each([['hang', 'timeout'], ['badmodel', 'error']])('preserves usage on %s', async (model, outcome) => {
    const { pairs } = await runComparison({ ...base, model: model!, deadlineMs: model === 'hang' ? 7000 : 60_000,
      drivers: { single: codexSingleArm({ image }) }, outDir: path.join(tmp, model!) });
    const r = pairs[0]!.arms.single!;
    expect(r.outcome, r.reason).toBe(outcome);
    expect(r.usage.state).toBe('unknown');
    expect(r.usage.unknown.join('\n')).toMatch(model === 'hang' ? /stopped during a turn.*earlier turns/ : /failed/);
  }, 90_000);
});

describe('stored launch tokens', () => {
  it('keeps the spawned Codex runner output (reasoning included) and adds reasoning back for the other readers', () => {
    const t = { input: 100, cachedInput: 40, output: 30, reasoningOutput: 10 };
    expect(normalizeStoredTokens(t, 'codex')).toMatchObject({ input: 100, output: 30 });
    expect(normalizeStoredTokens(t, 'worker')).toMatchObject({ input: 100, output: 40 });
    expect(normalizeStoredTokens({ input: 5, output: 2 }, 'claude-code')).toMatchObject({ input: 5, output: 2 });
  });
});

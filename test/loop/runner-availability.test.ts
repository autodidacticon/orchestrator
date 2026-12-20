import { afterEach, describe, expect, it } from 'vitest';
import type { ConfigInput } from '../../src/config.js';
import { digestOf } from '../../src/operator/routes.js';
import { probeRunner, type ProbeFs } from '../../src/runner/availability.js';
import { DEFAULT_AVAILABILITY_TTL_MS } from '../../src/runner/availability.js';
import { makeHarness, type Harness } from './harness.js';

// provider-profile-equivalence task 2.4: specs/model-selection "Spawn and mixed preserve requested profiles" and
// "Spawn availability diagnostics"; docs/spawn-runner-availability.md.

const task = (id: string, extra = '') => `  - { id: ${id}, deps: [], description: d, acceptanceCriteria: [a]${extra ? `, ${extra}` : ''} }`;
const graphOf = (...lines: string[]) => `nodes:\n${lines.join('\n')}`;
const CLAUDE_OPUS_HIGH = 'runner: claude-code, model: claude-opus-5-5, effort: high';
const CODEX_SOL = 'runner: codex, model: gpt-6.2-sol, effort: medium';
const BIN = '/fake/bin';

const open: Harness[] = [];
afterEach(() => {
  for (const h of open.splice(0)) h.cleanup();
});

/**
 * A harness whose runner kinds are probed as command runners against a fake file system: the real classification,
 * PATH search and cache, with `installed` naming the executables in /fake/bin. The harness's fakes run nothing.
 */
function harness(graph: string, installed: string[], config: ConfigInput = {}): Harness & { installed: Set<string>; probes: string[] } {
  const h = makeHarness({ graph, config: { ...config, runner: { mode: 'spawn', ...config.runner } } });
  open.push(h);
  const set = new Set(installed.map((n) => `${BIN}/${n}`));
  const probes: string[] = [];
  const fs: ProbeFs = { isExecutable: async (f) => (probes.push(f), set.has(f) ? 'executable' : 'absent') };
  h.orch.runnerProbe = (i) => probeRunner({ ...i, adapter: 'command', pathEnv: BIN }, { fs, now: () => h.now.value });
  return Object.assign(h, { installed: set, probes });
}

const launches = (h: Harness, id: string) => h.store.listLaunches({ taskId: id });
const warnings = (h: Harness, id?: string) => h.store.listEvents({ kind: 'task.runnerUnavailable', ...(id ? { taskId: id } : {}) });

describe('spawn mode: a confirmed missing runner holds before launch', () => {
  it('holds without a launch, attempt, transition or substitution; warns once with a concrete Codex proposal; other kinds launch', async () => {
    const h = harness(graphOf(task('A', CLAUDE_OPUS_HIGH), task('B', CODEX_SOL)), ['codex']);
    for (let i = 0; i < 3; i++) {
      await h.orch.tick();
      h.advance(1000);
    }
    expect(h.launchOf('B')).toMatchObject({ model: 'gpt-6.2-sol' });
    expect(h.statusOf('A')).toBe('unstarted');
    expect(launches(h, 'A')).toEqual([]);
    expect(h.orch.entry('A').attempts).toBe(0);
    expect(h.store.listEvents({ kind: 'transition', taskId: 'A' })).toEqual([]);
    // No alternative was applied: the selection and payload are the issue's.
    expect(h.orch.selectionFor('A')).toEqual({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' });
    expect(h.store.getPayloadOverlay('A', h.orch.graph().rev)).toBeUndefined();
    expect(h.runners.codex.spawned.map((l) => l.taskId)).toEqual(['B']);

    const w = warnings(h, 'A');
    expect(w).toHaveLength(1);
    expect(w[0]?.payload).toMatchObject({
      runner: 'claude-code',
      model: 'claude-opus-5-5',
      effort: 'high',
      reason: 'executableMissing',
      executable: 'claude',
      parked: false,
      applied: false,
      alternatives: [{ runner: 'codex', model: 'gpt-6.2-astra', effort: 'high', selectors: { runner: 'codex', model: 'gpt-6.2-astra', effort: 'high' } }],
    });

    const s = h.orch.status();
    expect(s.paused).toBe(false);
    expect(s.runnerAvailability.runners.map((r) => [r.runner, r.status])).toEqual([['claude-code', 'missing'], ['codex', 'available'], ['opencode', 'missing'], ['agy', 'missing']]);
    expect(s.runnerAvailability.unavailable).toEqual([
      expect.objectContaining({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high', reason: 'executableMissing', held: 1, parked: 0, tasks: 1, sample: ['A'] }),
    ]);
    expect(digestOf(h.orch)['runnerUnavailable']).toEqual([
      { runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high', reason: 'executableMissing', held: 1, parked: 0, tasks: 1, alternatives: [{ runner: 'codex', model: 'gpt-6.2-astra', effort: 'high' }] },
    ]);
  });

  it('the check is cached: the same inputs are probed once per cache window', async () => {
    const h = harness(graphOf(task('A', CLAUDE_OPUS_HIGH)), []);
    await h.orch.tick();
    const first = h.probes.length;
    h.advance(1000);
    await h.orch.tick();
    expect(h.probes.length).toBe(first);
    h.advance(DEFAULT_AVAILABILITY_TTL_MS);
    await h.orch.tick();
    expect(h.probes.length).toBeGreaterThan(first);
  });
});

describe('unknown availability is never a hold', () => {
  it('present executable with unknown login launches the requested profile; status says authentication is unknown', async () => {
    const h = harness(graphOf(task('A', CLAUDE_OPUS_HIGH)), ['claude']);
    await h.orch.tick();
    expect(h.launchOf('A')).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' });
    expect(h.orch.status().runnerAvailability.runners[0]).toMatchObject({ runner: 'claude-code', status: 'available', authentication: 'unknown', modelAccess: 'unknown' });
    expect(warnings(h)).toEqual([]);
  });

  it('a custom command (wrapper found, or shell syntax the check cannot read) launches normally', async () => {
    for (const runnerCommand of ['my-wrapper --brief {brief}', '"$CLAUDE_BIN" -p < {brief}', 'PATH=/opt/claude/bin:/usr/bin claude -p < {brief}', 'sh -c "claude -p" < {brief}']) {
      const h = harness(graphOf(task('A', CLAUDE_OPUS_HIGH)), ['my-wrapper'], { runnerCommand });
      await h.orch.tick();
      expect(launches(h, 'A'), runnerCommand).toHaveLength(1);
      expect(h.orch.status().runnerAvailability.runners[0]?.status, runnerCommand).toBe('unknown');
      expect(warnings(h)).toEqual([]);
    }
  });

  it('the default harness (in-process adapters, real probe) is unknown and holds nothing', async () => {
    const h = makeHarness({ graph: graphOf(task('A', CLAUDE_OPUS_HIGH)), config: { runner: { mode: 'spawn' } } });
    open.push(h);
    await h.orch.tick();
    expect(launches(h, 'A')).toHaveLength(1);
    expect(h.orch.status().runnerAvailability.runners.every((r) => r.status === 'unknown' && r.reason === 'notCommandRunner')).toBe(true);
  });
});

describe('a runtime login or model failure', () => {
  it('is reported by normal health handling, with proposals attached and nothing rerouted', async () => {
    const h = harness(graphOf(task('A', CLAUDE_OPUS_HIGH)), ['claude', 'codex'], { health: { reportGraceMs: 0 } });
    await h.orch.tick();
    const l = h.launchOf('A');
    h.runners['claude-code'].failureScript.set('A', { reason: 'authFailed', detail: 'not logged in' });
    h.runners['claude-code'].die(l.launchId);
    h.advance(1000);
    await h.orch.tick();
    expect(h.store.listEvents({ kind: 'launch.failed', taskId: 'A' })[0]?.payload).toMatchObject({ reason: 'authFailed' });
    const alt = h.store.listEvents({ kind: 'launch.runnerAlternatives', taskId: 'A' });
    expect(alt).toHaveLength(1);
    expect(alt[0]?.payload).toMatchObject({ reason: 'authFailed', runner: 'claude-code', applied: false, alternatives: [{ runner: 'codex', model: 'gpt-6.2-astra', effort: 'high' }] });
    // The retry, if any, keeps the requested runner.
    expect(h.runners.codex.spawned).toEqual([]);
    expect(h.orch.selectionFor('A')).toMatchObject({ runner: 'claude-code' });
  });
});

describe('refresh after installing the runner', () => {
  it('the cached diagnosis holds until a refresh; after it the task launches with its original profile, unchanged', async () => {
    const h = harness(graphOf(task('A', CLAUDE_OPUS_HIGH)), ['codex']);
    await h.orch.tick();
    expect(launches(h, 'A')).toEqual([]);
    h.installed.add(`${BIN}/claude`);
    h.advance(1000);
    await h.orch.tick();
    expect(launches(h, 'A')).toEqual([]);
    const report = await h.orch.refreshRunnerAvailability();
    expect(report.runners.find((r) => r.runner === 'claude-code')).toMatchObject({ status: 'available', resolvedPath: `${BIN}/claude` });
    expect(report.unavailable).toEqual([]);
    expect(h.store.listEvents({ kind: 'runner.availabilityRefreshed' })).toHaveLength(1);
    await h.orch.tick();
    expect(h.launchOf('A')).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' });
    expect(h.runners['claude-code'].spawned.map((l) => l.taskId)).toEqual(['A']);
    expect(h.runners.codex.spawned).toEqual([]);
    expect(h.orch.entry('A').attempts).toBe(0);
  });

  it('a configured command is checked again at once, without a refresh', async () => {
    const h = harness(graphOf(task('A', CLAUDE_OPUS_HIGH)), ['claude-beta']);
    await h.orch.tick();
    expect(launches(h, 'A')).toEqual([]);
    expect(h.orch.setConfig({ runnerCommand: `${BIN}/claude-beta -p --model {model} --effort {effort} < {brief}` })).toMatchObject({ ok: true });
    await h.orch.tick();
    // A found custom program is unknown, not missing: the task launches.
    expect(launches(h, 'A')).toHaveLength(1);
  });
});

describe('mixed mode keeps exact semantics and parks', () => {
  it('parks the launch for a worker; the daemon does not spawn it after the window, spends no attempt, and a claim still takes it', async () => {
    const h = harness(graphOf(task('A', CLAUDE_OPUS_HIGH)), ['codex'], { runner: { mode: 'mixed', claimWindowMs: 1000 } });
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId)).toEqual(['A']);
    h.advance(5000);
    await h.orch.tick();
    h.advance(5000);
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId)).toEqual(['A']);
    expect(h.runners['claude-code'].spawned).toEqual([]);
    expect(h.orch.entry('A').attempts).toBe(0);
    expect(warnings(h, 'A')).toHaveLength(1);
    expect(warnings(h, 'A')[0]?.payload).toMatchObject({ parked: true, applied: false });
    expect(h.orch.status().runnerAvailability.unavailable).toEqual([expect.objectContaining({ runner: 'claude-code', held: 0, parked: 1 })]);
    const c = await h.orch.claim({ workerId: 'w1', runner: 'claude-code' });
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ taskId: 'A' });
    expect(h.store.getLaunch(String(c.body['launchId']))).toMatchObject({ status: 'live', model: 'claude-opus-5-5', effort: 'high' });
  });

  it('pull mode is not checked or held', async () => {
    const h = harness(graphOf(task('A', CLAUDE_OPUS_HIGH)), [], { runner: { mode: 'pull' } });
    await h.orch.tick();
    expect(h.probes).toEqual([]);
    expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId)).toEqual(['A']);
    expect(h.orch.status().runnerAvailability).toMatchObject({ mode: 'pull', unavailable: [] });
  });
});

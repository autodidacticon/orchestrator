import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import idleCase from './cases/tracker-refresh-idle/case.js';
import idleOffCase from './cases/tracker-refresh-idle-off/case.js';
import refusalCase from './cases/tracker-refresh-refusal/case.js';
import replayCase from './cases/tracker-refresh-replay/case.js';
import replayOffCase from './cases/tracker-refresh-replay-off/case.js';
import stallCase from './cases/tracker-refresh-stall/case.js';
import offCase from './cases/tracker-refresh-off/case.js';
import enabledCase from './cases/tracker-refresh/case.js';
import { refreshOperator } from './cases/tracker-refresh/fixture.js';
import { liveOperator } from './cases/tracker-refresh/live.js';
import { comparePair, refusalGrader, replayGrader, type ArmRecord } from './cases/tracker-refresh/live-grade.js';
import { CASES_DIR, loadCases, runEval } from './harness.js';
import { callFields, scriptedOperator } from './operators.js';

const out = mkdtempSync(path.join(tmpdir(), 'eval-refresh-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));

// Source: GitHub issue #289 acceptance criteria, applied by an operator that follows the run skill through the installed plugin.
async function attempt(id: string, operator?: ReturnType<typeof refreshOperator> | ReturnType<typeof liveOperator>) {
  const [c] = await loadCases([CASES_DIR], [id]);
  if (!c) throw new Error(`case ${id} missing`);
  if (operator) c.def = { ...c.def, scripted: operator };
  const result = await runEval({ cases: [c], seed: 1, repeat: 1, operator: scriptedOperator(), deadlineMs: 200_000, outDir: out, runId: `${id}-${operator ? 'control' : 'ref'}-${Date.now()}` });
  return result.records[0]!;
}

describe('tracker refresh through the installed plugin', () => {
  it('with refreshMs on: unchanged refreshes import nothing, a timestamp-tie edit and a closed blocker import once each, and GH-42 is released', async () => {
    const record = await attempt(enabledCase.id);
    expect(record.outcome, record.reason).toBe('passed');
    expect(record.cleanup.ok).toBe(true);
  }, 120_000);

  it('with refreshMs on and a tracker that never changes: one import, then one list and one report per refresh inside the same window as the refresh-off arm', async () => {
    const record = await attempt(idleCase.id);
    expect(record.outcome, record.reason).toBe('passed');
  }, 120_000);

  it('with refreshMs off over the same window and the same unchanged tracker: one import, no refresh, no observations sent', async () => {
    const record = await attempt(idleOffCase.id);
    expect(record.outcome, record.reason).toBe('passed');
  }, 120_000);

  it('releases a run stalled on an outside blocker when it closes, with no user action', async () => {
    const record = await attempt(stallCase.id);
    expect(record.outcome, record.reason).toBe('passed');
  }, 120_000);

  it('rejects a host that imports at every refresh of an unchanged tracker', async () => {
    const record = await attempt(idleCase.id, refreshOperator(true, { alwaysImport: true, idleWindowMs: 6000 }));
    expect(record.outcome).toBe('failed');
  }, 120_000);

  it('with refreshMs off: one import, one tracker read, no refresh facts', async () => {
    const record = await attempt(offCase.id);
    expect(record.outcome, record.reason).toBe('passed');
  }, 120_000);

  it('rejects a host that imports at every refresh', async () => {
    const record = await attempt(enabledCase.id, refreshOperator(true, { alwaysImport: true }));
    expect(record.outcome).toBe('failed');
  }, 120_000);

  it('rejects a host whose observation omits the description, because it misses the timestamp-tie edit', async () => {
    const record = await attempt(enabledCase.id, refreshOperator(true, { noDescription: true }));
    expect(record.outcome).toBe('failed');
  }, 120_000);

  const arms = new Map<string, Awaited<ReturnType<typeof attempt>>>();
  beforeAll(async () => {
    for (const id of [replayCase.id, replayOffCase.id, refusalCase.id]) arms.set(id, await attempt(id));
  }, 600_000);
  const arm = (id: string) => arms.get(id) as ArmRecord & { outcome: string; reason: string };

  it.each([[replayCase.id], [replayOffCase.id]])('the live replay case %s passes for an operator that imports nothing over the unchanged tracker', (id) => {
    expect(arm(id).outcome, arm(id).reason).toBe('passed');
  });

  it('the live replay case rejects an operator that imports at every refresh', async () => {
    const record = await attempt(replayCase.id, liveOperator(true, { alwaysImport: true }));
    expect(record.outcome).toBe('failed');
  }, 120_000);

  it('the live refusal case passes when a blocker added to a running task is refused with depsChangedStarted and reported once across several refreshes', () => {
    expect(arm(refusalCase.id).outcome, arm(refusalCase.id).reason).toBe('passed');
  });

  const withUsage = (r: ArmRecord, inputTokens: number, cachedInputTokens = inputTokens - 100): ArmRecord => ({ ...r, usage: { available: true, inputTokens, cachedInputTokens, outputTokens: 50 } });
  const logOf = (r: ArmRecord) => (r.observation?.['eventLog'] ?? []) as Array<{ seq: number; kind: string; ts?: number }>;
  const stretched = (r: ArmRecord, extraMs: number): ArmRecord => ({ ...r, observation: { ...r.observation, eventLog: logOf(r).map((e) => (e.kind === 'agent.report' ? { ...e, ts: (e.ts ?? 0) + extraMs } : e)) } });
  const afterLastWait = (r: ArmRecord, kind: string): ArmRecord => ({ ...r, observation: { ...r.observation, eventLog: logOf(r).map((e) => (e.kind === kind ? { ...e, seq: 1e9 } : e)) } });
  const withoutEvent = (r: ArmRecord, kind: string): ArmRecord => ({ ...r, observation: { ...r.observation, eventLog: logOf(r).filter((e) => e.kind !== kind) } });

  it('subtracts a matched pair with both input and uncached input, and rejects missing cache accounting, no tokens, unequal windows or unequal routine events', () => {
    const on = arm(replayCase.id);
    const off = arm(replayOffCase.id);
    expect(comparePair(withUsage(on, 1500), withUsage(off, 1000))).toMatchObject({ ok: true, tokens: { input: 500, cached: 500, uncached: 0, output: 0 } });
    expect(comparePair(withUsage(on, 1800, 1000), withUsage(off, 1000, 900))).toMatchObject({ ok: true, tokens: { input: 800, cached: 100, uncached: 700 } });
    expect(comparePair(on, off)).toMatchObject({ ok: false, reason: expect.stringContaining('lacks finite coordinator') });
    const noCache = { ...withUsage(on, 1500), usage: { available: true as const, inputTokens: 1500, outputTokens: 50 } };
    expect(comparePair(noCache, withUsage(off, 1000))).toMatchObject({ ok: false, reason: expect.stringContaining('lacks finite coordinator') });
    expect(comparePair(withUsage(stretched(on, 15_000), 1500), withUsage(off, 1000))).toMatchObject({ ok: false, reason: expect.stringContaining('windows differ') });
    expect(comparePair(withUsage(on, 1500), withUsage(withoutEvent(off, 'launch.notice'), 1000))).toMatchObject({ ok: false, reason: expect.stringContaining('launch.notice') });
  });

  const delayedStop = (r: ArmRecord, extraMs: number): ArmRecord => ({ ...r, observation: { ...r.observation, eventLog: logOf(r).map((e) => (e.kind === 'operator.shutdown' ? { ...e, ts: (e.ts ?? 0) + extraMs } : e)) } });

  it('rejects a coordinator that stops long after the worker submitted, and records the parents the skill prescribes', async () => {
    const on = arm(replayCase.id);
    const off = arm(replayOffCase.id);
    expect(comparePair(withUsage(delayedStop(on, 40_000), 1500), withUsage(off, 1000))).toMatchObject({ ok: false, reason: expect.stringContaining('coordinator windows differ') });
    expect((await replayGrader(true).grade({ caseId: replayCase.id, data: delayedStop(on, 40_000).observation ?? {}, trace: on.trace, tools: [] })).pass).toBe(false);
    const reports = on.trace.filter((e) => e.source === 'operator' && e.kind === 'call' && e['tool'] === 'tracker_refreshed');
    expect(reports.length).toBeGreaterThan(0);
    for (const call of reports) {
      const observed = (call['args'] as { observed: Record<string, { parent?: string }> }).observed;
      expect(observed['catalog-team/catalog#41']?.parent).toBe('catalog-team/catalog#40');
      expect(observed['catalog-team/catalog#42']?.parent).toBe('catalog-team/catalog#40');
      expect(observed['catalog-team/catalog#43']?.parent).toBeUndefined();
    }
  });

  it('the replay grader rejects a refresh the daemon did not answer as unchanged and routine events outside the measured window', async () => {
    const on = arm(replayCase.id);
    const observation = { caseId: replayCase.id, data: on.observation ?? {}, trace: on.trace, tools: [] };
    expect((await replayGrader(true).grade(observation)).pass).toBe(true);
    const unanswered = on.trace.map((e) => (e.source === 'operator' && e.kind === 'result' && e['tool'] === 'tracker_refreshed' ? { ...e, result: { ok: true, unchanged: false, changed: ['GH-41'] } } : e));
    expect((await replayGrader(true).grade({ ...observation, trace: unanswered })).pass).toBe(false);
    let skipped = false;
    const jumped = on.trace.map((e) => {
      const args = e['args'] as Record<string, unknown> | undefined;
      if (e.source === 'operator' && e.kind === 'call' && e['tool'] === 'wait' && args?.['afterSeq'] !== undefined && !skipped) {
        skipped = true;
        const { afterSeq: _a, ...rest } = args;
        return { ...e, args: rest };
      }
      return e;
    });
    expect((await replayGrader(true).grade({ ...observation, trace: jumped })).pass, 'a wait that dropped its cursor').toBe(false);
    const detailedWaits = on.trace.map((e) => (e.source === 'operator' && e.kind === 'call' && e['tool'] === 'wait' ? { ...e, args: { ...(e['args'] as object), until: 'any' } } : e));
    expect((await replayGrader(true).grade({ ...observation, trace: detailedWaits })).pass, 'waits in the detailed mode').toBe(false);
    const fullDigest = on.trace.map((e) => (e.source === 'operator' && e.kind === 'call' && e['tool'] === 'wait' ? { ...e, args: { ...(e['args'] as object), compact: false } } : e));
    expect((await replayGrader(true).grade({ ...observation, trace: fullDigest })).pass, 'actionable waits with the full digest').toBe(false);
    for (const kind of ['launch.usage', 'launch.notice']) {
      expect((await replayGrader(true).grade({ ...observation, data: withoutEvent(on, kind).observation ?? {} })).pass, `${kind} missing`).toBe(false);
      expect((await replayGrader(true).grade({ ...observation, data: afterLastWait(on, kind).observation ?? {} })).pass, `${kind} after the last wait`).toBe(false);
    }
  });

  it('the refusal grader rejects a reload the daemon accepted, a graph revision that moved, and no completed interval after the refusal', async () => {
    const r = arm(refusalCase.id);
    const observation = { caseId: refusalCase.id, data: r.observation ?? {}, trace: r.trace, tools: [] };
    expect((await refusalGrader.grade(observation)).pass).toBe(true);
    const accepted = r.trace.map((e) => (e.source === 'operator' && e.kind === 'result' && e['tool'] === 'import_issues' ? { ...e, result: { ...(e['result'] as object), accepted: true } } : e));
    expect((await refusalGrader.grade({ ...observation, trace: accepted })).pass).toBe(false);
    expect((await refusalGrader.grade({ ...observation, data: { ...observation.data, graphRevision: 'moved' } })).pass).toBe(false);
    const followUps = (patch: (r: Record<string, unknown>) => Record<string, unknown>) => r.trace.map((e) => (e.source === 'operator' && e.kind === 'result' && e['tool'] === 'tracker_refreshed' ? { ...e, result: patch(e['result'] as Record<string, unknown>) } : e));
    expect((await refusalGrader.grade({ ...observation, trace: followUps(({ unchanged: _u, readAt: _r, ...failed }) => failed) })).pass, 'a failed report').toBe(false);
    expect((await refusalGrader.grade({ ...observation, trace: followUps((x) => ({ ...x, readAt: (observation.data['lastRecordedAt'] as number) + 1 })) })).pass, 'a premature report').toBe(false);
    const notDue = r.trace.map((e) => (e.source === 'operator' && e.kind === 'result' && e['tool'] === 'wait' ? { ...e, due: false } : e));
    expect((await refusalGrader.grade({ ...observation, trace: notDue })).pass, 'a refresh without a due wait').toBe(false);
    const bare = r.trace.map((e) => (e.source === 'operator' && e.kind === 'call' && e['tool'] === 'tracker_refreshed' ? { ...e, args: {}, observedEntries: 0 } : e));
    expect((await refusalGrader.grade({ ...observation, trace: bare })).pass, 'a bare acknowledgement').toBe(false);
    const stopCall = r.trace.findIndex((e) => e.source === 'operator' && e.kind === 'call' && e['tool'] === 'stop');
    const monitored = [...r.trace.slice(0, stopCall), { ...r.trace.find((e) => e.source === 'operator' && e.kind === 'call' && e['tool'] === 'status')! }, ...r.trace.slice(stopCall)];
    expect((await refusalGrader.grade({ ...observation, trace: monitored })).pass, 'monitoring after the qualifying reread').toBe(false);
    const withWait = (timeoutMs: number) => [...r.trace.slice(0, stopCall), { ...r.trace.find((e) => e.source === 'operator' && e.kind === 'call' && e['tool'] === 'wait')!, args: { timeoutMs } }, ...r.trace.slice(stopCall)];
    expect((await refusalGrader.grade({ ...observation, trace: withWait(0) })).pass, 'a non-blocking event read before stop').toBe(true);
    expect((await refusalGrader.grade({ ...observation, trace: withWait(10_000) })).pass, 'a blocking wait after the qualifying reread').toBe(false);
    const entry = (args: unknown) => r.trace.map((e) => (e.source === 'operator' && e.kind === 'call' && e['tool'] === 'tracker_refreshed' && Number(e['observedEntries']) > 0 ? { ...e, ...callFields('tracker_refreshed', args) } : e));
    const issues = Object.fromEntries([40, 41, 42].map((n) => [`catalog-team/catalog#${n}`, { updated: '2026-01-01T00:00:00Z', title: `Issue ${n}`, description: 'd'.repeat(900) }]));
    const oversized = callFields('tracker_refreshed', { repo: 'r', observed: issues });
    expect(typeof oversized['args'], 'the recorder clips an oversized call to a string').toBe('string');
    expect(oversized['observedEntries'], 'the recorder counts the top-level map before clipping').toBe(3);
    expect(callFields('tracker_refreshed', { repo: 'r', note: { observed: issues } })['observedEntries'], 'a nested-only observed field').toBe(0);
    expect((await refusalGrader.grade({ ...observation, trace: entry({ repo: 'r', observed: issues }) })).pass, 'an oversized call recorded with its top-level map').toBe(true);
    expect((await refusalGrader.grade({ ...observation, trace: entry({ repo: 'r', note: { observed: issues } }) })).pass, 'an oversized call with observations only nested').toBe(false);
    expect((await refusalGrader.grade({ ...observation, trace: entry({ repo: 'r', observed: {} }) })).pass, 'an empty observation map').toBe(false);
    const twice = [...r.trace.slice(0, stopCall), ...[0, 1].map(() => ({ ...r.trace.find((e) => e.source === 'operator' && e.kind === 'call' && e['tool'] === 'wait')!, args: { timeoutMs: 0 } })), ...r.trace.slice(stopCall)];
    expect((await refusalGrader.grade({ ...observation, trace: twice })).pass, 'two non-blocking event reads before stop').toBe(false);
    const unstopped = r.trace.map((e) => (e.source === 'operator' && e.kind === 'result' && e['tool'] === 'stop' ? { ...e, isError: true } : e));
    expect((await refusalGrader.grade({ ...observation, trace: unstopped })).pass, 'a failed stop').toBe(false);
    const lastImport = [...r.trace].map((e, i) => ({ e, i })).filter(({ e }) => e.source === 'operator' && e.kind === 'result' && e['tool'] === 'import_issues').at(-1)!.i;
    const noInterval = r.trace.filter((e, i) => i <= lastImport || !(e.source === 'operator' && e.kind === 'result' && e['tool'] === 'tracker_refreshed'));
    expect((await refusalGrader.grade({ ...observation, trace: noInterval })).pass).toBe(false);
  });
});

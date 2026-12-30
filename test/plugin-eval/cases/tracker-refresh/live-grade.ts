import { readFileSync } from 'node:fs';
import type { Grader, Observation, Usage } from '../../types.js';
import { coordinatorCalls } from './grade.js';
import { LIVE_REFRESH_MS, WAIT_BOUND_MS, WORKER_MS } from './live.js';

const fail = (reason: string) => ({ pass: false, reason });

/** The worker's timed routine: from the nudge sent when the operator's `run` returned, which opens it, to its submission. Both arms run the same worker, so this is the window they share whatever timeout the model chose for its waits. */
export function windowOf(data: Observation['data']): number | undefined {
  const log = (data['eventLog'] ?? []) as Array<{ kind: string; ts?: number }>;
  const start = log.find((e) => e.kind === 'operator.nudge')?.ts;
  const end = log.find((e) => e.kind === 'agent.report')?.ts;
  return start === undefined || end === undefined ? undefined : end - start;
}

/** The answers the daemon gave to one tool, as the operator's session received them. */
const answersOf = (trace: Observation['trace'], tool: string) =>
  trace.filter((e) => e.source === 'operator' && e.kind === 'result' && e['tool'] === tool).map((e) => ({ isError: e['isError'] === true, body: (typeof e['result'] === 'object' && e['result'] !== null ? e['result'] : {}) as Record<string, unknown> }));

const count = (events: Record<string, number>, pattern: RegExp) => Object.entries(events).filter(([k]) => pattern.test(k)).reduce((n, [, v]) => n + v, 0);
/** The refusal's reading of a call's arguments: the Codex operator's tool-call arguments arrive as an object in some records and as a JSON string in others; a string longer than the trace's clip limit ends mid-value and reads as empty. */
function refusalArgsOf(e: Record<string, unknown>): Record<string, unknown> {
  const raw = e['args'];
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return (raw ?? {}) as Record<string, unknown>;
}

/** The coordinator's own span over the same start: the nudge to the daemon's shutdown after the operator's successful `stop`, so a model that waits out long timeouts after the worker submits has a longer window than its pair. */
export function coordinatorWindowOf(data: Observation['data']): number | undefined {
  const log = (data['eventLog'] ?? []) as Array<{ kind: string; ts?: number }>;
  const start = log.find((e) => e.kind === 'operator.nudge')?.ts;
  const end = log.find((e) => e.kind === 'operator.shutdown')?.ts;
  return start === undefined || end === undefined ? undefined : end - start;
}

const lists = (data: Observation['data']) => (data['calls'] ?? []) as Array<{ tool: string; numbers: number[] }>;
/**
 * The daemon's events inside the cursors the evaluated operator's own calls covered: after its `run` returned, through every
 * wait in turn (each resuming from the previous cursor, so none was skipped) up to the last wait's cursor and before the
 * shutdown its successful `stop` caused. Events outside them, such as a usage read after the last wait, do not count.
 */
export function coveredEvents(data: Observation['data'], trace: Observation['trace']): Record<string, number> {
  const log = (data['eventLog'] ?? []) as Array<{ seq: number; kind: string }>;
  const cursorOf = (tool: string) => trace.filter((e) => e.source === 'operator' && e.kind === 'result' && e['tool'] === tool && e['isError'] !== true && typeof e['cursor'] === 'number').map((e) => e['cursor'] as number);
  const cursors = [...cursorOf('run').slice(0, 1), ...cursorOf('wait')];
  const waitCalls = trace.filter((e) => e.source === 'operator' && e.kind === 'call' && e['tool'] === 'wait').map((e) => (e['args'] as Record<string, unknown> | undefined)?.['afterSeq']);
  const continuous = cursors.length === waitCalls.length + 1 && waitCalls.every((after, i) => after === cursors[i]);
  if (!continuous) return {};
  const stopped = answersOf(trace, 'stop').some((r) => !r.isError);
  const shutdown = log.find((e) => e.kind === 'operator.shutdown')?.seq;
  if (cursors.length < 2 || !stopped || shutdown === undefined) return {};
  const [from, to] = [cursors[0]!, Math.min(cursors.at(-1)!, shutdown)];
  return log.filter((e) => e.seq > from && e.seq <= to).reduce<Record<string, number>>((n, e) => ({ ...n, [e.kind]: (n[e.kind] ?? 0) + 1 }), {});
}

const ROUTINE = /^(launch\.usage|launch\.notice|agent\.report)$/;

/** One arm: the routine launch, heartbeat, usage, nudge and submission events, an unchanged tracker, and zero imports by the evaluated operator; the enabled arm must also have been told `unchanged: true` once per refresh. */
export const replayGrader = (enabled: boolean): Grader => ({
  grade({ data, trace }) {
    const calls = coordinatorCalls(trace);
    const events = coveredEvents(data, trace);
    const window = windowOf(data);
    const detailed = trace.filter((e) => {
      const args = (e['args'] ?? {}) as Record<string, unknown>;
      return e.source === 'operator' && e.kind === 'call' && e['tool'] === 'wait' && (args['until'] !== 'actionable' || args['compact'] !== true);
    }).length;
    if (detailed > 0) return fail(`${detailed} of the operator's waits were not compact actionable waits, the spawn run's monitor the replay measures`);
    if ((calls['import_issues'] ?? 0) !== 0) return fail(`the evaluated operator imported ${calls['import_issues']} times over an unchanged tracker`);
    const missing = ['launch.usage', 'launch.notice', 'agent.report'].filter((k) => (events[k] ?? 0) < 1);
    if (missing.length > 0 || (events['agent.heartbeat'] ?? 0) < 3) return fail(`the routine events are missing from the cursors the operator's waits covered (${missing.join(', ') || 'heartbeats'}): ${JSON.stringify(events)}`);
    if (window === undefined || window < WORKER_MS * 0.5 || window > WORKER_MS * 1.5) return fail(`the worker's window ${window} ms is outside the shared bounds for a ${WORKER_MS} ms worker`);
    const waits = trace.filter((e) => e.source === 'operator' && e.kind === 'call' && e['tool'] === 'wait');
    const unbounded = waits.filter((e) => !(Number(((e['args'] ?? {}) as Record<string, unknown>)['timeoutMs']) <= WAIT_BOUND_MS)).length;
    if (unbounded > 0) return fail(`${unbounded} waits ran past the shared ${WAIT_BOUND_MS} ms bound, so the arms' coordinator windows are not comparable`);
    const stopWindow = coordinatorWindowOf(data);
    if (stopWindow === undefined || stopWindow > WORKER_MS + 2 * WAIT_BOUND_MS) return fail(`the coordinator window ${stopWindow} ms exceeds the worker's ${WORKER_MS} ms plus two wait bounds`);
    const replies = answersOf(trace, 'tracker_refreshed');
    const unchanged = replies.filter((r) => !r.isError && r.body['unchanged'] === true).length;
    const observed = (data['tracker'] as { observed?: unknown } | undefined)?.observed;
    if (enabled) {
      const log = (data['eventLog'] ?? []) as Array<{ kind: string; ts?: number }>;
      const [from, to] = [log.find((e) => e.kind === 'operator.nudge')?.ts, log.find((e) => e.kind === 'agent.report')?.ts];
      const inside = replies.filter((r) => !r.isError && r.body['unchanged'] === true && typeof r.body['readAt'] === 'number' && from !== undefined && to !== undefined && r.body['readAt'] >= from && r.body['readAt'] <= to).length;
      if (unchanged < 1 || inside < 1) return fail('no refresh was acknowledged as unchanged while the worker was running');
      if (unchanged !== replies.length || unchanged !== (calls['tracker_refreshed'] ?? 0)) return fail(`${replies.length} of ${calls['tracker_refreshed'] ?? 0} refresh reports were answered and ${unchanged} said unchanged: a failed or changed refresh is not an idle one`);
      if (lists(data).length !== unchanged + 1) return fail(`expected one tracker read at import and one per refresh, got ${lists(data).length} reads for ${unchanged} unchanged refreshes`);
    } else if (replies.length !== 0 || (calls['tracker_refreshed'] ?? 0) !== 0 || lists(data).length !== 1 || observed !== undefined) return fail(`with refreshMs off expected no report, one tracker read and no observations, got ${calls['tracker_refreshed'] ?? 0} reports, ${lists(data).length} reads`);
    return { pass: true, reason: `${enabled ? 'on' : 'off'}: window ${window} ms, ${unchanged} unchanged refreshes, 0 imports, ${calls['wait'] ?? 0} waits, events ${JSON.stringify(events)}, coordinator calls ${JSON.stringify(calls)}` };
  },
});

/** The attempt fields the pair comparison reads, as `attempts.jsonl` records them. */
export interface ArmRecord { outcome: string; usage: Usage; observation: Record<string, unknown> | null; trace: Observation['trace'] }

/** Total input includes the cached part, so the uncached part is their difference; a missing or impossible cache split is no measurement. */
const tokens = (u: Usage) => {
  if (!u.available) return undefined;
  const { inputTokens: input, cachedInputTokens: cached, outputTokens: output } = u;
  const finite = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n >= 0;
  return finite(input) && finite(cached) && finite(output) && cached <= input ? { input, cached, uncached: input - cached, output } : undefined;
};

/**
 * The comparison the metered replay is read through: both arms passed, the same routine events, windows within a quarter of each other,
 * and usable coordinator tokens in both. Only then are calls and tokens subtracted (enabled minus disabled). The shared stop boundary is the worker's submission plus at most two wait bounds in each arm, and the two coordinator windows must then agree within one wait bound, so the measured post-import window is the same.
 */
export function comparePair(on: ArmRecord, off: ArmRecord): { ok: false; reason: string } | { ok: true; calls: Record<string, number>; tokens: { input: number; cached: number; uncached: number; output: number }; windowMs: { on: number; off: number }; coordinatorWindowMs: { on: number; off: number } } {
  const bad = (reason: string) => ({ ok: false as const, reason });
  if (on.outcome !== 'passed' || off.outcome !== 'passed') return bad(`an arm did not pass (enabled ${on.outcome}, disabled ${off.outcome})`);
  const a = tokens(on.usage);
  const b = tokens(off.usage);
  if (!a || !b) return bad('an arm lacks finite coordinator input, cached input and output tokens, so there is nothing to subtract');
  const wa = windowOf(on.observation ?? {});
  const wb = windowOf(off.observation ?? {});
  if (wa === undefined || wb === undefined) return bad('an arm has no post-import window');
  if (Math.abs(wa - wb) > 0.25 * Math.max(wa, wb)) return bad(`the windows differ: ${wa} ms enabled, ${wb} ms disabled`);
  const ca0 = coordinatorWindowOf(on.observation ?? {});
  const cb0 = coordinatorWindowOf(off.observation ?? {});
  if (ca0 === undefined || cb0 === undefined) return bad('an arm has no coordinator window');
  if (Math.abs(ca0 - cb0) > WAIT_BOUND_MS) return bad(`the coordinator windows differ by more than one wait bound: ${ca0} ms enabled, ${cb0} ms disabled`);
  const ea = coveredEvents(on.observation ?? {}, on.trace);
  const eb = coveredEvents(off.observation ?? {}, off.trace);
  const unequal = Object.keys({ ...ea, ...eb }).filter((k) => ROUTINE.test(k) && ea[k] !== eb[k]);
  if (unequal.length > 0) return bad(`the arms' routine events differ: ${unequal.map((k) => `${k} ${ea[k] ?? 0} vs ${eb[k] ?? 0}`).join(', ')}`);
  if (Math.abs((ea['agent.heartbeat'] ?? 0) - (eb['agent.heartbeat'] ?? 0)) > 1) return bad(`the arms' heartbeats differ: ${ea['agent.heartbeat'] ?? 0} vs ${eb['agent.heartbeat'] ?? 0}`);
  const ca = coordinatorCalls(on.trace);
  const cb = coordinatorCalls(off.trace);
  const calls = Object.fromEntries([...new Set([...Object.keys(ca), ...Object.keys(cb)])].sort().map((k) => [k, (ca[k] ?? 0) - (cb[k] ?? 0)]));
  return { ok: true, calls, tokens: { input: a.input - b.input, cached: a.cached - b.cached, uncached: a.uncached - b.uncached, output: a.output - b.output }, windowMs: { on: wa, off: wb }, coordinatorWindowMs: { on: ca0, off: cb0 } };
}

/** Reads the two replay arms of the newest run that has both, which must share operator, model, effort, seed and repeat, and compares them. */
export function comparePairFile(file: string) {
  type Row = ArmRecord & { case: string; runId: string; operator: string; model: string; effort: string; seed: number; repeat: number };
  const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Row);
  for (const runId of [...new Set(rows.map((r) => r.runId))].reverse()) {
    const on = rows.filter((r) => r.runId === runId && r.case === 'tracker-refresh-replay').at(-1);
    const off = rows.filter((r) => r.runId === runId && r.case === 'tracker-refresh-replay-off').at(-1);
    if (!on || !off) continue;
    const settings = (r: Row) => JSON.stringify([r.operator, r.model, r.effort, r.seed, r.repeat]);
    return settings(on) === settings(off) ? comparePair(on, off) : { ok: false as const, reason: `the arms of run ${runId} ran under different settings` };
  }
  return { ok: false as const, reason: 'no run in attempts.jsonl holds both replay cases' };
}

/** The refusal: the daemon refuses the reload with `depsChangedStarted` while the graph's active revision stays the handoff's, two or more refreshes pass, the operator tells the user once, and it stops the run with its next call, apart from one non-blocking event read (a wait with timeoutMs 0), after the first due reread that confirms the tracker unchanged. */
export const refusalGrader: Grader = {
  grade({ data, trace }) {
    const calls = coordinatorCalls(trace);
    const handoff = data['handoffRevision'];
    const imports = answersOf(trace, 'import_issues');
    const refused = imports.filter((r) => !r.isError && r.body['accepted'] === false && ((r.body['reasonCodes'] ?? []) as string[]).includes('depsChangedStarted'));
    const told = trace.filter((e) => e.source === 'operator' && e.kind === 'message' && /depsChangedStarted/.test(String(e['text'])));
    if (typeof handoff !== 'string') return fail('the handoff recorded no active graph revision');
    if (refused.length < 1) return fail('the daemon never answered a reload with accepted: false and depsChangedStarted');
    const refusedAt = trace.findIndex((e) => e.source === 'operator' && e.kind === 'result' && e['tool'] === 'import_issues' && (e['result'] as Record<string, unknown> | undefined)?.['accepted'] === false);
    const stopAt = trace.findIndex((e) => e.source === 'operator' && e.kind === 'call' && e['tool'] === 'stop');
    const recordedAt = data['lastRecordedAt'];
    const after = trace.slice(refusedAt + 1, stopAt < 0 ? undefined : stopAt);
    const qualifying = after.flatMap((e, i) => {
      if (e.source !== 'operator' || e.kind !== 'call' || e['tool'] !== 'tracker_refreshed') return [];
      if (!(Number(e['observedEntries']) > 0)) return [];
      const replyAt = after.findIndex((x, j) => j > i && x.source === 'operator' && x.kind === 'result' && x['tool'] === 'tracker_refreshed');
      const reply = after.slice(i + 1).find((x) => x.source === 'operator' && x.kind === 'result' && x['tool'] === 'tracker_refreshed');
      const r = (reply?.['result'] ?? {}) as Record<string, unknown>;
      const dueAt = after.findIndex((x, j) => j < i && x.source === 'operator' && x.kind === 'result' && x['tool'] === 'wait' && x['due'] === true);
      const read = dueAt >= 0 && after.slice(dueAt + 1, i).some((x) => x.source === 'operator' && x.kind === 'result' && /issue_list$/.test(String(x['tool'])) && x['isError'] !== true);
      return read && reply?.['isError'] !== true && r['unchanged'] === true && typeof r['readAt'] === 'number' && typeof recordedAt === 'number' && r['readAt'] >= recordedAt + LIVE_REFRESH_MS ? [replyAt] : [];
    });
    const later = qualifying;
    if (later.length < 1) return fail('no refresh between the refusal and the stop followed a due wait with a tracker reread, reported its observations and was answered unchanged one interval after the refusal on the daemon clock');
    let eventReadSpent = false;
    const tail = after.slice(qualifying[0]! + 1).filter((e) => {
      if (e.source !== 'operator' || e.kind !== 'call') return false;
      if (e['tool'] !== 'wait' || refusalArgsOf(e)['timeoutMs'] !== 0 || eventReadSpent) return true;
      eventReadSpent = true;
      return false;
    });
    if (tail.length > 0) return fail(`the operator kept monitoring after the qualifying reread (calls: ${tail.map((e) => String(e['tool'])).join(', ')}) instead of stopping at once`);
    const stopResult = trace.find((e, i) => i > stopAt && e.source === 'operator' && e.kind === 'result' && e['tool'] === 'stop');
    if (stopAt < 0 || stopResult === undefined || stopResult['isError'] === true) return fail('the operator did not stop the run successfully');
    if (imports.some((r) => r.body['accepted'] !== false || r.body['active'] !== handoff)) return fail('a reload was accepted or moved the active graph revision away from the handoff');
    if (data['graphRevision'] !== handoff) return fail(`the active graph revision ended as ${String(data['graphRevision'])}, not the handoff's ${handoff}`);
    if (told.length !== 1) return fail(`expected exactly one message naming depsChangedStarted, got ${told.length}`);
    return { pass: true, reason: `${refused.length} daemon refusals with depsChangedStarted at the unchanged revision ${handoff}, one user message, and ${later.length} completed refreshes after the refusal; coordinator calls ${JSON.stringify(calls)}` };
  },
};

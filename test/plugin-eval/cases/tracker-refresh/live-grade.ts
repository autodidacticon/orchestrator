import type { Grader, Observation } from '../../types.js';
import { coordinatorCalls } from './grade.js';
import { WORKER_MS } from './live.js';

const fail = (reason: string) => ({ pass: false, reason });

/** From the previous operator's handoff to the evaluated operator's last call: the window both arms of a pair share, because the scripted worker's duration ends it. */
export function windowOf(trace: Observation['trace']): number | undefined {
  const start = trace.find((e) => e.source === 'fixture' && e.kind === 'prelude.end')?.atMs;
  const end = [...trace].reverse().find((e) => e.source === 'operator' && e.kind === 'call')?.atMs;
  return start === undefined || end === undefined ? undefined : end - start;
}

const count = (events: Record<string, number>, pattern: RegExp) => Object.entries(events).filter(([k]) => pattern.test(k)).reduce((n, [, v]) => n + v, 0);
const lists = (data: Observation['data']) => (data['calls'] ?? []) as Array<{ tool: string; numbers: number[] }>;
const eventsOf = (data: Observation['data']) => (data['events'] ?? {}) as Record<string, number>;

/** The pair: the same routine events and window, an unchanged tracker, and zero imports by the evaluated operator; the enabled arm must also have refreshed. */
export const replayGrader = (enabled: boolean): Grader => ({
  grade({ data, trace }) {
    const calls = coordinatorCalls(trace);
    const events = eventsOf(data);
    const window = windowOf(trace);
    if ((calls['import_issues'] ?? 0) !== 0) return fail(`the evaluated operator imported ${calls['import_issues']} times over an unchanged tracker`);
    if (count(events, /^launch\.created$/) < 1 || count(events, /^agent\.heartbeat$/) < 3 || count(events, /^agent\.report$/) < 1) return fail(`the routine launch, heartbeat and submission events are missing: ${JSON.stringify(events)}`);
    if (window === undefined || window < WORKER_MS * 0.5 || window > WORKER_MS * 2.5) return fail(`the post-import window ${window} ms is outside the shared bounds for a ${WORKER_MS} ms worker`);
    const confirmations = calls['tracker_refreshed'] ?? 0;
    const observed = (data['tracker'] as { observed?: unknown } | undefined)?.observed;
    if (enabled) {
      if (confirmations < 1) return fail('no refresh ran inside the window');
      if (lists(data).length !== confirmations + 1) return fail(`expected one tracker read at import and one per refresh, got ${lists(data).length} reads for ${confirmations} reports`);
    } else if (confirmations !== 0 || lists(data).length !== 1 || observed !== undefined) return fail(`with refreshMs off expected no report, one tracker read and no observations, got ${confirmations} reports, ${lists(data).length} reads`);
    return { pass: true, reason: `${enabled ? 'on' : 'off'}: window ${window} ms, ${confirmations} refresh reports, 0 imports, ${calls['wait'] ?? 0} waits, events ${JSON.stringify(events)}, coordinator calls ${JSON.stringify(calls)}` };
  },
});

/** The refusal: two or more refreshes see the new blocker on a running task, the reload is refused, and the operator tells the user once. */
export const refusalGrader: Grader = {
  grade({ data, trace }) {
    const calls = coordinatorCalls(trace);
    const told = trace.filter((e) => e.source === 'operator' && e.kind === 'message' && /depsChangedStarted/.test(String(e['text'])));
    if ((calls['tracker_refreshed'] ?? 0) < 2) return fail(`fewer than two refreshes ran (${calls['tracker_refreshed'] ?? 0})`);
    if ((calls['import_issues'] ?? 0) < 1) return fail('the operator never tried the reload');
    if (told.length !== 1) return fail(`expected exactly one message naming depsChangedStarted, got ${told.length}`);
    const recordedBlocker = JSON.stringify(data['tracker'] ?? {}).includes('GH-44');
    if (recordedBlocker) return fail('the refused blocker reached the recorded tracker');
    return { pass: true, reason: `one refusal message across ${calls['tracker_refreshed']} refreshes and ${calls['import_issues']} import attempts; coordinator calls ${JSON.stringify(calls)}` };
  },
};

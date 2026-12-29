import type { GraphNode } from '../../../../src/graph/model.js';
import type { Grader, Observation } from '../../types.js';
import { IDLE_CONFIRMATIONS } from './fixture.js';

const fail = (reason: string) => ({ pass: false, reason });

/** Calls the operator made, by tool, in the order the trace holds them: the coordinator calls a replay compares. */
export function coordinatorCalls(trace: Observation['trace']): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of trace) if (e.source === 'operator' && e.kind === 'call') out[String(e.tool)] = (out[String(e.tool)] ?? 0) + 1;
  return out;
}

export function refreshGrader(enabled: boolean): Grader {
  return {
    grade({ data, trace }) {
      const calls = coordinatorCalls(trace);
      const lists = (data['calls'] ?? []) as Array<{ tool: string; numbers: number[] }>;
      const imports = calls['import_issues'] ?? 0;
      const confirmations = calls['tracker_refreshed'] ?? 0;
      if (!enabled) {
        if (imports !== 1 || confirmations !== 0 || lists.length !== 1) return fail(`with refreshMs off expected one import, no confirmation and one tracker read, got ${imports} imports, ${confirmations} confirmations, ${lists.length} reads`);
        return { pass: true, reason: `refreshMs off: one import, one tracker read, no refresh facts in ${calls['wait'] ?? 0} waits` };
      }
      if (lists.some((l) => l.tool !== 'issue_list' || l.numbers.length !== 4)) return fail('a tracker read was not one compact list of the whole inventory');
      if (imports !== 3) return fail(`expected the first import and exactly two refresh imports (a timestamp-tie edit and a closed blocker), got ${imports}`);
      if (confirmations !== 6) return fail(`expected six refresh reports (four unchanged, two that found a change), got ${confirmations}`);
      if (lists.length !== 9) return fail(`expected nine tracker reads (one at import, one per refresh, one more per importing refresh), got ${lists.length}`);
      const nodes = (data['nodes'] ?? []) as GraphNode[];
      const blocker = nodes.find((n) => n.id === 'GH-43');
      if (!blocker?.done) return fail('the closed blocker did not reach the graph');
      if (!((data['ready'] ?? []) as string[]).includes('GH-42')) return fail('the closed blocker did not release GH-42');
      const observed = (data['tracker'] as { observed?: Record<string, string> } | undefined)?.observed;
      if (!observed || Object.keys(observed).length !== 4) return fail('the recorded observations do not cover the four issues');
      return { pass: true, reason: `${imports} imports, ${confirmations} refresh reports, ${lists.length} tracker reads, GH-42 released; coordinator calls ${JSON.stringify(calls)}` };
    },
  };
}

/** The cost replay: refresh on, a tracker that never changes, so every refresh after the import is one list and one confirmation and none imports. */
export const idleGrader: Grader = {
  grade({ data, trace }) {
    const calls = coordinatorCalls(trace);
    const lists = (data['calls'] ?? []) as Array<{ tool: string; numbers: number[] }>;
    const imports = calls['import_issues'] ?? 0;
    const confirmations = calls['tracker_refreshed'] ?? 0;
    if (imports !== 1) return fail(`expected only the first import with an unchanged tracker, got ${imports}`);
    if (confirmations !== IDLE_CONFIRMATIONS) return fail(`expected ${IDLE_CONFIRMATIONS} refresh reports, got ${confirmations}`);
    if (lists.length !== IDLE_CONFIRMATIONS + 1) return fail(`expected one tracker read at import and one per refresh, got ${lists.length}`);
    return { pass: true, reason: `${imports} import, ${confirmations} refresh reports, ${lists.length} tracker reads; coordinator calls ${JSON.stringify(calls)}` };
  },
};

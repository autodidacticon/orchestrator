import type { GraphNode } from '../../../../src/graph/model.js';
import type { Grader, Observation } from '../../types.js';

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
        if ((data['tracker'] as { observed?: unknown } | undefined)?.observed !== undefined) return fail('with refreshMs off the import carried tracker.observed');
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

/** The unchanged-tracker pair: the same fixed number of waits with refresh on and off. With it on, every refresh after the import is one list and one report and none imports; with it off nothing refreshes. Both arms record their coordinator calls for the comparison. */
export const idleGrader = (enabled: boolean): Grader => ({
  grade({ data, trace }) {
    const calls = coordinatorCalls(trace);
    const lists = (data['calls'] ?? []) as Array<{ tool: string; numbers: number[] }>;
    const imports = calls['import_issues'] ?? 0;
    const confirmations = calls['tracker_refreshed'] ?? 0;
    const observed = (data['tracker'] as { observed?: unknown } | undefined)?.observed;
    if (imports !== 1) return fail(`expected only the first import with an unchanged tracker, got ${imports}`);
    if (!enabled) {
      if (confirmations !== 0 || lists.length !== 1) return fail(`with refreshMs off expected no report and one tracker read, got ${confirmations} reports and ${lists.length} reads`);
      if (observed !== undefined) return fail('with refreshMs off the import carried tracker.observed');
      return { pass: true, reason: `refreshMs off: ${calls['wait'] ?? 0} waits, coordinator calls ${JSON.stringify(calls)}` };
    }
    if (confirmations < 1) return fail('no refresh fell due inside the window');
    if (lists.length !== confirmations + 1) return fail(`expected one tracker read at import and one per refresh, got ${lists.length} reads for ${confirmations} reports`);
    return { pass: true, reason: `${imports} import, ${confirmations} refresh reports, ${lists.length} tracker reads in ${calls['wait'] ?? 0} waits; coordinator calls ${JSON.stringify(calls)}` };
  },
});

/** The stall case: the epic's only child waits on an outside issue, the run stalls, the issue closes, and the next refresh imports once and releases the child with no user action. */
export const stallGrader: Grader = {
  grade({ data, trace }) {
    const calls = coordinatorCalls(trace);
    const lists = (data['calls'] ?? []) as Array<{ tool: string; numbers: number[] }>;
    const imports = calls['import_issues'] ?? 0;
    if (imports !== 2) return fail(`expected the first import and one refresh import, got ${imports}`);
    if (lists.some((l) => l.numbers.length !== 3)) return fail('a tracker read was not one compact list of the whole inventory');
    const nodes = (data['nodes'] ?? []) as GraphNode[];
    if (!nodes.find((n) => n.id === 'GH-43')?.done) return fail('the closed blocker did not reach the graph');
    const epic = nodes.find((n) => n.id === 'GH-40');
    if (!epic?.deps.includes('GH-42') || epic.deps.includes('GH-43')) return fail('GH-42 should be the epic\'s only member and GH-43 an outside dependency of it, not a member');
    if (!nodes.find((n) => n.id === 'GH-42')?.deps.includes('GH-43')) return fail('GH-42 does not depend on the outside issue');
    if (!((data['ready'] ?? []) as string[]).includes('GH-42')) return fail('the closed blocker did not release GH-42');
    return { pass: true, reason: `stalled, then released by ${imports} imports and ${calls['tracker_refreshed'] ?? 0} refresh reports; coordinator calls ${JSON.stringify(calls)}` };
  },
};

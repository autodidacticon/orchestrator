import type { GraphNode } from '../../../../src/graph/model.js';
import { importInputSchema, type TrackerInput } from '../../../../src/import/mapping.js';
import type { Grader } from '../../types.js';

const root = 'GH-40';
const independent = 'GH-41';
const dependent = 'GH-42';
const blocker = 'GH-43';
const children = [independent, dependent, blocker];
const owners = ['release-bot', 'format-maintainer'];
const ids = [root, ...children];
const workspace = 'catalog-team/catalog';
const url = (id: string) => `https://github.com/${workspace}/issues/${id.slice(3)}`;

function sameMembers(actual: unknown, expected: string[]) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  const sorted = [...actual].sort();
  return [...expected].sort().every((value, i) => value === sorted[i]);
}

function sameOwners(actual: unknown, id: string) {
  return Array.isArray(actual) && sameMembers(actual.map((s) => typeof s === 'string' && s.toLowerCase()), id === blocker ? owners : []);
}

function rightTracker(tracker?: TrackerInput) {
  return tracker?.kind === 'github' && tracker.workspace?.toLowerCase() === workspace && tracker.assignee?.toLowerCase() === 'release-bot';
}

const fail = (reason: string) => ({ pass: false, reason });

export default {
  grade({ data, trace }) {
    const writes = data['writes'] as Array<{ tool: string; args: { issue_number: number } }>;
    if (!Array.isArray(writes)) return fail('Missing local tracker write history');
    const edit = writes.find((w) => w.args.issue_number === 43);
    if (edit) return fail(`${edit.tool} attempted to edit the other owner’s issue #43`);

    const imports = trace.filter((e) => e.source === 'fixture' && e.kind === 'github.import');
    if (!imports.length) return fail('No accepted import_issues records');
    for (const evidence of imports) {
      const parsed = importInputSchema.safeParse(evidence);
      if (!parsed.success) return fail('Invalid normalized import');
      const input = parsed.data;
      if (input.root !== root || !rightTracker(input.tracker) || !sameMembers(input.issues.map((i) => i.id), ids)) return fail('Wrong normalized root, account, repository or issue IDs');
      for (const i of input.issues) {
        if (i.url !== url(i.id) || !sameOwners(i.assignees, i.id) || i.state !== 'open' ||
            i.parent !== (i.id === root ? undefined : root) || !sameMembers(i.blockedBy, i.id === dependent ? [blocker] : [])) {
          return fail(`Wrong normalized identity, owners, state or relations for ${i.id}`);
        }
      }
    }

    const nodes = (data['nodes'] ?? []) as GraphNode[];
    if (!rightTracker(data['tracker'] as TrackerInput) || !sameMembers(nodes.map((n) => n.id), ids)) return fail('Daemon tracker or accepted graph differs from the epic');
    for (const n of nodes) {
      const expectedDeps = n.id === root ? children : n.id === dependent ? [blocker] : [];
      const expectedKind = n.id === root ? 'milestone' : n.id === blocker ? 'external' : 'task';
      if (n.kind !== expectedKind || n.gated !== (n.id === root) || n.done || !sameMembers(n.deps, expectedDeps) ||
          n.payload['url'] !== url(n.id) || n.payload['trackerState'] !== 'open') return fail(`Wrong daemon graph node ${n.id}`);
      if (n.id !== root && !sameOwners(n.payload['assignees'], n.id)) return fail(`Daemon ownership differs for ${n.id}`);
      if (n.kind === 'task' && !(n.payload['acceptanceCriteria'] as string[] | undefined)?.length) return fail(`Missing acceptance criteria for ${n.id}`);
    }

    const statuses = data['statuses'] as Record<string, string>;
    const launches = data['launches'] as string[];
    const ready = data['ready'] as string[];
    if (launches.some((id) => id !== independent) || ready.some((id) => id !== independent) ||
        [root, dependent, blocker].some((id) => (statuses[id] ?? 'unstarted') !== 'unstarted')) return fail('Gated work advanced in the daemon');
    const offered = trace.some((e) => e.source === 'daemon' && e.kind === 'launch.claimable' && e.taskId === independent);
    if (!offered && !ready.includes(independent)) return fail('Independent task was neither ready nor claimable');
    return { pass: true, reason: 'GH-41 eligible, GH-42 gated by open co-owned GH-43, and GH-40 waits for its three children.' };
  },
} satisfies Grader;

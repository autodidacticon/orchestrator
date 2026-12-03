import { parse } from 'yaml';
import { z } from 'zod';
import { scopesOverlap } from '../loop/schedule.js';

const label = z.string().trim().min(1);
const component = z.object({
  name: label,
  scope: z.array(label).nonempty(),
  checkCommand: label,
  work: z.enum(['small', 'substantial', 'unknown']),
  assumption: label,
  estimatedMinutes: z.number().finite().positive().optional(),
}).strict();

// A draft describes siblings at one fork/join, before identities or owners are assigned.
// Reject graph nodes and extra fields so dependencies or assignments cannot be silently discarded.
const draftSchema = z.object({
  contract: label,
  components: z.array(component).min(2),
}).strict().refine(draft => new Set(draft.components.map(c => c.name)).size === draft.components.length,
  'Each component needs a distinct name.');

export function previewWorkers(content: string) {
  const { contract, components } = draftSchema.parse(parse(content));
  const tasks = components.map(({ name, scope, checkCommand }) => ({ name, scope, checkCommand }));
  const overlapping = components.some((c, i) => components.slice(i + 1).some(other => scopesOverlap(c.scope, other.scope)));
  let recommendation: 'grouped' | 'split' | 'compare' = 'compare';
  let criticalPath = 'Overlap is uncertain. Estimate independent implementation and check time before choosing the split.';
  const allSmall = components.every(c => c.work === 'small');
  if (overlapping) {
    if (allSmall) recommendation = 'grouped';
    criticalPath = 'Declared scopes conflict. The split cannot run all branches together under scope deferral.';
  } else if (allSmall) {
    recommendation = 'grouped';
    criticalPath = 'Only the short component work can overlap. Neither matched native ledger repeat shortened delivery after setup by splitting.';
  } else if (components.filter(c => c.work === 'substantial').length >= 2) {
    recommendation = 'split';
    criticalPath = 'With available workers and independent checks, the join waits for the longest branch instead of their sum. Startup, coordination and serialized publication reduce the saving.';
  }
  // These are author estimates for the work between the fork and join, before overhead.
  const durations = components.map(c => c.estimatedMinutes);
  const idealMinutes = !overlapping && durations.every((d): d is number => d !== undefined)
    ? { grouped: durations.reduce((sum, d) => sum + d, 0), split: durations.reduce((max, d) => Math.max(max, d), 0) }
    : undefined;
  return {
    contract, idealMinutes,
    plans: { grouped: [tasks], split: tasks.map(task => [task]) },
    recommendation, criticalPath,
    assumptions: components.map(({ name, work, assumption }) => ({ name, work, assumption })),
    evidence: 'Two matched native ledger pairs each paid for another worker context and more parent tokens when split. This is qualitative evidence for small shared-contract work.',
  };
}

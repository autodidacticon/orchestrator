/** Ownership is confirmed by the external drainer before a new launch is prepared. */
import { z } from 'zod';
import type { Orchestrator } from '../loop/orchestrator.js';
import type { OutboxEffect, Store, TrackerRecord } from '../state/store.js';
import { trackerOf } from '../state/store.js';
import { hasTrackerIdentity, trackerEnabled } from './policy.js';
import { hasOtherAssignee } from './identity.js';

const key = (taskId: string): string => `trackerOwnership:${taskId}`;

export function clearOwnership(store: Store, taskId: string): void {
  if (store.getKv(key(taskId))) store.setKv(key(taskId), '');
}

function context(o: Orchestrator, taskId: string): string {
  const tracker = trackerOf(o.store);
  return JSON.stringify([o.graphRev(), tracker?.kind, tracker?.workspace, tracker?.assignee, o.store.listLaunches({ taskId }).at(-1)?.launchId]);
}

export function ownershipRequestCurrent(o: Orchestrator, effect: OutboxEffect): boolean {
  if (!o.hasGraph() || effect.kind !== 'assign') return false;
  const node = o.graph().nodes.get(effect.taskId);
  return node?.kind === 'task' && hasTrackerIdentity(node) && o.entry(node.id).status.kind === 'unstarted'
    && trackerEnabled(o.config, o.store) && !!trackerOf(o.store)?.assignee
    && o.store.getKv(key(node.id)) === String(effect.id) && effect.payload['context'] === context(o, node.id);
}

const resultSchema = z.object({
  assigned: z.boolean(),
  assignees: z.array(z.string().trim().min(1)),
  reason: z.string().trim().min(1).optional(),
});

/** Reject generic/skipped acks: only verified sole ownership opens admission. */
export function assignmentResultError(effect: OutboxEffect, result: unknown, kind?: TrackerRecord['kind']): string | undefined {
  const parsed = resultSchema.safeParse(result);
  if (!parsed.success) return 'assignment result requires assigned, assignees, and a reason when not assigned';
  const r = parsed.data;
  if (!r.assigned) return r.reason ? undefined : 'assignment conflict requires a reason';
  const target = String(effect.payload['assignee']);
  if (r.assignees.length !== 1 || hasOtherAssignee(r.assignees, target, kind)) return 'assignment success must confirm only the requested assignee';
  return undefined;
}

/** Do not expose obsolete requests to a new drainer after graph, task or tracker changes. */
export function reconcileOwnership(o: Orchestrator): void {
  for (const effect of o.store.listOutbox({ status: 'pending' })) {
    if (effect.kind !== 'assign' || ownershipRequestCurrent(o, effect)) continue;
    o.store.transaction(() => {
      const result = { assigned: false, assignees: [], reason: 'obsolete ownership request' };
      o.store.appendEvent({ kind: 'tracker.assignmentObsolete', taskId: effect.taskId, payload: { effectId: effect.id } }, o.now());
      o.store.ackOutbox(effect.id, result, o.now());
    });
  }
}

export function ownershipPending(o: Orchestrator): string[] {
  if (!o.hasGraph()) return [];
  const pending: string[] = [];
  for (const node of o.graph().nodes.values()) {
    const id = Number(o.store.getKv(key(node.id)));
    const effect = id ? o.store.getOutbox(id) : undefined;
    if (effect && ownershipRequestCurrent(o, effect)) pending.push(node.id);
  }
  return pending;
}

/** Called only after scheduling and brief validation, before any worktree or launch. */
export function ensureOwnership(o: Orchestrator, taskId: string): boolean {
  const tracker = trackerOf(o.store);
  const node = o.requireNode(taskId);
  if (!tracker?.assignee || !hasTrackerIdentity(node)) return true;
  const block = (message: string): false => {
    o.transition(taskId, { kind: 'blocked', reason: { kind: 'needsAccess', message } }, 'orchestrator', 'trackerOwnership');
    return false;
  };
  if (!trackerEnabled(o.config, o.store)) return block('Issue ownership requires tracker sync; enable it before unblocking this task.');
  const id = Number(o.store.getKv(key(taskId)));
  const effect = id ? o.store.getOutbox(id) : undefined;
  if (effect && ownershipRequestCurrent(o, effect)) {
    if (effect.status === 'pending') return false;
    if (effect.status === 'failed') return block(`Issue assignment failed: ${effect.error ?? 'tracker rejected assignment'}. Resolve it and unblock to retry.`);
    const error = assignmentResultError(effect, effect.result, tracker.kind);
    const result = resultSchema.safeParse(effect.result);
    if (!error && result.success && result.data.assigned) return true;
    return block(`Issue ownership not confirmed: ${error ?? (result.success ? result.data.reason : 'invalid acknowledgement')}. Resolve ownership and unblock to check again.`);
  }
  o.store.transaction(() => {
    const now = o.now();
    const seq = o.store.appendEvent({ kind: 'tracker.assignmentRequested', taskId, payload: { assignee: tracker.assignee } }, now);
    const effectId = o.store.insertOutbox({
      sourceSeq: seq, taskId, kind: 'assign', createdAt: now,
      payload: { issue: taskId, ...(node.payload['url'] ? { url: node.payload['url'] } : {}), assignee: tracker.assignee, context: context(o, taskId) },
    });
    if (effectId === undefined) throw new Error('assignment request event must have a unique outbox effect');
    o.store.setKv(key(taskId), String(effectId));
  });
  return false;
}

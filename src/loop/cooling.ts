/**
 * Slot and scope accounting for launches on an exhausted pool. A task whose pre-start launch is held by its pool holds no
 * slot and no scope, so other pools' work runs; at the reset it must win a slot and scope back before it starts.
 * See specs/scheduling-policy "A held pool costs nothing else".
 */
import { activeHolds, type ExhaustedPool } from '../limits/index.js';
import { destinationCapacity } from '../launch/dispatch.js';
import type { Id } from '../graph/model.js';
import type { Launch } from '../state/store.js';
import type { Orchestrator } from './orchestrator.js';

const COOLED = 'limit.cooled';

const readCooled = (o: Orchestrator): string[] => JSON.parse(o.store.getKv(COOLED) ?? '[]') as string[];

const PRESTART = ['claimable', 'preparing', 'launching'] as const;

/** The tasks whose launch has not started and draws from an exhausted pool, reservations included. */
export function coolingTasks(o: Orchestrator, holds: ReadonlyMap<string, ExhaustedPool> = activeHolds(o.store, o.now())): Set<Id> {
  const out = new Set<Id>();
  if (!holds.size) return out;
  for (const l of o.store.listLaunches({ status: [...PRESTART] })) if (o.launchHold(l, holds)) out.add(l.taskId);
  return out;
}

/** Record, once per tick, the pre-start launches held now, and forget those that started or ended. */
export function noteCooled(o: Orchestrator, holds: ReadonlyMap<string, ExhaustedPool>): void {
  const was = new Set(readCooled(o));
  const prestart = o.store.listLaunches({ status: [...PRESTART] });
  const now = new Set(prestart.filter((l) => was.has(l.launchId) || o.launchHold(l, holds)).map((l) => l.launchId));
  const next = JSON.stringify([...now].sort());
  if (next !== JSON.stringify([...was].sort())) o.store.setKv(COOLED, next);
}

/**
 * Whether a launch that sat out a pool hold must wait: its pool has reset but other work has taken its slot or overlaps
 * its scope. Launches that never cooled are not checked, so lowering capacity never stalls an admitted launch.
 */
export function waitsForSlot(o: Orchestrator, launch: Launch): boolean {
  if (!readCooled(o).includes(launch.launchId)) return false;
  const cooling = coolingTasks(o);
  const overlay = o.overlay();
  const graph = o.graph();
  const kinds = (id: Id) => overlay.get(id)?.status.kind;
  const others = [...graph.nodes.keys()].filter((id) => id !== launch.taskId && !cooling.has(id));
  const running = others.filter((id) => kinds(id) === 'running').length;
  const waiting = others.filter((id) => kinds(id) === 'waiting').length;
  const capacity = destinationCapacity(o.store, o.effective().config);
  const held = others.filter((id) => graph.nodes.get(id)?.kind === 'task' && ['running', 'waiting', 'submitted'].includes(kinds(id) ?? ''));
  return (
    running >= capacity ||
    o.policy.conflicts(launch.taskId, held, { graph, overlay, capacity, maxWaiting: o.config.maxWaiting, runningCount: running, waitingCount: waiting, held }).length > 0
  );
}

import { randomUUID } from 'node:crypto';
import { secretHash } from '../agent/auth.js';
import type { ApiResponse, Orchestrator } from '../loop/orchestrator.js';
import { readDestination, type Destination } from '../runs/destination.js';
import type { Config } from '../config.js';
import type { Store } from '../state/store.js';
import type { RunnerKind } from '../runner/selection.js';
import type { ExecutionProfile } from '../runner/equivalence.js';
import { coolingTasks } from '../loop/cooling.js';
import { activeBinding, parseProfileField } from './negotiation.js';

export interface Consumer {
  attachment?: string;
  native?: boolean;
  access?: string;
  runner?: unknown;
  workerId?: string;
  executionProfile?: unknown;
}

export function destinationConflict(store: Store, consumer: Consumer): ApiResponse | undefined {
  const selected = readDestination(store);
  if (!selected) return;
  if (selected.value === 'this-session') {
    const owner = store.listAttachments().find(a => a.id === consumer.attachment && !a.ended)?.session;
    if (owner && owner.id === selected.session?.id && owner.host === selected.session.host && consumer.native) return;
  } else if (selected.value === 'remote-pool' && !consumer.native && !consumer.attachment) return;
  return { status: 409, body: { code: 'destinationConflict', error: 'This consumer does not own the selected destination.' } };
}

export function exactInventoryMatch(profile: ExecutionProfile, effective: { runner: string; model?: string; effort?: string }): boolean {
  return profile.inventory.some(entry => entry.runner === effective.runner && entry.model === effective.model && entry.tools &&
    (!effective.effort || (entry.effortControl.kind === 'levels' && entry.effortControl.levels.some(level => level === effective.effort))));
}

export function destinationCapacity(store: Store, config: Config): number {
  const selected = readDestination(store);
  if (!selected || selected.value === 'headless' || (selected.value === 'remote-pool' && config.runner.access === 'remote')) return config.capacity;
  if (selected.value === 'this-session' && !store.listAttachments().some(a => !a.ended && a.session?.host === selected.session?.host && a.session?.id === selected.session?.id)) return 0;
  const advertised = store.getKv('dispatch.capacity');
  return advertised === undefined ? config.capacity : Math.min(config.capacity, Number(advertised));
}

export function dispatchSlots(o: Orchestrator): number {
  const capacity = destinationCapacity(o.store, o.effective().config);
  const now = o.now();
  const cooling = coolingTasks(o);
  const occupied = o.store.listLaunches({ status: ['claimable', 'live', 'launching'] })
    .filter(l => !cooling.has(l.taskId) && (l.status !== 'claimable' || activeBinding(l, now))).length;
  return Math.max(0, capacity - occupied);
}

interface Ticket {
  cursor: number;
  offerId: string;
  launchId: string;
  taskId: string;
  destination: Destination;
  claim: string;
  effective: unknown;
  graphRev: unknown;
  policyDigest: unknown;
  profileDigest?: string;
  retry?: string;
  capabilityDigest: string;
}

export function readTicket(store: Store, id: string): Ticket | undefined {
  const raw = store.getKv('dispatch.ticket.' + id);
  return raw ? JSON.parse(raw) as Ticket : undefined;
}

/** Only this destination's consumer receives ticket ids. The launch credential is delivered by claim. */
export function readyDispatch(o: Orchestrator, consumer: Consumer, capacity: unknown, after: unknown = 0): ApiResponse {
  const destination = readDestination(o.store)?.value;
  if (!destination) return { status: 409, body: { code: 'destinationRequired' } };
  const conflict = destinationConflict(o.store, consumer);
  if (conflict) return conflict;
  const host = consumer.native && o.store.listAttachments().find(a => a.id === consumer.attachment && !a.ended)?.session?.host;
  if (consumer.native && (!host || consumer.runner !== host || (consumer.access ?? 'local') !== 'local')) {
    return { status: 409, body: { error: 'Native dispatch requires the attached host runner and local access.' } };
  }
  if (typeof capacity !== 'number' || !Number.isSafeInteger(capacity) || capacity < 0 ||
      typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) {
    return { status: 400, body: { error: 'capacity and after must be non-negative safe integers' } };
  }
  const preview = o.previewClaims(consumer);
  if (preview.status !== 200) return preview;
  const { eligible, graphRev, policyDigest, verdict } = preview.body;
  const profile = consumer.executionProfile === undefined ? undefined : parseProfileField(consumer.executionProfile);
  if (profile && !profile.ok) return profile.refusal;
  const capability = JSON.stringify({ runner: consumer.runner, executionProfile: profile?.value });
  const capabilityDigest = secretHash(capability);
  // Pool replicas advertise their own slots and inventory. Persisting one replica's answer
  // as the entire destination's capacity would erase demand while the pool scales from zero.
  const poolReplica = destination === 'remote-pool' && o.config.runner.access === 'remote';
  if (!poolReplica && o.store.getKv('dispatch.profile') !== capability) {
    o.store.setKv('dispatch.profile', capability);
    o.wake();
  }
  if (!poolReplica && o.store.getKv('dispatch.capacity') !== String(capacity)) {
    o.store.setKv('dispatch.capacity', String(capacity));
    o.wake();
  }
  const slots = o.dispatchHeld() ? 0 : Math.min(capacity, dispatchSlots(o));
  const offers: Ticket[] = [];
  if (slots > 0) o.store.transaction(() => {
    for (const candidate of eligible as Array<{ launchId: string; taskId: string; claim: string; effective: { runner: string; model: string; effort?: string } }>) {
      // A runner match alone is insufficient when the destination supplied an explicit inventory.
      const effective = candidate.effective;
      if (candidate.claim === 'exact' && profile && !exactInventoryMatch(profile.value, effective)) continue;
      // An offer on a cooling pool is withheld, as admission withholds the task. See specs/scheduling-policy "Exhausted pool holds new launches".
      if (o.limitHold(effective.runner as RunnerKind, effective.model)) continue;
      const profileDigest = profile?.value.digest;
      const key = 'dispatch.offer.' + secretHash(JSON.stringify([candidate.launchId, candidate.claim, graphRev, policyDigest, capabilityDigest]));
      const existing = o.store.getKv(key);
      let ticket = existing ? readTicket(o.store, existing) : undefined;
      const retry = o.store.getKv('dispatch.retry.' + candidate.launchId);
      if (!ticket || ticket.retry !== retry) {
        const cursor = Number(o.store.getKv('dispatch.cursor') ?? 0) + 1;
        ticket = { offerId: ticket?.offerId ?? randomUUID(), cursor, launchId: candidate.launchId, taskId: candidate.taskId,
          claim: candidate.claim, effective, destination, graphRev, policyDigest, profileDigest, capabilityDigest, retry };
        o.store.setKv('dispatch.cursor', String(cursor));
        o.store.setKv(key, ticket.offerId);
        o.store.setKv('dispatch.ticket.' + ticket.offerId, JSON.stringify(ticket));
      }
      offers.push(ticket);
      if (offers.length >= slots) break;
    }
  });
  const page = offers.filter(t => t.cursor > after).sort((a, b) => a.cursor - b.cursor)
    .map(({ capabilityDigest: _capability, retry: _retry, ...offer }) => offer);
  return { status: 200, body: { destination, offers: page, cursor: page.at(-1)?.cursor ?? after,
    retryAfterMs: 1000, graphRev, policyDigest, verdict: o.isPaused() ? 'paused' : !page.length && verdict === 'claim' ? 'standby' : verdict } };
}

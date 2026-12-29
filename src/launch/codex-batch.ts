import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { nativeBrief } from '../brief/compose.js';
import { secretHash, secretMatchesHash } from '../agent/auth.js';
import type { ApiResponse, Orchestrator } from '../loop/orchestrator.js';
import { readCodexUsage, verifyCodexChild } from '../operator/codex-usage.js';
import { readDestination } from '../runs/destination.js';
import { commitPolicyOf, type Store } from '../state/store.js';
import { readyDispatch } from './dispatch.js';

const STARTUP_MS = 90_000;
const inspections = new WeakMap<Orchestrator, Map<string, number>>();
const key = (id: string) => 'codex.bootstrap.' + id;
const batchWorker = (id: string) => 'codex-batch-' + id;
const nameOf = (task: string, id: string) => (task.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 36) || 'task') + '_' + id.replaceAll('-', '');
const unauthorized = (): ApiResponse => ({ status: 403, body: { error: 'The bootstrap or its owning session is no longer valid.' } });
type Offer = { offerId: string; launchId: string; taskId: string; claim: string; graphRev: string; policyDigest: string };
type BatchEntry = { launchId: string; name: string; model: string; effort?: string; bootstrap: string };
function pending(store: Store): string[] {
  return JSON.parse(store.getKv('codex.pending') ?? '[]') as string[];
}
function watch(store: Store, id: string) {
  const ids = pending(store);
  if (!ids.includes(id)) store.setKv('codex.pending', JSON.stringify([...ids, id]));
}

/** The durable receipt commits before any spawn instruction leaves the daemon. Only begin=spawn can issue a reference. */
export async function codexBatch(o: Orchestrator, attachment: string, capacity: number, executionProfile?: unknown, credential?: string): Promise<ApiResponse> {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 16) return { status: 400, body: { error: 'capacity must be 1 through 16' } };
  const destination = readDestination(o.store);
  if (destination?.value !== 'this-session' || destination.session?.host !== 'codex') return unauthorized();
  const consumer = { attachment, native: true, runner: 'codex', access: 'local', executionProfile };
  const ready = readyDispatch(o, consumer, capacity);
  if (ready.status !== 200) return ready;
  // A negotiation may complete between subscriptions. Keep the original ticket until the
  // matching attachment receives a final claim, even when reservation consumed the last slot.
  const pendingKey = 'codex.claims.' + attachment;
  const outstanding = () => JSON.parse(o.store.getKv(pendingKey) ?? '[]') as Offer[];
  const offers = new Map([...outstanding(), ...ready.body.offers as Offer[]].map(offer => [offer.launchId, offer]));
  const batch: BatchEntry[] = [];
  const held: string[] = [];
  for (const offer of offers.values()) {
    if (batch.length === capacity) break;
    const workerId = batchWorker(offer.launchId);
    // offerId is already a private daemon-issued capability. Derive a distinct stable claim receipt.
    const receiptKey = secretHash('codex.batch:' + offer.offerId);
    const request = { ...consumer, codexBatch: true, workerId, credential, offerId: offer.offerId, receiptKey,
      ...(offer.claim === 'negotiated' ? { negotiation: { executionProfile, claimKey: receiptKey, graphRev: offer.graphRev, policyDigest: offer.policyDigest } } : {}) };
    if (!outstanding().some(other => other.offerId === offer.offerId)) {
      o.store.setKv(pendingKey, JSON.stringify([...outstanding(), offer]));
    }
    const forget = () => o.store.setKv(pendingKey, JSON.stringify(outstanding().filter(other => other.offerId !== offer.offerId)));
    const claimed = await o.claim(request);
    if (claimed.status === 202) continue;
    if (claimed.status !== 200) { forget(); continue; }
    const launch = o.store.getLaunch(offer.launchId);
    if (!launch?.worker?.native || launch.worker.attachment !== attachment || !launch.model) { forget(); continue; }
    const bootstrap = randomUUID();
    o.store.transaction(() => {
      forget();
      const begun = o.dispatchReceipt(launch.launchId, launch.token, 'begin', undefined);
      if (begun.body.action === 'hold') held.push(launch.launchId);
      if (begun.body.action !== 'spawn') return;
      o.store.setKv(key(launch.launchId), secretHash(bootstrap));
      watch(o.store, launch.launchId);
      batch.push({ launchId: launch.launchId, name: nameOf(launch.taskId, launch.launchId), model: launch.model!,
        effort: launch.effort, bootstrap });
    });
  }
  for (const launchId of held) await o.release(launchId, 'Provider pool exhausted before the native spawn');
  const current = batch.filter(entry => {
    const launch = o.store.getLaunch(entry.launchId);
    return launch && o.isActiveNativeClaim(launch);
  });
  return { status: 200, body: { batch: current, verdict: ready.body.verdict, preparing: outstanding().length } };
}

export async function bootstrapCodex(o: Orchestrator, id: string, bootstrap: string, child: string, env = process.env, lifecycleHash?: string): Promise<ApiResponse> {
  const launch = o.store.getLaunch(id);
  const native = launch?.worker?.native;
  const authorized = () => launch && native && o.isActiveNativeClaim(launch) &&
    readDestination(o.store)?.session?.id === native.coordinator && secretMatchesHash(bootstrap, o.store.getKv(key(id)));
  if (!authorized() || !launch || !native || !launch.model || (native.child && native.child !== child)) return unauthorized();
  const proof = await verifyCodexChild(env, child, native.coordinator, nameOf(launch.taskId, id), launch.model, launch.effort);
  if (proof.state !== 'verified') return { status: proof.state === 'pending' ? 202 : 403, body: proof };
  if (!authorized()) return unauthorized();
  const bound = o.dispatchReceipt(id, launch.token, 'confirm', child, true);
  if (bound.status !== 200) return bound;
  if (lifecycleHash && /^[0-9a-f]{64}$/.test(lifecycleHash)) o.store.setKv('codex.lifecycle.' + id, lifecycleHash);
  return { status: 200, body: { nativeBrief: nativeBrief(o.briefInput(launch)), launchId: id, taskId: launch.taskId, worktree: launch.worktree,
    briefPath: path.join(launch.worktree, '.orchestrator', 'brief.md'), commitPolicy: commitPolicyOf(launch) } };
}

/** A completed or detached host requires no parent inference. Collection remains pending after daemon-side verification. */
export async function superviseCodex(o: Orchestrator, env = process.env) {
  const schedule = inspections.get(o) ?? new Map<string, number>();
  inspections.set(o, schedule);
  for (const id of pending(o.store)) {
    const launch = o.store.getLaunch(id);
    const worker = launch?.worker;
    const native = worker?.native;
    if (!launch || !worker || !native) continue;
    const live = o.isActiveNativeClaim(launch);
    const starting = !native.child && o.now() - worker.claimedAt < STARTUP_MS;
    if (live && (starting || native.child)) {
      const lease = o.leaseFacts(launch);
      if (lease && lease.expiresAt - o.now() <= 2 * lease.renewEveryMs) o.renewClaim(id, launch.token);
      if (starting) continue;
    }
    if (live && !native.child) {
      o.store.setKv(key(id), 'fenced');
      await o.release(id, 'Native child startup expired; bootstrap fenced', { keep: true });
    }
    if (native.child && !launch.tokens) {
      if (o.now() < (schedule.get(id) ?? 0)) continue;
      schedule.set(id, o.now() + 3000);
      const usage = await readCodexUsage(env, native.child, native.coordinator, String(launch.model));
      if (usage.state === 'pending' && (live || o.now() - (launch.endedAt ?? o.now()) < 600_000)) continue;
      if (usage.state === 'ready') {
        o.recordWorkerUsage(id, { workerId: worker.id, usage: { tokens: usage.tokens } }, true);
        if (live) await o.release(id, 'Native child completed without submission', { keep: true });
      } else if (live) continue;
    }
    o.store.setKv(key(id), 'fenced');
    schedule.delete(id);
    o.store.setKv('codex.pending', JSON.stringify(pending(o.store).filter(other => other !== id)));
  }
}

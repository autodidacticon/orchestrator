import { z } from 'zod';
import type { Config } from '../config.js';
import { runIdOf, type Attachment, type Store } from '../state/store.js';

export const destinations = ['this-session', 'headless', 'remote-pool'] as const;
export type Destination = typeof destinations[number];
export const selectionSchema = z.object({
  destination: z.enum(destinations).optional(),
  fallback: z.literal('headless').optional(),
  repo: z.string(),
  runId: z.string(),
  existingThreadId: z.string().uuid().optional(),
}).strict();

interface Selection {
  value: Destination;
  source: 'argument' | 'file' | 'session' | 'default';
  repo: string;
  runId: string;
  session?: Attachment['session'];
  requested?: Destination;
  fallback?: 'headless';
}
const key = 'run.destination';
export function readDestination(store: Store): Selection | undefined {
  const raw = store.getKv(key);
  return raw ? JSON.parse(raw) as Selection : undefined;
}
export const modeForDestination = (value: Destination) => value === 'headless' ? 'spawn' : 'pull';

export function destinationFacts(store: Store, config: Config) {
  const selected = readDestination(store);
  if (!selected) return {};
  const attachment = selected.session && store.listAttachments().find(a => !a.ended && a.session?.host === selected.session?.host && a.session?.id === selected.session?.id);
  return {
    destination: { ...selected, ...(attachment ? { attachment: attachment.id } : {}),
      ...(selected.session && !attachment ? { unavailableReason: 'The owning session is detached. Reconnect that session to work its launches.' } : {}),
      ...(selected.value === 'remote-pool' ? { pool: selected.runId } : {}) },
    workspaceAccess: config.runner.access, verificationPlacement: config.verifier.mode, concurrency: config.capacity,
  };
}

/** Synchronous selection and mode persistence precede scheduler startup and any graph import. */
export function selectDestination(store: Store, config: Config, request: z.infer<typeof selectionSchema>, attachment?: Attachment) {
  const runId = runIdOf(store);
  const old = readDestination(store);
  const file = config.runner.destination;
  if (runId !== request.runId || config.repoPath !== request.repo || (old && (old.repo !== request.repo || old.runId !== runId))) {
    return { status: 409, body: { code: 'runIdentityMismatch', error: 'The daemon owns a different repository or run.' } };
  }
  if (old) {
    const conflictingRequest = request.destination && request.destination !== old.value && request.destination !== old.requested;
    const conflictingFile = !request.destination && file && old.source !== 'argument' && file !== (old.requested ?? old.value);
    if (conflictingRequest || conflictingFile || (request.fallback && request.fallback !== old.fallback)) {
      return { status: 409, body: { code: 'destinationConflict', error: 'Resume with the persisted destination or start a separate run.', ...destinationFacts(store, config) } };
    }
    return { status: 200, body: { ...destinationFacts(store, config), resumed: true,
      observing: old.value === 'this-session' && attachment?.session?.id !== old.session?.id } };
  }
  const source = request.destination ? 'argument' : file ? 'file' : attachment?.session ? 'session' : 'default';
  const requested = request.destination ?? file ?? (attachment?.session ? 'this-session' : 'headless');
  let value = requested;
  let reason: string | undefined;
  if (requested === 'this-session' && (!attachment?.session || config.runner.access !== 'local')) {
    reason = 'Use the native run workflow in an attached session with local workspace access, or explicitly select headless or remote-pool.';
  }
  if (reason && request.fallback === 'headless') value = 'headless';
  if (value === 'headless' && config.runner.access === 'remote') reason = 'Headless workers require local workspace access. Choose remote-pool for this repository.';
  if (reason && (value === requested || config.runner.access === 'remote')) {
    return { status: 409, body: { code: 'destinationUnavailable', destination: { value: requested, source, unavailableReason: reason } } };
  }
  const mode = modeForDestination(value);
  const current = store.getKv('runner.mode') ?? config.runner.mode;
  if (current !== mode && store.listLaunches({ status: ['launching', 'claimable', 'live'] }).length) {
    return { status: 409, body: { code: 'destinationConflict', error: 'Existing launches use another scheduler mode. Finish their work before selecting a destination.', mode: current } };
  }
  const selected: Selection = { value, source, repo: request.repo, runId, ...(value === 'this-session' ? { session: attachment?.session } : {}),
    ...(request.fallback ? { fallback: request.fallback } : {}), ...(value !== requested ? { requested } : {}) };
  store.transaction(() => {
    store.setKv(key, JSON.stringify(selected));
    store.setKv('runner.mode', mode);
  });
  return { status: 200, body: { ...destinationFacts(store, config), resumed: false, observing: false } };
}

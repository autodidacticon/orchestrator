import { z } from 'zod';
import { LEGACY_RUNNER_MODES, modeForDestination, type Config, remoteAccessProblems } from '../config.js';
import { runIdOf, type Attachment, type Store } from '../state/store.js';

export const destinations = ['this-session', 'headless', 'remote-pool'] as const;
export type Destination = typeof destinations[number];
export const selectionSchema = z.object({
  mode: z.enum(LEGACY_RUNNER_MODES).optional(),
  destination: z.enum(destinations).optional(),
  fallback: z.literal('headless').optional(),
  repo: z.string(),
  runId: z.string(),
  existingThreadId: z.string().uuid().optional(),
}).strict();

interface Selection {
  value: Destination;
  source: 'argument' | 'file' | 'session' | 'default' | 'legacy';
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
export { modeForDestination };

const legacyKey = 'run.legacyRouting';
function legacyFacts(mode: string, config: Config) {
  return { legacyRouting: { mode, access: config.runner.access, ...(mode === 'mixed' ? { claimWindowMs: config.runner.claimWindowMs, fallback: 'headless' } : {}),
    ...(mode === 'spawn' ? { equivalentDestination: 'headless' } : mode === 'pull' && config.runner.access === 'remote' ? { equivalentDestination: 'remote-pool' } : {}) },
    workspaceAccess: config.runner.access, verificationPlacement: config.verifier.mode, concurrency: config.capacity };
}

export function destinationFacts(store: Store, config: Config) {
  const selected = readDestination(store);
  if (!selected) return store.getKv(legacyKey) ? legacyFacts(store.getKv('runner.mode') ?? config.runner.mode, config) : {};
  const attachment = selected.session && store.listAttachments().find(a => !a.ended && a.session?.host === selected.session?.host && a.session?.id === selected.session?.id);
  return {
    destination: { ...selected, ...(attachment ? { attachment: attachment.id } : {}),
      ...(selected.session && !attachment ? { unavailableReason: 'The owning session is detached. Reconnect that session to work its launches.' } : {}),
      ...(selected.value === 'remote-pool' ? { pool: selected.runId,
        ...(store.listLaunches({ status: ['claimable'] }).length ? { queuedReason: 'Waiting for a compatible remote pool worker to claim queued work.' } : {}) } : {}) },
    workspaceAccess: config.runner.access, verificationPlacement: config.verifier.mode, concurrency: config.capacity,
  };
}

/** Check deployment facts before persisting a pool destination or starting the scheduler. */
export function remotePoolProblem(config: Config, hasDaemonOrigin: boolean): string | undefined {
  if (config.runner.access !== 'remote') return 'Remote pools require runner.access remote.';
  const problems = remoteAccessProblems(config, 'pull');
  if (!hasDaemonOrigin) problems.push('configure git.originUrl or an origin remote for publication');
  if (config.apiBaseUrl) {
    const url = new URL(config.apiBaseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || ['0.0.0.0', '[::]'].includes(url.hostname) || url.password || url.username || url.search || url.hash) {
      problems.push('apiBaseUrl must advertise an HTTP(S) worker address without credentials, query, fragment or wildcard host');
    }
  }
  return problems.length ? problems.join('; ') : undefined;
}

/** Synchronous selection and mode persistence precede scheduler startup and any graph import. */
export function selectDestination(store: Store, config: Config, request: z.infer<typeof selectionSchema>, attachment?: Attachment, hasDaemonOrigin = Boolean(config.git.originUrl), fileSetsMode = false) {
  const runId = runIdOf(store);
  const old = readDestination(store);
  const file = config.runner.destination;
  if (runId !== request.runId || config.repoPath !== request.repo || (old && (old.repo !== request.repo || old.runId !== runId))) {
    return { status: 409, body: { code: 'runIdentityMismatch', error: 'The daemon owns a different repository or run.' } };
  }
  const unavailable = (reason: string) => ({ status: 409, body: { code: 'destinationUnavailable', destination: { value: 'remote-pool', unavailableReason: reason } } });
  if (old) {
    const conflictingRequest = request.destination && request.destination !== old.value && request.destination !== old.requested;
    const conflictingFile = !request.destination && file && old.source !== 'argument' && file !== (old.requested ?? old.value);
    if ((request.mode && request.mode !== modeForDestination(old.value)) || conflictingRequest || conflictingFile || (request.fallback && request.fallback !== old.fallback)) {
      return { status: 409, body: { code: 'destinationConflict', error: 'Resume with the persisted destination or start a separate run.', ...destinationFacts(store, config) } };
    }
    const reason = old.value === 'remote-pool' && remotePoolProblem(config, hasDaemonOrigin);
    if (reason) return unavailable(reason);
    return { status: 200, body: { ...destinationFacts(store, config), resumed: true,
      observing: old.value === 'this-session' && (attachment?.session?.id !== old.session?.id || attachment?.session?.host !== old.session?.host) } };
  }
  const storedMode = store.getKv('runner.mode');
  const active = store.listLaunches({ status: ['preparing', 'launching', 'claimable', 'live'] }).length > 0;
  const compatibility = Boolean(store.getKv(legacyKey));
  const existing = active || Boolean(store.getSnapshot());
  const choice = request.destination ?? file;
  const legacyConfig = fileSetsMode || (!file && (config.runner.mode !== 'spawn' || active || (existing && !choice)));
  // Historically remote access only allowed pull; a deployment may already have
  // replaced its YAML mode with destination while old remote launches are active.
  const implicitRemote = !fileSetsMode && config.runner.access === 'remote' && (active || (existing && !choice));
  const previousMode = storedMode ?? (implicitRemote ? 'pull' : legacyConfig ? config.runner.mode : undefined);
  const modeAlias = request.mode ?? previousMode;
  const conflict = (error: string) => ({ status: 409, body: { code: 'destinationConflict', error } });
  if (previousMode && request.mode && previousMode !== request.mode) {
    return conflict('This run already has a scheduler mode. Resume without a mode override or use a separate run.');
  }
  if (choice && modeAlias && modeForDestination(choice) !== modeAlias) {
    return conflict('The destination conflicts with the legacy mode. Resume with the existing routing or start a separate run.');
  }
  const equivalent = modeAlias === 'spawn' ? 'headless' : modeAlias === 'pull' && config.runner.access === 'remote' ? 'remote-pool' : undefined;
  if (active && !modeAlias) return conflict('Restore the previous runner mode before resuming held legacy launches.');
  // Importing a graph before its first selection does not by itself establish worker ownership.
  // A persisted pull override or prior launches identify older runs that are between waves.
  const priorPull = existing && modeAlias === 'pull' && (!choice || Boolean(storedMode) || store.listLaunches().length > 0);
  if (modeAlias && (modeAlias === 'mixed' || compatibility || active || priorPull)) {
    if (config.runner.access === 'remote' && modeAlias !== 'pull') return conflict('Remote workspace access requires remote-pool or the legacy pull mode.');
    if ((choice && choice !== equivalent) || request.fallback) {
      return conflict('An exclusive destination would change this legacy run. Resume without a destination or fallback, or start a separate run.');
    }
    // Keep legacy claims, leases, and the mixed timer on their original code paths.
    // Only record routing metadata. Neither held launches nor their credentials are rewritten.
    if (!compatibility || storedMode !== modeAlias) store.transaction(() => {
      store.setKv(legacyKey, '1');
      store.setKv('runner.mode', modeAlias);
    });
    return { status: 200, body: { ...legacyFacts(modeAlias, config), resumed: existing || compatibility, observing: false } };
  }
  if (modeAlias === 'pull' && !equivalent && !choice) {
    return { status: 409, body: { code: 'destinationRequired', error: 'Local pull supports native and shell workers. Choose this-session for a native session, or configure remote workspace access and choose remote-pool.' } };
  }
  const source = request.destination ? 'argument' : file ? 'file' : equivalent ? 'legacy' : attachment?.session ? 'session' : 'default';
  const requested = choice ?? equivalent ?? (attachment?.session ? 'this-session' : 'headless');
  if (request.fallback && requested !== 'this-session') return conflict('Headless fallback applies only when a requested session is unavailable.');
  const invalidPool = requested === 'remote-pool' && remotePoolProblem(config, hasDaemonOrigin);
  if (invalidPool) return unavailable(invalidPool);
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
  if (request.mode && request.mode !== mode) return conflict('The effective fallback conflicts with the requested legacy mode.');
  const selected: Selection = { value, source, repo: request.repo, runId, ...(value === 'this-session' ? { session: attachment?.session } : {}),
    ...(request.fallback ? { fallback: request.fallback } : {}), ...(value !== requested ? { requested } : {}) };
  store.transaction(() => {
    store.setKv(key, JSON.stringify(selected));
    store.setKv('runner.mode', mode);
  });
  return { status: 200, body: { ...destinationFacts(store, config), resumed: false, observing: false } };
}

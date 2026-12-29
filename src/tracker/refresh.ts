/** Tracker re-reads on an interval. See specs/tracker-sync "Tracker refresh on an interval". */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Config } from '../config.js';
import { type Store, trackerOf } from '../state/store.js';

const READ_AT = 'trackerReadAt';
const ATTEMPT_AT = 'trackerRefreshAttemptAt';

const stamped = (store: Store, key: string): number => {
  const n = Number(store.getKv(key));
  return Number.isFinite(n) ? n : 0;
};

/** The latest of the tracker's recording time, which every import that names the tracker sets (accepted or refused), and the last confirmed read. It sets the cadence only: what changed is decided by comparing the recorded `observed` values with a fresh read. */
export function trackerReadAt(store: Store): number | undefined {
  const tracker = trackerOf(store);
  return tracker ? Math.max(tracker.recordedAt, stamped(store, READ_AT)) : undefined;
}

export function markTrackerRead(store: Store, now: number): void {
  if (trackerOf(store)) store.setKv(READ_AT, String(now));
}

/** A refresh that could not read the tracker completely restarts the interval and leaves the read time where it was, so no edit between the two is skipped. */
export function markTrackerAttempt(store: Store, now: number): void {
  if (trackerOf(store)) store.setKv(ATTEMPT_AT, String(now));
}

/** Due once `tracker.refreshMs` has passed on the daemon's clock since the last read or attempt; never with 0, with no tracker recorded, or with a record that lacks the `importRoot` a refresh imports with. */
export function trackerRefreshDue(config: Config, store: Store, now: number): boolean {
  const every = config.tracker.refreshMs;
  if (every <= 0) return false;
  if (!trackerOf(store)?.importRoot) return false;
  const read = trackerReadAt(store);
  return read !== undefined && now - Math.max(read, stamped(store, ATTEMPT_AT)) >= every;
}

/** What a session read of one issue. Arrays are sets, so their order never counts. `parent` is the tracker identity of the issue's parent when it is a child of the root, `priority` the tracker's own number or name; both reach the imported graph. */
export const observationSchema = z
  .object({
    updated: z.string(), state: z.string(), revision: z.string(), title: z.string(), description: z.string(), parent: z.string(), priority: z.union([z.string(), z.number()]),
    blockers: z.array(z.string()), labels: z.array(z.string()), assignees: z.array(z.string()), absent: z.boolean(),
  })
  .partial()
  .strict();
export type IssueObservation = z.infer<typeof observationSchema>;

/** The signature the checkpoint keeps: a SHA-256 over one canonical JSON document, so no field can run into another and no two different observations share an input. */
export function signatureOf(observation: string | IssueObservation): string {
  if (typeof observation === 'string') return observation;
  const sorted = (a?: string[]) => (a ? [...a].sort() : []);
  const canonical = JSON.stringify([
    observation.absent === true, observation.updated ?? null, observation.state ?? null, observation.revision ?? null, observation.title ?? null,
    observation.description ?? null, observation.parent ?? null, observation.priority === undefined ? null : String(observation.priority), sorted(observation.blockers), sorted(observation.labels), sorted(observation.assignees),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

export function signaturesOf(observed: Record<string, string | IssueObservation>): Record<string, string> {
  return Object.fromEntries(Object.entries(observed).map(([id, o]) => [id, signatureOf(o)]));
}

/** The identities whose signature differs between the recorded and the fresh read, including any present on one side only. Nothing recorded means everything differs. */
export function changedIdentities(recorded: Record<string, string> | undefined, fresh: Record<string, string>): string[] {
  if (!recorded) return Object.keys(fresh).length ? Object.keys(fresh) : [''];
  const ids = new Set([...Object.keys(recorded), ...Object.keys(fresh)]);
  return [...ids].filter((id) => recorded[id] !== fresh[id]).sort();
}

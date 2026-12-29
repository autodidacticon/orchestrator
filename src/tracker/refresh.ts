/** Tracker re-reads on an interval. See specs/tracker-sync "Tracker refresh on an interval". */
import type { Config } from '../config.js';
import { type Store, trackerOf } from '../state/store.js';

const READ_AT = 'trackerReadAt';
const ATTEMPT_AT = 'trackerRefreshAttemptAt';

const stamped = (store: Store, key: string): number => {
  const n = Number(store.getKv(key));
  return Number.isFinite(n) ? n : 0;
};

/** The latest of the tracker's recording time, which every import that names the tracker sets (accepted or refused), and the last report that nothing had changed. Issues updated after it are what a refresh looks for. */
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

/** Due once `tracker.refreshMs` has passed on the daemon's clock since the last read or attempt; never with 0 or with no tracker recorded. */
export function trackerRefreshDue(config: Config, store: Store, now: number): boolean {
  const every = config.tracker.refreshMs;
  if (every <= 0) return false;
  const read = trackerReadAt(store);
  return read !== undefined && now - Math.max(read, stamped(store, ATTEMPT_AT)) >= every;
}

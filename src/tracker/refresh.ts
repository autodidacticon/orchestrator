/** Tracker re-reads on an interval. See specs/tracker-sync "Tracker refresh". */
import type { Config } from '../config.js';
import { type Store, trackerOf } from '../state/store.js';

const READ_AT = 'trackerReadAt';

/** The latest time a session sent the tracker root through an import or reported that nothing had changed; a recorded tracker's own time before either. */
export function trackerReadAt(store: Store): number | undefined {
  const tracker = trackerOf(store);
  if (!tracker) return undefined;
  const raw = store.getKv(READ_AT);
  const stamped = raw === undefined ? 0 : Number(raw);
  return Math.max(tracker.recordedAt, Number.isFinite(stamped) ? stamped : 0);
}

export function markTrackerRead(store: Store, now: number): void {
  if (trackerOf(store)) store.setKv(READ_AT, String(now));
}

/** Due once `tracker.refreshMs` has passed on the daemon's clock since the last read; never with 0 or with no tracker recorded. */
export function trackerRefreshDue(config: Config, store: Store, now: number): boolean {
  const every = config.tracker.refreshMs;
  const last = trackerReadAt(store);
  return every > 0 && last !== undefined && now - last >= every;
}

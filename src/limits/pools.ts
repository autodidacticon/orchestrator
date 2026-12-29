/**
 * Named pools of launches that share a provider limit, and the durable record of which are exhausted.
 * See specs/scheduling-policy "Provider limit pools".
 */
import type { Config } from '../config.js';
import type { RunnerKind } from '../runner/selection.js';
import type { Store } from '../state/store.js';

const KEY = 'limit.pools';

/** An exhausted pool: no launch starts on it until `resetAt`. */
export interface ExhaustedPool {
  name: string;
  /** Epoch milliseconds. */
  resetAt: number;
  /** The log line that showed the limit. */
  reason: string;
  /** The launch whose failure marked it, when the failure was read from one. */
  launchId?: string;
}

/** The pool a launch of `runner` and `model` draws from. */
export function poolOf(config: Pick<Config, 'limits'>, runner: RunnerKind, model: string | undefined): string {
  const hit = config.limits.pools.find((p) => (!p.runners || p.runners.includes(runner)) && (!p.models || (model !== undefined && p.models.includes(model))));
  return hit?.name ?? runner;
}

/**
 * The exhausted pool that holds every launch of `runner` whose model is not yet known, or undefined when some pool such a launch could
 * draw from is open. The pools are those matching the runner up to the first one that takes any model, then the runner's own pool.
 */
export function runnerHold(config: Pick<Config, 'limits'>, runner: RunnerKind, holds: ReadonlyMap<string, ExhaustedPool>): ExhaustedPool | undefined {
  const names: string[] = [];
  let open = true;
  for (const p of config.limits.pools) {
    if (p.runners && !p.runners.includes(runner)) continue;
    names.push(p.name);
    if (!p.models) { open = false; break; }
  }
  if (open) names.push(runner);
  const held = names.map((n) => holds.get(n));
  return held.every((h) => h !== undefined) ? held[0] : undefined;
}

function read(store: Pick<Store, 'getKv'>): Record<string, ExhaustedPool> {
  const raw = store.getKv(KEY);
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, ExhaustedPool>;
  } catch {
    return {};
  }
}

/** Pools whose reset time is still ahead of `now`, soonest reset first. */
export function exhaustedPools(store: Pick<Store, 'getKv'>, now: number): ExhaustedPool[] {
  return Object.values(read(store))
    .filter((p) => p.resetAt > now)
    .sort((a, b) => a.resetAt - b.resetAt || a.name.localeCompare(b.name));
}

/** The pools whose reset is ahead of `now`, by name: one read for a whole admission scan. */
export function activeHolds(store: Pick<Store, 'getKv'>, now: number): ReadonlyMap<string, ExhaustedPool> {
  return new Map(exhaustedPools(store, now).map((p) => [p.name, p]));
}

/** Mark `pool` exhausted until `resetAt`; a later reset replaces an earlier one and an earlier one never shortens a hold. */
export function markExhausted(store: Pick<Store, 'getKv' | 'setKv'>, pool: ExhaustedPool, now: number): ExhaustedPool {
  const all = read(store);
  const held = all[pool.name];
  const next = held && held.resetAt > now && held.resetAt >= pool.resetAt ? held : pool;
  const live = Object.fromEntries(Object.entries({ ...all, [pool.name]: next }).filter(([, p]) => p.resetAt > now));
  store.setKv(KEY, JSON.stringify(live));
  return next;
}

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

/** The exhausted record of `name` when its reset is ahead of `now`. */
export function holdOf(store: Pick<Store, 'getKv'>, name: string, now: number): ExhaustedPool | undefined {
  const p = read(store)[name];
  return p && p.resetAt > now ? p : undefined;
}

/** Mark `pool` exhausted until `resetAt`; a later reset replaces an earlier one and an earlier one never shortens a hold. */
export function markExhausted(store: Pick<Store, 'getKv' | 'setKv'>, pool: ExhaustedPool, now: number): ExhaustedPool {
  const all = read(store);
  const held = all[pool.name];
  const next = held && held.resetAt > now && held.resetAt >= pool.resetAt ? held : pool;
  // Settled pools are dropped here so the record stays as small as the pools in play.
  const live = Object.fromEntries(Object.entries({ ...all, [pool.name]: next }).filter(([, p]) => p.resetAt > now));
  store.setKv(KEY, JSON.stringify(live));
  return next;
}

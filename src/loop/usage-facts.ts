import { type RunnerKind, zeroByKind } from '../runner/selection.js';
import { type Launch, runnerOf } from '../state/store.js';

/** Launches per runner kind, every kind present (zero when none). */
export function countByKind(launches: readonly Launch[]): Record<RunnerKind, number> {
  const out = zeroByKind();
  for (const l of launches) out[runnerOf(l)] += 1;
  return out;
}

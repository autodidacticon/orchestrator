/**
 * PPE repair 7.2: the shared script of the worker-loop recovery tests. A worker loop talks to a real daemon through an
 * interceptor that records every call, changes the policy at a chosen moment and loses one answer there (a 502 after
 * the daemon decided, or before it was asked), so the loop's next cycle goes back through the claims preview:
 *
 * - `pending`: the repeat of a 202 is answered by the daemon (still pending) and lost; the policy changes; the next
 *   preview must offer the pending record and the loop must repeat the negotiated claim;
 * - `held`: the binding completes (not handed over), the policy changes, and the repeat is lost before the daemon sees
 *   it; the next preview offers the held record;
 * - `lost 200`: the handover 200 is lost after the daemon delivered it; the policy changes; the preview offers the
 *   held record again.
 *
 * At the change a different worker id presents its own negotiated claim and must get no launch.
 */
import type { SliceHarness } from '../../slice/harness.js';

export type Json = Record<string, unknown>;
export type State = 'pending' | 'held' | 'lost 200';

const BOTH = [
  { runner: 'claude-code', provider: 'anthropic' },
  { runner: 'codex', provider: 'openai' },
];
export const POLICY = { mode: 'pull-equivalent', allowedTargets: BOTH };
export const CHANGES = {
  'policy off': { ...POLICY, mode: 'off' },
  'codex target removed': { ...POLICY, allowedTargets: [BOTH[0]] },
} as const;
export type Change = keyof typeof CHANGES;
export const SCENARIOS: Array<[Change, State]> = (Object.keys(CHANGES) as Change[]).flatMap((c) => (['pending', 'held', 'lost 200'] as State[]).map((s): [Change, State] => [c, s]));

export interface Recorded {
  method: string;
  route: string;
  status: number;
  /** The answer as the daemon gave it (absent when the call never reached it). */
  answer?: Json;
  body: Json;
  /** Whether the loop saw a lost answer (502) for this call. */
  lost: boolean;
  afterChange: boolean;
}

export interface Script {
  calls: Recorded[];
  /** Whether the daemon's tick may settle bindings now. */
  ticking: () => boolean;
  changed: () => boolean;
  /** The other worker's attempt at the change. */
  intruder: () => { status: number; body: Json } | undefined;
  intercept: (method: string, route: string, body: Json, forward: () => Promise<{ status: number; body: Json }>) => Promise<{ status: number; body: Json }>;
}

/**
 * The interceptor for one scenario. `otherClaim` sends a negotiated claim of another worker id (its own key) straight
 * to the daemon.
 */
export function script(h: SliceHarness, change: Change, state: State, otherClaim: () => Promise<{ status: number; body: Json }>): Script {
  const calls: Recorded[] = [];
  let changed = false;
  let ticking = state === 'lost 200';
  let seen202 = false;
  let intruder: { status: number; body: Json } | undefined;
  const apply = async () => {
    const r = h.orch.setConfig({ profileEquivalence: CHANGES[change] });
    if (!r.ok) throw new Error(`setConfig refused: ${JSON.stringify(r)}`);
    changed = true;
    intruder = await otherClaim();
  };
  return {
    calls,
    ticking: () => ticking,
    changed: () => changed,
    intruder: () => intruder,
    async intercept(method, route, body, forward) {
      const p = route.split('?')[0];
      const afterChange = changed;
      const rec = (status: number, answer: Json | undefined, lost: boolean) => {
        calls.push({ method, route: p!, status, ...(answer ? { answer } : {}), body, lost, afterChange });
        return lost ? { status: 502, body: { error: 'bad gateway (the answer was lost)' } } : { status, body: answer! };
      };
      if (method === 'POST' && p === '/v1/claims' && !changed) {
        if (state === 'held' && seen202) {
          // The binding completes before the repeat arrives; the repeat itself is lost on the way.
          await h.orch.settleNegotiatedBindings();
          if (h.store.listLaunches({ status: 'live' }).length !== 1) throw new Error('the binding did not complete');
          await apply();
          ticking = true;
          return rec(0, undefined, true);
        }
        const r = await forward();
        if (r.status === 202) {
          if (state === 'pending' && seen202) {
            await apply();
            return rec(r.status, r.body, true);
          }
          seen202 = true;
        }
        if (state === 'lost 200' && r.status === 200) {
          await apply();
          return rec(r.status, r.body, true);
        }
        return rec(r.status, r.body, false);
      }
      const r = await forward();
      // A pending record is offered by the first preview after the change; the binding may complete after it.
      if (state === 'pending' && changed && p === '/v1/claims/preview') ticking = true;
      return rec(r.status, r.body, false);
    },
  };
}

/** The previews the loop read after the change, and the record they offered. */
export function recoveryPreviews(s: Script): Json[] {
  return s.calls.filter((c) => c.route === '/v1/claims/preview' && c.afterChange && c.status === 200).map((c) => c.answer!);
}

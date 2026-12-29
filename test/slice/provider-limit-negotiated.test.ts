import { afterEach, describe, expect, it } from 'vitest';
import { markExhausted } from '../../src/limits/index.js';
import { makeSlice, type SliceHarness } from './harness.js';

// See specs/scheduling-policy "A held pool is enforced at every start boundary" and specs/operator-control "Status report: limit pools".

let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

async function http(h: SliceHarness, route: string, body: Record<string, unknown>) {
  const res = await fetch(`${h.orch.apiBaseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const G = `nodes:
  - { id: T1, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }
`;
const ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const PROFILE = { protocol: 1, runner: 'codex', inventory: [{ runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effortControl: { kind: 'levels', levels: ALL } }] };
const POLICY = { mode: 'pull-equivalent', allowedTargets: [{ runner: 'claude-code', provider: 'anthropic' }, { runner: 'codex', provider: 'openai' }] };

describe('a task whose negotiated destination is a held pool', () => {
  it('is refused by destination admission and its reservation counts under the destination pool', async () => {
    h = await makeSlice({ graph: G, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } });
    h.store.setKv('dispatch.profile', JSON.stringify({ runner: 'codex', executionProfile: { ...PROFILE, features: { effortOmission: false }, digest: 'a'.repeat(64) } }));
    expect(h.orch.destinationAccepts('T1')).toBe(true);
    const profile = h.store.getKv('dispatch.profile');
    h.store.setKv('dispatch.profile', '');
    await h.orch.tick();
    const r = await http(h, '/v1/claims', { workerId: 'codex-1', executionProfile: PROFILE, claimKey: 'secret-claim-key-0123456789', graphRev: h.orch.graphRev() });
    expect(r.status).toBe(202);
    h.store.setKv('dispatch.profile', profile ?? '');
    markExhausted(h.store, { name: 'codex', resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    expect(h.orch.destinationAccepts('T1')).toBe(false);
    expect(h.orch.limitPools()).toMatchObject([{ name: 'codex', held: 1 }]);
  });

  it('after the sweep, an unstarted task blocked by its held destination is counted under that pool, keeps the worker on standby, and is not admitted', async () => {
    h = await makeSlice({ graph: G, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } });
    h.store.setKv('dispatch.profile', JSON.stringify({ runner: 'codex', executionProfile: { ...PROFILE, features: { effortOmission: false }, digest: 'a'.repeat(64) } }));
    markExhausted(h.store, { name: 'codex', resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    await h.orch.tick();
    expect(h.store.listLaunches({ status: ['claimable', 'preparing', 'launching', 'live'] })).toEqual([]);
    expect(h.orch.entry('T1').status.kind).toBe('unstarted');
    expect(h.orch.limitPools()).toMatchObject([{ name: 'codex', held: 1 }]);
    expect(h.orch.routeHold('T1')).toMatchObject({ name: 'codex' });
    const preview = await http(h, '/v1/claims/preview', { workerId: 'codex-1', executionProfile: PROFILE });
    expect(preview.body['verdict']).toBe('standby');
  });

  it('without an advertised destination a source-held task stays admitted while an allowed target is open, and is held only when every route is', async () => {
    h = await makeSlice({ graph: G, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } });
    markExhausted(h.store, { name: 'claude-code', resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId)).toEqual(['T1']);
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId)).toEqual(['T1']);
    expect(h.orch.limitPools()).toMatchObject([{ name: 'claude-code', held: 0 }]);
    markExhausted(h.store, { name: 'codex', resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    await h.orch.tick();
    expect(h.store.listLaunches({ status: 'claimable' })).toEqual([]);
    expect(h.orch.limitPools()).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'claude-code', held: 1 })]));
  });
});

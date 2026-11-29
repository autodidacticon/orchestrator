/**
 * POST /v1/claims with the negotiation fields of provider-profile-equivalence task 3.1, over the real API: the claim
 * key never reaches the `operator.claim` event or the reservation event, a malformed request is refused naming its
 * field, and a request without the fields keeps the exact claim unchanged.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { makeSlice, type SliceHarness } from './harness.js';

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
  - { id: T2, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }
`;
const KEY = 'secret-claim-key-0123456789';
const ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const PROFILE = { protocol: 1, runner: 'codex', inventory: [{ runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effortControl: { kind: 'levels', levels: ALL } }] };
const POLICY = { mode: 'pull-equivalent', allowedTargets: [{ runner: 'claude-code', provider: 'anthropic' }, { runner: 'codex', provider: 'openai' }] };

describe('negotiated claims over the API', () => {
  it('keeps the claim key out of every event, refuses a malformed request, and leaves exact claims unchanged', async () => {
    h = await makeSlice({ graph: G, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } });
    await h.orch.tick();
    const bad = await http(h, '/v1/claims', { workerId: 'codex-1', claimKey: KEY });
    expect(bad).toMatchObject({ status: 400, body: { code: 'invalidNegotiation', field: 'executionProfile' } });
    const r = await http(h, '/v1/claims', { workerId: 'codex-1', executionProfile: PROFILE, claimKey: KEY, graphRev: h.orch.graphRev() });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ pending: true, taskId: 'T1' });
    expect(r.body['token']).toBeUndefined();
    const events = h.store.listEvents({ kinds: ['operator.claim', 'launch.bindingReserved'] });
    expect(events.map((e) => e.kind)).toEqual(['operator.claim', 'operator.claim', 'launch.bindingReserved']);
    expect(events[1]!.payload).toMatchObject({ workerId: 'codex-1', negotiated: true });
    expect(JSON.stringify(events)).not.toContain(KEY);
    expect(JSON.stringify(events)).not.toContain(h.store.listLaunches({ taskId: 'T1' })[0]!.pendingBinding!.keyHash);
    // An exact claim without the fields takes the unreserved launch, with its token, as before.
    const exact = await http(h, '/v1/claims', { workerId: 'claude-1' });
    expect(exact).toMatchObject({ status: 200, body: { taskId: 'T2' } });
    expect(typeof exact.body['token']).toBe('string');
    expect(h.store.listEvents({ kind: 'operator.claim' }).at(-1)!.payload).not.toHaveProperty('negotiated');
  });
});

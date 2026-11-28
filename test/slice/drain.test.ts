/**
 * The API drain against a real orchestrator: a block waiting for its answer is parked, so the drain does not wait for
 * it, while a heartbeat in flight is answered. See specs/operator-control "Container mode: drain and long waits".
 */
import { afterEach, describe, expect, it } from 'vitest';
import { makeSlice, type SliceHarness } from './harness.js';

let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const G = `nodes:
  - { id: T1, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }
`;

function post(route: string, body: Record<string, unknown>, token?: string): Promise<Response> {
  return fetch(`${h!.orch.apiBaseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
}

describe('API drain with a waiting block', () => {
  it('a block waiting for its answer does not hold the drain; the close cuts it and the task stays waiting', async () => {
    h = await makeSlice({ graph: G, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000 } } });
    await h.orch.tick();
    const claim = (await (await post('/v1/claims', { workerId: 'w1' })).json()) as { launchId: string; token: string };
    expect(claim.launchId).toBeTruthy();

    const block = post(`/v1/launches/${claim.launchId}/block`, { seq: 1, kind: 'needsDecision', message: 'which?' }, claim.token).then(
      (r) => r.status,
      () => 'cut',
    );
    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'waiting', 10_000);
    // Parked once it waits: nothing the drain must answer.
    await h.waitFor(() => h!.server.busy === 0, 5_000);

    const started = Date.now();
    expect(await h.server.drain(5_000)).toEqual({ drained: true, busy: 0 });
    expect(Date.now() - started).toBeLessThan(1_000);
    await h.server.close();
    expect(await block).toBe('cut');
    // The question stands; the agent asks again with the same seq after the restart.
    expect(h.orch.entry('T1').status).toMatchObject({ kind: 'waiting', seq: 1 });
  }, 30_000);
});

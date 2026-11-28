import { afterEach, describe, expect, it } from 'vitest';
import { makeSlice, type SliceHarness } from './harness.js';
let h: SliceHarness;
afterEach(async () => { await h?.cleanup(); });
const parent = '11111111-1111-4111-8111-111111111111';
const child = '22222222-2222-4222-8222-222222222222';
const other = '33333333-3333-4333-8333-333333333333';
async function post(route: string, body: Record<string, unknown>, attachment = 'owner') {
  const r = await fetch(`${h.orch.apiBaseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch-attachment': attachment }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}
describe('native Codex ownership', () => {
  it('gates native claims, binds one fresh child per launch, persists across restart and scopes cleanup to the coordinator', async () => {
    h = await makeSlice({ kind: 'codex', graph: 'nodes:\n  - { id: A, deps: [], acceptanceCriteria: [a] }\n  - { id: B, deps: [], acceptanceCriteria: [a] }', config: { leaseTtlMs: 60000, runner: { mode: 'pull' } } });
    await h.orch.tick();
    const claim = (workerId: string, taskId: string, args = {}) => post('/v1/claims', { workerId, taskId, runner: 'codex', native: true, attachment: 'owner', ...args });
    expect((await claim('a', 'A')).status).toBe(409);
    expect((await post('/v1/attachments', { id: 'owner', pids: [process.pid], session: { host: 'codex', id: parent } })).status).toBe(200);
    expect((await claim('a', 'A', { runner: ['codex', 'claude-code'] })).status).toBe(409);
    const a = await claim('a', 'A'); const b = await claim('b', 'B');
    expect(a).toMatchObject({ status: 200, body: { native: { coordinator: parent }, runner: 'codex' } });
    const la = String(a.body['launchId']); const lb = String(b.body['launchId']);
    const bind = (launchId: string, workerId: string, childId: string, attachment = 'owner') => post(`/v1/launches/${launchId}/child`, { workerId, childId }, attachment);
    expect((await bind(la, 'a', child, 'foreign')).status).toBe(409);
    expect((await bind(la, 'wrong', child)).status).toBe(409);
    expect((await bind(la, 'a', parent)).status).toBe(409);
    expect(await bind(la, 'a', child)).toMatchObject({ status: 200, body: { repeated: false } });
    expect(await bind(la, 'a', child)).toMatchObject({ status: 200, body: { repeated: true } });
    expect((await bind(la, 'a', other)).status).toBe(409);
    expect((await bind(lb, 'b', child)).status).toBe(409);
    expect((await bind(lb, 'b', other)).status).toBe(200);
    expect((await claim('a', 'A', { native: false })).status).toBe(409);
    await h.restart();
    expect(h.orch.status().workers).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'a', native: { coordinator: parent, child } })]));
    expect(h.orch.status().attachments[0]?.session).toEqual({ host: 'codex', id: parent });
    await post('/v1/attachments/ended', { session: { host: 'codex', id: child }, pids: [99, process.pid] });
    await h.orch.tick();
    expect(h.store.getLaunch(la)?.status).toBe('live');
    await post('/v1/attachments/ended', { session: { host: 'codex', id: parent } });
    await h.orch.tick();
    for (const id of [la, lb]) expect(h.store.getLaunch(id)).toMatchObject({ status: 'ended', endReason: 'released' });
    expect(h.orch.entry('A').attempts).toBe(0); expect(h.orch.entry('B').attempts).toBe(0);
  });
});

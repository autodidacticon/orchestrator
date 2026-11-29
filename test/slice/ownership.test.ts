import { afterEach, describe, expect, it } from 'vitest';
import { mapIssues } from '../../src/import/mapping.js';
import { setTracker, type OutboxEffect } from '../../src/state/store.js';
import { drainOnce, FakeTracker } from './fake-tracker.js';
import { makeSlice, type SliceHarness } from './harness.js';

let h: SliceHarness | undefined;
afterEach(async () => { await h?.cleanup(); h = undefined; });
const graph = 'nodes:\n  - { id: A, deps: [], behavior: hang, trackerState: open }';
async function http(method: 'GET' | 'POST' | 'PUT', route: string, body?: unknown) {
  const res = await fetch(`${h!.orch.apiBaseUrl}${route}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}
async function pending(): Promise<OutboxEffect[]> {
  await h!.orch.waitDurable();
  return (await http('GET', '/v1/outbox')).body.effects as OutboxEffect[];
}

describe('assignment outbox protocol', () => {
  it.each(['linear', 'atlassian', 'github'] as const)('imports, assigns and recovers %s ownership without repeated writes', async (kind) => {
    h = await makeSlice({ graph: 'nodes: []', fileGraph: true, config: { runner: { mode: 'pull' } } });
    const tracker = { kind, workspace: 'workspace', assignee: 'bot' };
    const mapped = mapIssues({ root: 'E', tracker, issues: [
      { id: 'E', state: 'open' },
      { id: 'A', parent: 'E', state: 'open', assignees: [] },
      { id: 'human', parent: 'E', state: 'open', assignees: ['alice'] },
    ] });
    const imported = await http('PUT', '/v1/graph', { content: mapped.content, tracker });
    expect(imported.body.accepted).toBe(true);
    expect(h.orch.status().tracker).toMatchObject(tracker);
    await h.orch.tick();
    expect(h.store.listLaunches()).toEqual([]);
    const [effect] = await pending();
    expect(effect?.kind).toBe('assign');
    const fake = new FakeTracker();
    // Vendor write succeeds, but the acknowledgement is lost before restart.
    fake.assign('A', 'bot', kind);
    await h.restart();
    await h.orch.tick();
    expect((await pending()).map(e => e.id)).toEqual([effect!.id]);
    await drainOnce(h.orch.apiBaseUrl, fake);
    expect(fake.assignmentWrites).toBe(1);
    const duplicate = await http('POST', `/v1/outbox/${effect!.id}/ack`, { result: { assigned: false, assignees: [], reason: 'late' } });
    expect(duplicate.body).toMatchObject({ duplicate: true, effect: { result: { assigned: true, assignees: ['bot'] } } });
    await h.orch.tick();
    expect(h.orch.status().claimable).toEqual(['A']);
    expect(h.store.listLaunches({ taskId: 'human' })).toEqual([]);
    expect(fake.issue('A').assignees).toEqual(['bot']);
  });

  it('rejects invalid acknowledgements and holds the issue on permission errors', async () => {
    h = await makeSlice({ graph, config: { runner: { mode: 'pull' } } });
    setTracker(h.store, { kind: 'github', assignee: 'BOT', recordedAt: 1 });
    await h.orch.tick();
    const [effect] = await pending();
    for (const result of [{}, { skipped: true }, { assigned: true, assignees: [] }, { assigned: true, assignees: ['alice'] }, { assigned: true, assignees: ['bot', 'alice'] }, { assigned: false, assignees: ['alice'] }]) {
      expect((await http('POST', `/v1/outbox/${effect!.id}/ack`, { result })).status).toBe(400);
    }
    expect(h.store.getOutbox(effect!.id)?.status).toBe('pending');
    const fake = new FakeTracker();
    fake.rejectAssignment.set('A', 'permission denied');
    for (let i = 0; i < 3; i++) {
      await drainOnce(h.orch.apiBaseUrl, fake);
      await h.orch.tick();
    }
    expect(h.orch.entry('A').status.kind).toBe('blocked');
    expect(h.store.listLaunches()).toEqual([]);
    expect(h.orch.status().trackerErrors).toMatchObject([{ kind: 'assign', error: 'permission denied' }]);
    fake.rejectAssignment.clear();
    h.orch.unblock('A');
    await h.orch.tick();
    fake.issue('A').assignees = ['bot'];
    await drainOnce(h.orch.apiBaseUrl, fake);
    await h.orch.tick();
    expect(h.orch.status().claimable).toEqual(['A']);
    expect(fake.assignmentWrites).toBe(0);
  });

  it('detects ownership changes after import without changing the issue', async () => {
    h = await makeSlice({ graph, config: { runner: { mode: 'pull' } } });
    setTracker(h.store, { kind: 'github', assignee: 'bot', recordedAt: 1 });
    await h.orch.tick();
    await pending();
    const fake = new FakeTracker();
    fake.issue('A').assignees = ['bot', 'alice'];
    await drainOnce(h.orch.apiBaseUrl, fake);
    await h.orch.tick();
    expect(h.orch.entry('A').status.kind).toBe('blocked');
    expect(h.store.listLaunches()).toEqual([]);
    expect(fake.issue('A').assignees).toEqual(['bot', 'alice']);
    expect(fake.assignmentWrites).toBe(0);
    expect(fake.states('A')).toEqual([]);
  });

  it('does not expose or accept a cancelled request before the next tick', async () => {
    h = await makeSlice({ graph, config: { runner: { mode: 'pull' } } });
    setTracker(h.store, { kind: 'linear', assignee: 'bot', recordedAt: 1 });
    await h.orch.tick();
    const [effect] = await pending();
    h.orch.cancel('A', 'cancelled before assignment');
    expect((await pending()).some(e => e.kind === 'assign')).toBe(false);
    expect((await http('POST', `/v1/outbox/${effect!.id}/ack`, { result: { assigned: true, assignees: ['bot'] } })).status).toBe(409);
    await h.orch.tick();
    expect(h.store.getOutbox(effect!.id)?.result).toMatchObject({ assigned: false });
    expect(h.store.listLaunches()).toEqual([]);
  });
});

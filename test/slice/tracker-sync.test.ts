import { afterEach, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config.js';
import { setTracker } from '../../src/state/store.js';
import { drainOnce, FakeTracker, relayOnce } from './fake-tracker.js';
import { makeSlice, type SliceHarness } from './harness.js';

const open: SliceHarness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.cleanup();
});

/** The list and the interval are left out unless a test names them, so the schema default is what the daemon runs with. */
const trackerCfg = (over: Partial<Config['tracker']> = {}): Omit<Config['tracker'], 'answerAuthors' | 'refreshMs'> & { answerAuthors?: string[]; refreshMs?: number } => ({
  enabled: 'auto', maxAttempts: 3, parentInProgress: true, commentOnDone: false, commentOnFail: false, doneAt: 'integration', answersFromComments: true, ...over,
});

const node = (id: string, deps: string[], behavior: string, kind?: string) =>
  `  - { id: ${id}, title: "${id} title", deps: [${deps.join(', ')}], behavior: "${behavior}"${kind ? `, kind: ${kind}, gated: true` : ''}, url: "https://tracker.example/${id}", trackerState: open }`;

async function slice(graph: string, over: Partial<Config['tracker']> = {}, record = true): Promise<SliceHarness> {
  const h = await makeSlice({ graph, config: { tracker: trackerCfg(over), leaseTtlMs: 60_000, maxAttempts: 2 } });
  if (record) setTracker(h.store, { kind: 'linear', workspace: 'acme', recordedAt: 1 });
  open.push(h);
  return h;
}

async function post(h: SliceHarness, route: string, body: Record<string, unknown> = {}) {
  const res = await fetch(`${h.orch.apiBaseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('tracker sync through a fake tracker', () => {
  const G = ['nodes:', node('T1', [], 'blockAndWait:pick'), node('T2', ['T1'], 'commitAndSubmit'), node('T3', [], 'fail:cannot'), node('T5', [], 'hang'), node('MVP', ['T2'], '', 'milestone'), ''].join('\n');

  it('mirrors states and comments per issue through question, answer, exhaustion, publication, review, acceptance, and cancellation', async () => {
    const h = await slice(G);
    const tracker = new FakeTracker();
    const base = h.orch.apiBaseUrl;
    await h.orch.tick();
    // Agents may already have asked or failed by the time the tick returns; each has launched once.
    for (const id of ['T1', 'T3', 'T5']) expect(h.store.listLaunches({ taskId: id }).length).toBeGreaterThan(0);
    await drainOnce(base, tracker);
    expect(tracker.states('T1')).toEqual(['started']);
    expect(tracker.states('T3')).toEqual(['started']);
    expect(tracker.states('T5')).toEqual(['started']);
    expect(tracker.states('MVP')).toEqual([]);

    await h.waitFor(() => h.orch.entry('T1').status.kind === 'waiting');
    await h.waitFor(() => h.orch.entry('T3').status.kind === 'blocked', 30_000);
    await drainOnce(base, tracker);
    expect(tracker.comments('T1')).toEqual([expect.stringContaining('pick')]);
    expect(tracker.comments('T1')[0]).toContain('- a\n- b');
    expect(tracker.issue('T1').comments[0]!.body).toMatch(/\n\n— orchestrator run \S+ · event \d+$/);
    expect(tracker.comments('T3')).toEqual([expect.stringContaining('attempts exhausted')]);
    expect(tracker.comments('T3')[0]).toContain('What would unblock it: y');
    expect(tracker.states('T3')).toEqual(['started']);

    expect((await post(h, '/v1/tasks/T1/answer', { text: 'b' })).status).toBe(200);
    await h.waitFor(() => h.orch.entry('MVP').status.kind === 'submitted', 30_000);
    await drainOnce(base, tracker);
    expect(tracker.states('T1')).toEqual(['started', 'completed']);
    expect(tracker.states('T2')).toEqual(['started', 'completed']);
    expect(tracker.states('MVP')).toEqual(['started']);
    const mvp = h.orch.entry('MVP');
    expect(tracker.comments('MVP')).toEqual([expect.stringContaining(`version 1 at ${mvp.integrationSha}`)]);
    // The ready-for-review comment is a short notice without task lines. See specs/tracker-sync "Comment effects".
    expect(tracker.comments('MVP')[0]!.split('\n').filter((l) => l.startsWith('- '))).toEqual([]);
    expect(tracker.comments('T1')).toHaveLength(1);

    expect((await post(h, `/v1/milestones/MVP/accept`, { sha: mvp.integrationSha, version: 1 })).status).toBe(200);
    expect((await post(h, '/v1/tasks/T5/cancel', { reason: 'not needed' })).status).toBe(200);
    await h.orch.tick();
    await drainOnce(base, tracker);
    expect(tracker.states('MVP')).toEqual(['started', 'completed']);
    expect(tracker.comments('MVP')).toEqual([expect.stringContaining('ready for review'), `Milestone accepted: version 1 at ${mvp.integrationSha}.`]);
    expect(tracker.states('T5')).toEqual(['started', 'canceled']);
    expect(tracker.comments('T5')).toEqual([]);
    expect(tracker.comments('T2')).toEqual([]);

    const status = h.orch.status();
    expect(status.outboxPending).toBe(0);
    expect(status.trackerErrors).toEqual([]);
    const applied = h.store.listOutbox({ status: 'applied' });
    expect(applied.length).toBeGreaterThanOrEqual(12);
    expect(applied.every((e) => e.result && typeof e.result === 'object' && ('stateId' in (e.result as object) || 'commentId' in (e.result as object)))).toBe(true);
  }, 60_000);

  it('the same run without a tracker recorded produces no effects', async () => {
    const h = await slice(G, {}, false);
    await h.orch.tick();
    for (const id of ['T1', 'T3', 'T5']) expect(h.store.listLaunches({ taskId: id }).length).toBeGreaterThan(0);
    expect(h.store.listOutbox()).toEqual([]);
    expect(h.orch.status().outboxPending).toBe(0);
  });

  it('a drainer that died after posting is reconciled by the marker; rejections retry to the cap and hold later effects for the issue', async () => {
    const G2 = ['nodes:', node('T1', [], 'blockAndWait:pick'), node('T2', [], 'commitAndSubmit'), ''].join('\n');
    const h = await slice(G2);
    const tracker = new FakeTracker();
    const base = h.orch.apiBaseUrl;
    await h.orch.tick();
    await h.waitFor(() => h.orch.entry('T1').status.kind === 'waiting');
    await h.waitFor(() => h.orch.entry('T2').status.kind === 'done', 30_000);
    const pending = h.store.listOutbox({ status: 'pending' });
    expect(pending.map((e) => [e.taskId, e.kind])).toEqual([
      ['T1', 'setState'], ['T2', 'setState'], ['T1', 'comment'], ['T2', 'setState'],
    ]);
    // A previous drainer posted the question and died before acknowledging.
    const question = pending.find((e) => e.taskId === 'T1' && e.kind === 'comment')!;
    const { commentId: earlier } = tracker.postComment('T1', `${String(question.payload['body'])}\n\n${String(question.payload['marker'])}`);
    // The tracker rejects T2's state.
    tracker.rejectState.set('T2', 'workflow has no started state');

    const first = await drainOnce(base, tracker);
    expect(first.rejected).toEqual([{ id: pending[1]!.id, error: 'workflow has no started state' }]);
    expect(first.skipped).toEqual([pending[3]!.id]);
    expect(tracker.issue('T1').comments).toHaveLength(1);
    expect(h.store.getOutbox(question.id)).toMatchObject({ status: 'applied', result: { commentId: earlier, found: true } });
    expect(h.store.getOutbox(pending[1]!.id)).toMatchObject({ status: 'pending', attempts: 1 });
    expect(h.store.getOutbox(pending[3]!.id)).toMatchObject({ status: 'pending', attempts: 0 });
    expect(tracker.states('T2')).toEqual([]);

    await drainOnce(base, tracker);
    const third = await drainOnce(base, tracker);
    expect(third.rejected).toHaveLength(1);
    expect(h.store.getOutbox(pending[1]!.id)).toMatchObject({ status: 'failed', attempts: 3 });
    expect(h.orch.status().trackerErrors).toEqual([{ id: pending[1]!.id, taskId: 'T2', kind: 'setState', attempts: 3, error: 'workflow has no started state' }]);
    expect(h.store.getOutbox(pending[3]!.id)).toMatchObject({ status: 'pending', attempts: 0 });

    tracker.rejectState.delete('T2');
    const fourth = await drainOnce(base, tracker);
    expect(fourth.applied).toEqual([pending[3]!.id]);
    expect(tracker.states('T2')).toEqual(['completed']);
    expect(h.orch.status().outboxPending).toBe(0);
  }, 60_000);

  it('done at milestone acceptance end to end, and a human comment answers the question once', async () => {
    const G3 = ['nodes:', node('T1', [], 'blockAndWait:pick'), node('MVP', ['T1'], '', 'milestone'), ''].join('\n');
    const h = await slice(G3, { doneAt: 'milestoneAccepted' });
    const tracker = new FakeTracker();
    const base = h.orch.apiBaseUrl;
    const relayed = new Set<string>();
    setTracker(h.store, { kind: 'linear', workspace: 'acme', assignee: 'u-alice', recordedAt: 1 });
    await h.orch.tick();
    await drainOnce(base, tracker);
    await h.orch.tick();
    await h.waitFor(() => h.orch.entry('T1').status.kind === 'waiting');
    await drainOnce(base, tracker);
    expect(await relayOnce(base, tracker, relayed)).toEqual([]);
    const human = tracker.humanComment('T1', 'b', 'u-alice');
    const relays = await relayOnce(base, tracker, relayed);
    expect(relays).toMatchObject([{ task: 'T1', commentId: human, status: 200 }]);
    await h.waitFor(() => h.orch.entry('MVP').status.kind === 'submitted', 30_000);
    expect(await relayOnce(base, tracker, relayed)).toEqual([]);
    const late = await post(h, '/v1/tasks/T1/answer', { text: 'b again' });
    expect(late.status).toBe(409);
    expect(String(late.body['reason'])).toMatch(/T1 is done/);

    await drainOnce(base, tracker);
    expect(tracker.states('T1')).toEqual(['started']);
    expect(tracker.comments('T1')).toEqual([expect.stringContaining('pick'), expect.stringMatching(/^Integrated as [0-9a-f]+; the issue closes when its milestone is accepted\.$/)]);
    expect(tracker.states('MVP')).toEqual(['started']);
    const mvp = h.orch.entry('MVP');
    expect((await post(h, '/v1/milestones/MVP/accept', { sha: mvp.integrationSha, version: 1 })).status).toBe(200);
    await h.orch.tick();
    await drainOnce(base, tracker);
    expect(tracker.states('T1')).toEqual(['started', 'completed']);
    expect(tracker.states('MVP')).toEqual(['started', 'completed']);
    expect(h.orch.status().finished).toBe(true);
  }, 60_000);
});

// Source: GitHub issue #288 acceptance criteria; the daemon, not the skill, decides who may answer by comment.
describe('answers relayed from tracker comments name their author', () => {
  const G = ['nodes:', node('T1', [], 'blockAndWait:pick'), node('MVP', ['T1'], '', 'milestone'), ''].join('\n');

  async function waiting(over: Partial<Config['tracker']>, record: Parameters<typeof setTracker>[1], tracker: FakeTracker) {
    const h = await slice(G, over, false);
    setTracker(h.store, record);
    await h.orch.tick();
    await drainOnce(h.orch.apiBaseUrl, tracker);
    await h.orch.tick();
    await h.waitFor(() => h.orch.entry('T1').status.kind === 'waiting');
    return h;
  }
  const alice = { kind: 'linear', workspace: 'acme', assignee: 'u-alice', recordedAt: 1 } as const;

  it('relays the connected account by default, refuses another author with 403, and keeps the task waiting', async () => {
    const tracker = new FakeTracker();
    const h = await waiting({}, alice, tracker);
    const relayed = new Set<string>();
    const bob = tracker.humanComment('T1', 'ship it', 'u-bob');
    expect(await relayOnce(h.orch.apiBaseUrl, tracker, relayed)).toMatchObject([{ task: 'T1', commentId: bob, status: 403, body: { ok: false, answerAuthors: ['u-alice'] } }]);
    expect(h.orch.entry('T1').status.kind).toBe('waiting');
    expect(h.store.listEvents({ kind: 'operator.answer', taskId: 'T1' })).toEqual([]);
    const mine = tracker.humanComment('T1', 'b', 'u-alice');
    expect(await relayOnce(h.orch.apiBaseUrl, tracker, relayed)).toMatchObject([{ task: 'T1', commentId: mine, status: 200 }]);
    expect(h.store.listEvents({ kind: 'operator.answer', taskId: 'T1' }).map((e) => e.payload?.['text'])).toEqual(['b']);
    await h.waitFor(() => h.orch.entry('MVP').status.kind === 'submitted', 30_000);
  }, 60_000);

  it('answers 400 to a relay that names only one of author and commentId, and never treats it as a typed answer', async () => {
    const tracker = new FakeTracker();
    const h = await waiting({}, alice, tracker);
    for (const partial of [{ commentId: 'c1' }, { author: 'u-alice' }, { author: '', commentId: 'c1' }, { author: 7, commentId: 'c1' }, { author: null, commentId: null }, { author: 'u-alice', commentId: null }, { author: 'u-alice', commentId: ' ' }]) {
      expect(await post(h, '/v1/tasks/T1/answer', { text: 'b', ...partial }), JSON.stringify(partial)).toMatchObject({ status: 400 });
    }
    expect(h.orch.entry('T1').status.kind).toBe('waiting');
    expect(h.store.listEvents({ kind: 'operator.answer', taskId: 'T1' })).toEqual([]);
  }, 60_000);

  it('relays a listed author, and a list replaces the recorded account', async () => {
    const tracker = new FakeTracker();
    const h = await waiting({ answerAuthors: ['u-bob'] }, alice, tracker);
    const relayed = new Set<string>();
    tracker.humanComment('T1', 'b', 'u-alice');
    expect(await relayOnce(h.orch.apiBaseUrl, tracker, relayed)).toMatchObject([{ status: 403 }]);
    tracker.humanComment('T1', 'b', 'u-bob');
    expect(await relayOnce(h.orch.apiBaseUrl, tracker, relayed)).toMatchObject([{ status: 200 }]);
  }, 60_000);

  it('refuses every relayed author when no list and no recorded account exist, and still takes an answer typed in the session', async () => {
    const tracker = new FakeTracker();
    const h = await waiting({}, { kind: 'linear', workspace: 'acme', recordedAt: 1 }, tracker);
    tracker.humanComment('T1', 'b', 'u-alice');
    expect(await relayOnce(h.orch.apiBaseUrl, tracker, new Set())).toMatchObject([{ status: 403, body: { answerAuthors: [] } }]);
    expect((await post(h, '/v1/tasks/T1/answer', { text: 'b' })).status).toBe(200);
  }, 60_000);

  it('compares GitHub logins without case and reports the effective list in the outbox policy', async () => {
    const tracker = new FakeTracker();
    const h = await waiting({}, { kind: 'github', workspace: 'acme/app', assignee: 'Alice', recordedAt: 1 }, tracker);
    const listed = await fetch(`${h.orch.apiBaseUrl}/v1/outbox`);
    expect(((await listed.json()) as { policy: Record<string, unknown> }).policy).toMatchObject({ answerAuthors: ['Alice'] });
    tracker.humanComment('T1', 'b', 'alice');
    expect(await relayOnce(h.orch.apiBaseUrl, tracker, new Set())).toMatchObject([{ status: 200 }]);
  }, 60_000);
});

import { expect, it, vi } from 'vitest';
import { digestSatisfies, OperatorClient, type Until } from '../../src/operator/mcp-server.js';

const idle = ['launch.live', 'agent.heartbeat', 'operator.nudge', 'launch.notice', 'agent.report',
  'launch.usage', 'launch.ended', 'launch.usage', 'transition'];

async function replay(until: Until, controls = false) {
  const client = new OperatorClient({ env: {} });
  const calls = { waits: 0, reads: 0, emptyReads: 0, answers: 0, acks: 0 };
  let question = false;
  let pending = false;
  let enabled = false;
  let current = 0;
  const seen: string[] = [];
  vi.spyOn(client, 'call').mockImplementation(async (_repo, _method, route) => {
    if (route === '/v1/status') return { status: 200, body: { latestSeq: current } };
    if (route === '/v1/outbox') {
      calls.reads++;
      if (!pending) calls.emptyReads++;
      return { status: 200, body: { effects: pending ? [{ id: 7 }] : [] } };
    }
    if (route === '/v1/outbox/7/ack') {
      expect(pending).toBe(true);
      pending = false;
      calls.acks++;
      return { status: 200, body: { ok: true } };
    }
    if (route === '/v1/tasks/T1/answer') {
      expect(question).toBe(true);
      question = false;
      calls.answers++;
      return { status: 200, body: { ok: true } };
    }
    const query = new URL(route, 'http://daemon').searchParams;
    expect(query.get('after')).toBe(String(current));
    const events = [];
    if (Number(query.get('wait')) > 0) {
      const kind = idle[current];
      if (!kind) throw new Error('monitor read past the final cursor');
      current++;
      if (controls && current === 3) question = true;
      if (controls && current === 7) {
        enabled = true;
        pending = true;
      }
      events.push({ seq: current, kind });
    }
    return { status: 200, body: { seq: current, events, digest: {
      finished: current === idle.length, openQuestions: question ? ['T1'] : [],
      trackerEnabled: enabled, outboxReady: enabled && pending, outboxPending: Number(pending),
    } } };
  });
  const api = client.at(undefined);
  let afterSeq: number | undefined;
  for (;;) {
    calls.waits++;
    const { body } = await api.wait({ until, afterSeq });
    expect(body['matched']).toBe(true);
    afterSeq = Number(body['seq']);
    seen.push(...(body['events'] as { kind: string }[]).map((event) => event.kind));
    const digest = body['digest'] as Record<string, unknown>;
    if (until === 'any' || digest['outboxReady']) {
      const box = await api.call('GET', '/v1/outbox');
      for (const effect of box.body['effects'] as { id: number }[]) await api.call('POST', '/v1/outbox/' + effect.id + '/ack');
    }
    if ((digest['openQuestions'] as string[]).includes('T1')) await api.call('POST', '/v1/tasks/T1/answer');
    if (digest['finished']) break;
  }
  return { ...calls, seen, afterSeq };
}

it('replays nine idle wakeups with tracking disabled and preserves the detailed cursor path', async () => {
  expect(await replay('any')).toMatchObject({ waits: 9, reads: 9, emptyReads: 9, seen: idle, afterSeq: 9 });
  expect(await replay('actionable')).toMatchObject({ waits: 1, reads: 0, emptyReads: 0, seen: [], afterSeq: 9 });
});

it('answers the mid-wait question and drains a newly enabled tracker effect exactly once', async () => {
  expect(await replay('actionable', true)).toEqual({ waits: 3, reads: 1, emptyReads: 0, answers: 1, acks: 1, seen: [], afterSeq: 9 });
});

it.each([
  { awaitingReview: ['M1'] }, { blocked: ['T1'] }, { stuck: ['T1'] }, { stalled: true },
  { needsConfig: ['checkCommand'] }, { runnerUnavailable: [{}] }, { profileHeld: [{}] },
  { proposals: [{}] }, { pausedReason: 'costBudget' }, { trackerErrors: [{}] }, { finished: true },
])('recognizes outstanding operator decisions even without new events: %j', (digest) => {
  expect(digestSatisfies(digest, 'actionable', 0)).toBe(true);
});

it('advances over routine events on a bounded timeout and keeps shutdown visible', async () => {
  const client = new OperatorClient({ env: {} });
  const call = vi.spyOn(client, 'call');
  call.mockResolvedValueOnce({ status: 200, body: { seq: 20, events: [{ kind: 'agent.heartbeat' }], digest: {} } });
  expect((await client.wait(undefined, { until: 'actionable', afterSeq: 19, timeoutMs: 0 })).body)
    .toMatchObject({ matched: false, seq: 20, events: [] });
  const shutdown = { kind: 'operator.shutdown', seq: 21 };
  call.mockResolvedValueOnce({ status: 200, body: { seq: 21, events: [shutdown], digest: {} } });
  expect((await client.wait(undefined, { until: 'actionable', afterSeq: 20 })).body)
    .toMatchObject({ matched: true, seq: 21, events: [shutdown] });
});

it('sleeps across heartbeats after reporting a persistent tracker error at the preceding cursor', async () => {
  const client = new OperatorClient({ env: {} });
  const call = vi.spyOn(client, 'call');
  const digest = { trackerErrors: [{ id: 1, error: 'permission denied' }] };
  call.mockResolvedValueOnce({ status: 200, body: { seq: 10, events: [], digest } });
  expect((await client.wait('repo', { afterSeq: 10, until: 'actionable' })).body['matched']).toBe(true);
  call.mockResolvedValueOnce({ status: 200, body: { seq: 11, events: [{ kind: 'agent.heartbeat' }], digest } });
  expect((await client.wait('repo', { afterSeq: 10, until: 'actionable', timeoutMs: 0 })).body)
    .toMatchObject({ matched: false, seq: 11 });
  call.mockResolvedValueOnce({ status: 200, body: { seq: 11, events: [], digest } });
  expect((await client.wait('another-repo', { afterSeq: 11, until: 'actionable' })).body['matched']).toBe(true);
});

// Source: GitHub issue #288 review: the spawn loops read the author list from the compact digest, and an empty list means nobody may answer by comment.
it('keeps the answer-author list in a compact actionable wait while a question is open, even when empty', async () => {
  const client = new OperatorClient({ env: {} });
  const call = vi.spyOn(client, 'call');
  const digest = { openQuestions: ['T1'], trackerAnswersFromComments: true, trackerAnswerAuthors: [] };
  call.mockResolvedValueOnce({ status: 200, body: { seq: 4, events: [], digest } });
  expect((await client.wait('repo', { afterSeq: 3, until: 'actionable', compact: true })).body['digest'])
    .toEqual({ openQuestions: ['T1'], trackerAnswersFromComments: true, trackerAnswerAuthors: [] });
  call.mockResolvedValueOnce({ status: 200, body: { seq: 5, events: [], digest: { ...digest, openQuestions: [], blocked: ['T2'], trackerAnswerAuthors: ['u-alice'] } } });
  expect((await client.wait('repo', { afterSeq: 4, until: 'actionable', compact: true })).body['digest'])
    .toEqual({ blocked: ['T2'], trackerAnswersFromComments: true });
});

// See specs/operator-mcp "Wait digest: limitPools".
it('the compact actionable wait keeps limitPools beside the other digest facts', async () => {
  const client = new OperatorClient({ env: {} });
  const pools = [{ name: 'claude-code', resetAt: 1_700_000_000_000, held: 2 }];
  vi.spyOn(client, 'call').mockImplementation(async (_repo, _method, route) => {
    if (route === '/v1/status') return { status: 200, body: { latestSeq: 0 } };
    return { status: 200, body: { events: [], seq: 0, digest: { finished: false, limitPools: pools, openQuestions: [] } } };
  });
  const r = await client.wait(undefined, { compact: true, until: 'actionable', timeoutMs: 1 });
  expect(r.body['digest']).toEqual({ limitPools: pools });
});

// Source: GitHub issue #289: a due refresh wakes an actionable wait and stays in the compact digest; a quiet digest without it adds nothing.
it('wakes on trackerRefreshDue, keeps it with its read time in a compact digest, and adds nothing when it is absent', async () => {
  const client = new OperatorClient({ env: {} });
  const call = vi.spyOn(client, 'call');
  call.mockResolvedValueOnce({ status: 200, body: { seq: 7, events: [], digest: { trackerRefreshDue: true, trackerReadAt: 1_700_000_000_000 } } });
  expect((await client.wait('repo', { afterSeq: 7, until: 'actionable', compact: true })).body).toMatchObject({ matched: true, digest: { trackerRefreshDue: true, trackerReadAt: 1_700_000_000_000 } });
  call.mockResolvedValueOnce({ status: 200, body: { seq: 8, events: [], digest: { openQuestions: [], blocked: [] } } });
  const quiet = await client.wait('repo', { afterSeq: 7, until: 'actionable', compact: true, timeoutMs: 0 });
  expect(quiet.body['digest']).toEqual({});
});

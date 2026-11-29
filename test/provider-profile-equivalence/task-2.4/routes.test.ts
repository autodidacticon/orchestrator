/**
 * provider-profile-equivalence task 2.4 over the real API, with the slice's real SubprocessRunner and the real probe on
 * the real file system: a codex kind configured to an absent absolute executable is `missing` and its spawn task is
 * held; the claude-code kind's custom `node …` command is `unknown`, never missing, and its task runs. The availability
 * routes need the operator token; refresh checks again now. No model CLI is executed.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { probeRunner } from '../../../src/runner/availability.js';
import { makeSlice, type SliceHarness } from '../../slice/harness.js';

let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const WORKER = 'worker-token-0123456789abcdef';
const OPERATOR = 'operator-token-0123456789abcdef';
const ABSENT = '/nonexistent-orch-task-2-4/bin/codex';

async function call(h: SliceHarness, method: string, route: string, token: string) {
  const res = await fetch(`${h.orch.apiBaseUrl}${route}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

const G = `nodes:
  - { id: T1, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }
  - { id: T2, deps: [], runner: codex, model: gpt-6.2-sol, effort: high, description: d, acceptanceCriteria: [a] }
`;

describe('task 2.4 over the API', () => {
  it('diagnoses each kind without executing it, holds the missing one, and serves report and refresh to the operator only', async () => {
    h = await makeSlice({
      graph: G,
      tokens: { worker: WORKER, operator: OPERATOR },
      config: { runner: { mode: 'spawn', confirmProfile: false, codex: { command: `${ABSENT} exec --json -m {model} - < {brief}` } } },
    });
    // The slice runs one SubprocessRunner for every kind, which the daemon reads as `other` (unknown) and never holds; the
    // production daemon registers one command runner per kind. Probe as that, with the real file system and PATH.
    expect((await h.orch.refreshRunnerAvailability()).runners.every((r) => r.reason === 'notCommandRunner')).toBe(true);
    h.orch.runnerProbe = (i) => probeRunner({ ...i, adapter: 'command' });
    await h.orch.refreshRunnerAvailability();
    await h.orch.tick();
    await h.orch.tick();
    // T1's custom node command is unknown (a found custom program), so it launched; T2's codex is provably absent.
    expect(h.store.listLaunches({ taskId: 'T1' })).toHaveLength(1);
    expect(h.store.listLaunches({ taskId: 'T2' })).toEqual([]);
    expect(h.orch.entry('T2')).toMatchObject({ attempts: 0, status: { kind: 'unstarted' } });

    expect((await call(h, 'GET', '/v1/runners/availability', WORKER)).status).toBe(401);
    expect((await call(h, 'POST', '/v1/runners/availability/refresh', WORKER)).status).toBe(401);
    const r = await call(h, 'GET', '/v1/runners/availability', OPERATOR);
    expect(r.status).toBe(200);
    const runners = r.body['runners'] as Array<Record<string, unknown>>;
    expect(runners.find((x) => x['runner'] === 'claude-code')).toMatchObject({ status: 'unknown', reason: 'customCommand', authentication: 'unknown' });
    expect(runners.find((x) => x['runner'] === 'codex')).toMatchObject({ status: 'missing', reason: 'executableMissing', executable: ABSENT });
    expect(r.body['unavailable']).toEqual([expect.objectContaining({ runner: 'codex', model: 'gpt-6.2-sol', effort: 'high', held: 1, sample: ['T2'] })]);

    const status = await call(h, 'GET', '/v1/status', OPERATOR);
    expect((status.body['runnerAvailability'] as Record<string, unknown>)['unavailable']).toHaveLength(1);

    const refreshed = await call(h, 'POST', '/v1/runners/availability/refresh', OPERATOR);
    expect(refreshed.status).toBe(200);
    expect(refreshed.body).toMatchObject({ ok: true, mode: 'spawn' });
    expect(h.store.listEvents({ kind: 'runner.availabilityRefreshed' })).toHaveLength(3);
    // Still absent after the refresh: still held, nothing substituted.
    await h.orch.tick();
    expect(h.store.listLaunches({ taskId: 'T2' })).toEqual([]);
    expect(h.orch.selectionFor('T2')).toMatchObject({ runner: 'codex', model: 'gpt-6.2-sol', effort: 'high' });
  });
});

/**
 * provider-profile-equivalence task 3.2 over the real API with authentication on: a negotiated reservation records the
 * hash of the worker token it was presented with; neither that hash nor the claim-key hash reaches a claim answer, the
 * preview, the status or any event; a legacy-shaped claim naming the worker id gets 409 and no token; the owner's
 * repeat (same token, key and profile) gets its launch back once bound.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { completeBinding, credentialHashOf } from '../../../src/launch/negotiation.js';
import { makeSlice, type SliceHarness } from '../../slice/harness.js';

let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const WORKER = 'worker-token-0123456789abcdef';
const OPERATOR = 'operator-token-0123456789abcdef';

async function call(h: SliceHarness, method: string, route: string, token: string, body?: Record<string, unknown>) {
  const res = await fetch(`${h.orch.apiBaseUrl}${route}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, text: await res.text() };
}

const G = `nodes:
  - { id: T1, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }
  - { id: T2, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }
`;
const KEY = 'secret-claim-key-0123456789';
const ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const PROFILE = { protocol: 1, runner: 'codex', inventory: [{ runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effortControl: { kind: 'levels', levels: ALL } }] };
const POLICY = { mode: 'pull-equivalent', allowedTargets: [{ runner: 'claude-code', provider: 'anthropic' }, { runner: 'codex', provider: 'openai' }] };

describe('task 3.2 over the API with tokens', () => {
  it('binds the worker token, keeps both hashes out of every answer and event, and refuses the worker id alone', async () => {
    h = await makeSlice({
      graph: G,
      tokens: { worker: WORKER, operator: OPERATOR },
      config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } },
    });
    await h.orch.tick();
    const claim = { workerId: 'codex-1', executionProfile: PROFILE, claimKey: KEY };
    const r = await call(h, 'POST', '/v1/claims', WORKER, claim);
    expect(r.status).toBe(202);
    const launch = h.store.listLaunches({ taskId: 'T1' })[0]!;
    const pb = launch.pendingBinding!;
    expect(pb.credentialHash).toBe(credentialHashOf(WORKER));
    const secrets = [KEY, WORKER, pb.keyHash, pb.credentialHash!, launch.token];

    // The legacy shape with the right worker token but the worker id alone: 409, no token, nothing written.
    const seq = h.store.latestEventSeq();
    const legacy = await call(h, 'POST', '/v1/claims', WORKER, { workerId: 'codex-1' });
    expect(legacy.status).toBe(409);
    expect(JSON.parse(legacy.text)).toMatchObject({ code: 'claimNotOwned' });
    // Only the route's own operator.claim audit event was appended.
    expect(h.store.listEvents({ afterSeq: seq }).map((e) => e.kind).filter((k) => k !== 'operator.claim')).toEqual([]);
    expect(h.store.getLaunch(launch.launchId)!.pendingBinding).toEqual(pb);

    // Preview and status show the reservation without either hash.
    const preview = await call(h, 'POST', '/v1/claims/preview', WORKER, { workerId: 'codex-1', executionProfile: PROFILE });
    const status = await call(h, 'GET', '/v1/status', OPERATOR);
    expect(preview.status).toBe(200);
    expect(status.status).toBe(200);
    for (const s of secrets) {
      expect(r.text).not.toContain(s);
      expect(legacy.text).not.toContain(s);
      expect(preview.text).not.toContain(s);
      expect(status.text).not.toContain(s);
    }

    // Bound (as task 3.4 will write it): the worker id alone still gets nothing; the owner gets its token.
    const now = h.orch.now();
    const entry = h.store.getEntry('T1')!;
    h.store.transaction(() => {
      h!.store.updateLaunch(launch.launchId, { status: 'live', pendingBinding: undefined, binding: completeBinding(pb, now), worker: { id: 'codex-1', claimedAt: now } });
      h!.store.setEntry('T1', { ...entry, lease: { ...entry.lease!, claimedAt: now, expiresAt: now + 60_000 } });
    });
    const legacyBound = await call(h, 'POST', '/v1/claims', WORKER, { workerId: 'codex-1', taskId: 'T1' });
    expect(legacyBound.status).toBe(409);
    expect(legacyBound.text).not.toContain(launch.token);
    const own = await call(h, 'POST', '/v1/claims', WORKER, claim);
    expect(own.status).toBe(200);
    expect(JSON.parse(own.text)).toMatchObject({ repeated: true, token: launch.token, binding: { state: 'bound', bindingId: pb.bindingId } });
    const status2 = await call(h, 'GET', '/v1/status', OPERATOR);
    const events = JSON.stringify(h.store.listEvents({}));
    for (const s of [KEY, WORKER, pb.keyHash, pb.credentialHash!]) {
      expect(own.text).not.toContain(s);
      expect(status2.text).not.toContain(s);
      expect(events).not.toContain(s);
    }
    // A preview naming the bound worker id (with or without its profile) reads neither hash nor the launch token.
    for (const body of [{ workerId: 'codex-1' }, { workerId: 'codex-1', executionProfile: PROFILE }]) {
      const p = await call(h, 'POST', '/v1/claims/preview', WORKER, body);
      expect(p.status).toBe(200);
      for (const s of [KEY, WORKER, pb.keyHash, pb.credentialHash!, launch.token]) expect(p.text).not.toContain(s);
    }
    expect(status2.text).not.toContain(launch.token);
  });
});

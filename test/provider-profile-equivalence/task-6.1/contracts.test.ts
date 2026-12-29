/**
 * provider-profile-equivalence task 6.1: clauses of the retained (modified) claim and profile-source scenarios that
 * the earlier tests cited in test/fixtures/equivalence/e2e/acceptance-manifest.json assert only in part. With the
 * policy off (the default) these contracts are unchanged by the change; this file pins each clause over the HTTP API.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseProfileField } from '../../../src/launch/negotiation.js';
import { makeSlice, type SliceHarness } from '../../slice/harness.js';

type Json = Record<string, any>;
let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

async function call(method: string, route: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${h!.orch.apiBaseUrl}${route}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}
const claim = (body: Json) => call('POST', '/v1/claims', body);
const row = (taskId: string) => h!.store.listLaunches({ taskId })[0]!;

const pull = { leaseTtlMs: 60_000, runner: { mode: 'pull' as const, claimWindowMs: 60_000, confirmProfile: false } };
const node = (id: string, extra = '') => `  - { id: ${id}, deps: [], behavior: hang, description: d, acceptanceCriteria: [a]${extra} }\n`;

describe('pull-runner Claim: the refusal bodies and unchanged rows', () => {
  it('a null, empty or unknown runner filter is 400 naming the runner kinds, and the parked launch stays claimable', async () => {
    h = await makeSlice({ graph: `nodes:\n${node('T1')}`, config: pull });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const before = row('T1');
    for (const runner of [null, [], 'gemini']) {
      const r = await claim({ workerId: 'w1', runner });
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      for (const kind of ['claude-code', 'codex', 'opencode']) expect(JSON.stringify(r.body), JSON.stringify(runner)).toContain(kind);
      expect(row('T1')).toEqual(before);
    }
  });

  it('a named live task and a named task of another kind are 409 and change no launch', async () => {
    h = await makeSlice({ graph: `nodes:\n${node('T1')}${node('T2', ', runner: codex')}`, config: pull });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 2);
    expect((await claim({ workerId: 'w1', taskId: 'T1' })).status).toBe(200);
    const live = row('T1');
    const parked = row('T2');
    const taken = await claim({ workerId: 'w2', taskId: 'T1' });
    expect(taken.status).toBe(409);
    expect(taken.body).toMatchObject({ state: 'live' });
    expect(taken.body['token']).toBeUndefined();
    const other = await claim({ workerId: 'w3', taskId: 'T2', runner: 'claude-code' });
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ runner: 'codex' });
    expect(row('T1')).toEqual(live);
    expect(row('T2')).toEqual(parked);
  });

  it('a worker holding a launch gets 409 naming it for another; a re-claim returns the same launch with its lease unchanged', async () => {
    h = await makeSlice({ graph: `nodes:\n${node('T1')}${node('T2')}`, config: pull });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 2);
    const first = await claim({ workerId: 'w1' });
    expect(first.status).toBe(200);
    const held = row(first.body['taskId']);
    const lease = h!.orch.entry(first.body['taskId']).lease!;
    expect(lease.expiresAt).toBe(first.body['leaseExpiresAt']);
    await new Promise((r) => setTimeout(r, 20));
    const again = await claim({ workerId: 'w1' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ launchId: held.launchId, token: held.token, repeated: true, leaseExpiresAt: lease.expiresAt });
    expect(h!.orch.entry(first.body['taskId']).lease).toEqual(lease);
    expect(row(first.body['taskId'])).toEqual(held);
    const other = first.body['taskId'] === 'T1' ? 'T2' : 'T1';
    const second = await claim({ workerId: 'w1', taskId: other });
    expect(second.status).toBe(409);
    expect(JSON.stringify(second.body)).toContain(held.launchId);
    expect(row(other).status).toBe('claimable');
  });

  it('an empty run answers 404 with paused: false and no token', async () => {
    h = await makeSlice({ graph: 'nodes: []', config: pull });
    await h.orch.tick();
    const empty = await claim({ workerId: 'w1' });
    expect(empty.status).toBe(404);
    expect(empty.body).toMatchObject({ paused: false });
    expect(empty.body['token']).toBeUndefined();
  });

  it('a claim of a task declaring model and effort carries them with the runner and commit policy', async () => {
    h = await makeSlice({ graph: `nodes:\n${node('T1', ', model: claude-sonnet-5-5, effort: high')}`, config: pull });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const r = await claim({ workerId: 'w1' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ runner: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high', commitPolicy: 'agent' });
  });
});

describe('model-selection and pull-runner: retained claim scenarios with the policy off', () => {
  it('a claim of a task declaring only model claude-sonnet-5-5 carries runner claude-code, that model and the run default effort', async () => {
    h = await makeSlice({ graph: `nodes:\n${node('T1', ', model: claude-sonnet-5-5')}`, config: pull });
    expect(h.orch.effective().profileEquivalence.value.mode).toBe('off');
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const r = await claim({ workerId: 'w1' });
    expect(r.status).toBe(200);
    // The run sets no effort, so the run default is the built-in claude-code default, medium.
    expect(r.body).toMatchObject({ runner: 'claude-code', model: 'claude-sonnet-5-5', effort: 'medium' });
  });

  it('a named claim of a task whose launch is live with a pid is 409 naming live, and no launch changes', async () => {
    // Mixed mode with no claim window: the launch is spawned at once and runs (hangs) with a pid.
    h = await makeSlice({ graph: `nodes:\n${node('T3')}`, config: { leaseTtlMs: 60_000, runner: { mode: 'mixed', claimWindowMs: 0, confirmProfile: false } } });
    await h.waitFor(() => h!.store.listLaunches({ taskId: 'T3', status: 'live' }).some((l) => typeof l.pid === 'number'), 20_000);
    const live = row('T3');
    expect(live.pid).toEqual(expect.any(Number));
    const r = await claim({ workerId: 'w1', taskId: 'T3' });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ state: 'live' });
    expect(r.body['token']).toBeUndefined();
    expect(h.store.listLaunches()).toEqual([live]);
  });
});

describe('P1 runner:claude-code: the import skills say an ordinary runner label is portable only under the enabled pull policy', () => {
  it.each(['claude-code', 'codex', 'opencode', 'agy'])('%s import skill', (host) => {
    const folder = host === 'agy' ? 'orchestrator-import' : 'import';
    const text = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), `../../../hosts/${host}/skills/${folder}/SKILL.md`), 'utf8').replace(/\s+/g, ' ');
    expect(text).toContain('Use it when the runner or model is a hard requirement (a required tool, a provider restriction, compliance)');
    expect(text).toContain('a plain `runner:` label is a preference that pull-mode provider equivalence may translate once the operator enables it (it is off by default)');
  });
});

describe('model-selection profile sources', () => {
  it('configure confirms the built-in values with source argument for both; a codex task on that claude-code run keeps codex defaults and their default sources', async () => {
    h = await makeSlice({ graph: `nodes:\n${node('T1')}${node('T2', ', runner: codex')}`, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: true } } });
    await h.orch.tick();
    expect(h.store.listLaunches()).toEqual([]);
    const put = await call('PUT', '/v1/config', { model: 'claude-opus-5-5', effort: 'medium' });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    await h.orch.tick();
    expect(row('T1')).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' });
    const status = (await call('GET', '/v1/status')).body;
    expect(status['config']['model']).toMatchObject({ value: 'claude-opus-5-5', source: 'argument' });
    expect(status['config']['effort']).toMatchObject({ value: 'medium', source: 'argument' });
    expect(status['profiles']).toEqual([expect.objectContaining({ runner: 'codex', model: 'gpt-6-astra', modelSource: 'default', effortSource: 'default', sample: ['T2'] })]);
    expect(Object.keys(h.orch.selectionFor('T2')).sort()).toEqual(['effort', 'model', 'runner']);
    expect(h.orch.selectionFor('T2')).toMatchObject({ runner: 'codex', model: 'gpt-6-astra' });
  });
});

describe('pull-runner bound profile immutability: route or quantization changes', () => {
  const doc = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../docs/provider-profile-equivalence.md'), 'utf8');
  const block = /<!-- example: profile-opencode -->\s*```json\n([\s\S]*?)\n```/.exec(doc)![1]!;
  const base = JSON.parse(block) as Json;
  const digest = (p: Json) => {
    const r = parseProfileField(p);
    if (!r.ok) throw new Error(JSON.stringify(r.refusal));
    return r.value.digest;
  };

  it('the execution-profile digest a bound claim is checked against changes with the endpoint policy, the deployment quantization and the adapter (effort transport) digest', () => {
    const variants: Json[] = [];
    const vary = (f: (e: Json) => void) => {
      const p = structuredClone(base);
      f(p['inventory'][0]);
      variants.push(p);
    };
    vary((e) => (e['endpointPolicyDigest'] = `sha256:${'1'.repeat(64)}`));
    vary((e) => (e['adapterDigest'] = `sha256:${'2'.repeat(64)}`));
    const local = (q: string): Json => ({ runner: 'opencode', author: 'qwen', model: 'local/qwen3-coder-next', servingProvider: 'local', endpointPolicy: 'lab-local', endpointPolicyDigest: `sha256:${'3'.repeat(64)}`, deployment: { checkpointRevision: 'r1', quantization: q, runtime: 'vllm-0.9' }, effortControl: { kind: 'unadjustable' } });
    const q8 = digest({ protocol: 1, runner: 'opencode', inventory: [local('q8_0')] });
    const q4 = digest({ protocol: 1, runner: 'opencode', inventory: [local('q4_k_m')] });
    expect(q8).not.toBe(q4);
    const digests = new Set([digest(base), ...variants.map(digest)]);
    expect(digests.size).toBe(3);
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { markExhausted } from '../../src/limits/index.js';
import { buildAliasRegistry, identifySource, openWeightTargetCell, referenceTargetCell } from '../../src/runner/coding-v1.js';
import { makeSlice, type SliceHarness } from './harness.js';

// See specs/scheduling-policy "A held pool is enforced at every start boundary" and specs/operator-control "Status report: limit pools".

let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

async function http(h: SliceHarness, route: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await fetch(`${h.orch.apiBaseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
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
  it('an exact claim of a parked portable task follows its source pool, whatever route is open elsewhere', async () => {
    h = await makeSlice({ graph: G, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } });
    await h.orch.tick();
    const launch = h.store.listLaunches({ status: 'claimable' })[0]!;
    const source = launch.runner as 'claude-code' | 'codex';
    const other = source === 'codex' ? 'claude-code' : 'codex';
    markExhausted(h.store, { name: source, resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    expect(h.orch.launchHold(launch)).toBeUndefined();
    const refused = await http(h, '/v1/claims', { workerId: 'w1', taskId: 'T1' });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'poolExhausted', pool: source });
    h.store.setKv('limit.pools', '{}');
    markExhausted(h.store, { name: other, resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    const granted = await http(h, '/v1/claims', { workerId: 'w1', taskId: 'T1' });
    expect(granted.status).toBe(200);
    const begin = await http(h, `/v1/launches/${granted.body['launchId']}/dispatch-receipt`, { operation: 'begin' }, { authorization: `Bearer ${granted.body['token']}` });
    expect(begin.body['action']).toBe('spawn');
  });

  it('an exact-only task has no other route: its source pool alone holds it', async () => {
    h = await makeSlice({ graph: G.replace('behavior: hang', 'behavior: hang, profilePolicy: exact'), config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } });
    const source = h.orch.selectionFor('T1').runner;
    markExhausted(h.store, { name: source, resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    expect(h.orch.routeHold('T1')).toMatchObject({ name: source });
    await h.orch.tick();
    expect(h.store.listLaunches({ status: ['claimable', 'preparing', 'launching', 'live'] })).toEqual([]);
  });

  it('a model-specific pool of an allowed target keeps that route open while the target runner pool is held', async () => {
    h = await makeSlice({
      graph: G,
      config: { leaseTtlMs: 60_000, limits: { pools: [{ name: 'astra', runners: ['claude-code', 'codex'], models: ['gpt-6.2-astra'] }] }, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } as never,
    });
    const source = h.orch.selectionFor('T1').runner;
    const other = source === 'codex' ? 'claude-code' : 'codex';
    markExhausted(h.store, { name: source, resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    markExhausted(h.store, { name: other, resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    expect(h.orch.routeHold('T1')).toBeUndefined();
  });
  it('an exact claim ignores an expired reservation whose target pool is held', async () => {
    h = await makeSlice({ graph: G, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } });
    await h.orch.tick();
    const launch = h.store.listLaunches({ status: 'claimable' })[0]!;
    const source = launch.runner as 'claude-code' | 'codex';
    const other = source === 'codex' ? 'claude-code' : 'codex';
    const pending = { state: 'pending', expiresAt: h.orch.now() - 1, workerId: 'w9', target: { runner: other, model: 'm', author: 'a' } };
    h.store.updateLaunch(launch.launchId, { pendingBinding: pending as never });
    markExhausted(h.store, { name: other, resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    const granted = await http(h, '/v1/claims', { workerId: 'w1', taskId: 'T1' });
    expect(granted.status).toBe(200);
  });
  it('an exact worker whose source pool is held keeps the task as standby work while another route is open', async () => {
    h = await makeSlice({ graph: G, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } });
    await h.orch.tick();
    const launch = h.store.listLaunches({ status: 'claimable' })[0]!;
    markExhausted(h.store, { name: launch.runner as string, resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    const preview = await http(h, '/v1/claims/preview', { workerId: 'w1', runner: launch.runner });
    expect(preview.body['verdict']).toBe('standby');
    expect(preview.body['counts']).toMatchObject({ claimable: 0, preparing: 1 });
  });

  it('a negotiating worker stays on standby for an exact-only task whose source pool is held, before and after the sweep', async () => {
    h = await makeSlice({ graph: G.replace('behavior: hang', 'behavior: hang, profilePolicy: exact'), config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } });
    const source = h.orch.selectionFor('T1').runner;
    const profile = { protocol: 1, runner: source, inventory: [{ runner: source, author: 'anthropic', model: 'claude-opus-5-5', effortControl: { kind: 'levels', levels: ['low', 'medium', 'high'] } }] };
    await h.orch.tick();
    markExhausted(h.store, { name: source, resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    const before = await http(h, '/v1/claims/preview', { workerId: 'w-exact', executionProfile: profile });
    expect(before.body['verdict']).toBe('standby');
    await h.orch.tick();
    expect(h.store.listLaunches({ status: ['claimable', 'preparing', 'launching', 'live'] })).toEqual([]);
    const after = await http(h, '/v1/claims/preview', { workerId: 'w-exact', executionProfile: profile });
    expect(after.body['verdict']).toBe('standby');
  });

  it('an advertisement retained from a local run never stands for a remote pool in admission or reporting', async () => {
    h = await makeSlice({ graph: G, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', access: 'remote', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } as never });
    h.store.setKv('run.destination', JSON.stringify({ value: 'remote-pool', source: 'file' }));
    h.store.setKv('dispatch.profile', JSON.stringify({ runner: 'codex', executionProfile: { ...PROFILE, features: { effortOmission: false }, digest: 'a'.repeat(64) } }));
    const source = h.orch.selectionFor('T1').runner;
    const other = source === 'codex' ? 'claude-code' : 'codex';
    markExhausted(h.store, { name: 'codex', resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    if (source === 'codex') markExhausted(h.store, { name: 'claude-code', resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    else expect(other).toBe('codex');
    expect(h.orch.routeHold('T1')).toBeUndefined();
  });

  it('a route the run\'s access and commit policy rule out never keeps a held task admitted', async () => {
    h = await makeSlice({ graph: G, config: { leaseTtlMs: 60_000, runner: { mode: 'pull', access: 'remote', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } as never });
    const source = h.orch.selectionFor('T1').runner;
    const other = source === 'codex' ? 'claude-code' : 'codex';
    markExhausted(h.store, { name: source, resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    const daemonCommits = h.orch.commitPolicyFor(other) === 'daemon';
    expect(daemonCommits).toBe(true);
    expect(h.orch.routeHold('T1')).toMatchObject({ name: source });
  });

  it('after the sweep a remote replica without the exact task\'s effort level does not wait for it', async () => {
    h = await makeSlice({ graph: G.replace('behavior: hang', 'behavior: hang, profilePolicy: exact'), config: { leaseTtlMs: 60_000, runner: { mode: 'pull', access: 'remote', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } as never });
    h.store.setKv('run.destination', JSON.stringify({ value: 'remote-pool', source: 'file' }));
    const source = h.orch.selectionFor('T1');
    const replica = (levels: string[]) => ({ protocol: 1, runner: source.runner, inventory: [{ runner: source.runner, author: 'anthropic', model: source.model, effortControl: { kind: 'levels', levels } }] });
    markExhausted(h.store, { name: source.runner, resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    await h.orch.tick();
    const matching = await http(h, '/v1/claims/preview', { workerId: 'w-ok', access: 'remote', executionProfile: replica([source.effort]) });
    const other = ['low', 'medium', 'high'].find((l) => l !== source.effort)!;
    const mismatched = await http(h, '/v1/claims/preview', { workerId: 'w-no', access: 'remote', executionProfile: replica([other]) });
    expect(matching.body['verdict']).toBe('standby');
    expect(mismatched.body['verdict']).not.toBe('standby');
  });

  it('holds a task whose only claimable role cell on an open runner is a held model', async () => {
    const source = { runner: 'claude-code', model: 'claude-opus-5-5' };
    const registry = buildAliasRegistry();
    if (!registry.ok) throw new Error('registry');
    const role = identifySource(registry.value, source.model)!.model.role!;
    const cell = referenceTargetCell(role, 'codex').model;
    h = await makeSlice({ graph: G, config: { leaseTtlMs: 60_000, limits: { pools: [{ name: 'cell', runners: ['codex'], models: [cell] }] }, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } } as never });
    const own = h.orch.selectionFor('T1');
    markExhausted(h.store, { name: own.runner, resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    markExhausted(h.store, { name: 'cell', resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    expect(h.orch.routeHold('T1')).toMatchObject({ name: own.runner });
  });

  it('keeps a held preserved model open to the selected cell another replica can claim, and ignores cells no claim selects', async () => {
    const kimi = 'openrouter/moonshotai/kimi-k3.1-pro';
    const deepseek = 'openrouter/deepseek/deepseek-v4-pro-0813';
    const route = { runner: 'opencode', servingProvider: 'openrouter', endpointPolicy: 'team-openrouter' };
    const policy = {
      mode: 'pull-equivalent',
      allowedTargets: [{ ...route, provider: 'moonshotai' }, { ...route, provider: 'deepseek' }],
      endpointPolicies: [{ id: 'team-openrouter', route: 'gateway', servingProvider: 'openrouter', endpoints: ['deepinfra'] }],
      targets: [{ ...openWeightTargetCell('deepseek-v4-pro-0813', 'team-openrouter') }],
    };
    h = await makeSlice({
      graph: G,
      config: {
        leaseTtlMs: 60_000,
        limits: { pools: [{ name: 'kimi', runners: ['opencode'], models: [kimi] }, { name: 'deepseek', runners: ['opencode'], models: [deepseek] }] },
        runner: { mode: 'pull', kind: 'opencode', claimWindowMs: 60_000, confirmProfile: false, opencode: { model: kimi, effort: 'high' }, profileEquivalence: policy as never },
      } as never,
    });
    expect(h.orch.selectionFor('T1')).toMatchObject({ runner: 'opencode', model: kimi });
    markExhausted(h.store, { name: 'kimi', resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    expect(h.orch.routeHold('T1')).toBeUndefined();
    markExhausted(h.store, { name: 'deepseek', resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    expect(h.orch.routeHold('T1')).toMatchObject({ name: 'kimi' });
  });

  it('dispatches a model-scoped hold\'s task across its reset only once unrelated work gives up the only slot', async () => {
    let now = 1_000_000;
    const graph = `nodes:
  - { id: T1, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }
  - { id: T2, deps: [], behavior: hang, model: claude-sonnet-5-5, description: d, acceptanceCriteria: [a] }
`;
    h = await makeSlice({ graph, clock: () => now, config: { capacity: 1, leaseTtlMs: 600_000, health: { gapAfterMs: 0 }, limits: { pools: [{ name: 'opus', runners: ['claude-code'], models: ['claude-opus-5-5'] }] }, runner: { mode: 'pull', claimWindowMs: 600_000 } } as never });
    expect(h.orch.selectionFor('T1')).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5' });
    expect(h.orch.selectionFor('T2')).toMatchObject({ runner: 'claude-code', model: 'claude-sonnet-5-5' });
    markExhausted(h.store, { name: 'opus', resetAt: now + 60_000, reason: 'usage limit reached' }, now);
    await h.orch.tick();
    expect(h.store.listLaunches({ status: ['claimable', 'preparing', 'launching', 'live'] }).map((l) => l.taskId)).toEqual(['T2']);
    const held = await http(h, '/v1/claims', { workerId: 'w-opus', taskId: 'T1' });
    expect(held.status).toBe(404);
    expect(h.orch.routeHold('T1')).toMatchObject({ name: 'opus' });
    const unrelated = await http(h, '/v1/claims', { workerId: 'w-sonnet', taskId: 'T2' });
    expect(unrelated.status).toBe(200);
    const begin = await http(h, `/v1/launches/${unrelated.body['launchId']}/dispatch-receipt`, { operation: 'begin' }, { authorization: `Bearer ${unrelated.body['token']}` });
    expect(begin.body['action']).toBe('spawn');
    now += 61_000;
    await h.orch.tick();
    expect(h.orch.limitPools()).toEqual([]);
    expect(h.orch.entry('T1').status.kind).toBe('unstarted');
    expect(h.store.listLaunches({ status: ['claimable', 'preparing', 'launching'] })).toEqual([]);
    const crowded = await http(h, '/v1/claims', { workerId: 'w-opus', taskId: 'T1' });
    expect(crowded.status).not.toBe(200);
    h.store.setEntry('T2', { ...h.orch.entry('T2'), status: { kind: 'done' } as never });
    h.store.updateLaunch(String(unrelated.body['launchId']), { status: 'ended' } as never);
    await h.orch.tick();
    const claimed = await http(h, '/v1/claims', { workerId: 'w-opus', taskId: 'T1' });
    expect(claimed.status).toBe(200);
    const spawn = await http(h, `/v1/launches/${claimed.body['launchId']}/dispatch-receipt`, { operation: 'begin' }, { authorization: `Bearer ${claimed.body['token']}` });
    expect(spawn.body['action']).toBe('spawn');
  });

  it.each([
    ['an authorized command that would send the omitted effort rules the route out', 'opencode run --format json --pure -m {model} --variant {effort} < {brief}', 'kimi'],
    ['the built-in command leaves the omission route open', undefined, undefined],
    ['an endpoint policy that requires reasoning rules out the omission route', undefined, 'kimi', ['reasoning']],
    ['an omit rule naming a target with no declared control still meets the reasoning requirement', undefined, 'kimi', ['reasoning'], true],
    ['an omit rule on a target with no declared control is refused when lossy effort is not allowed', undefined, 'kimi', undefined, true, false],
    ['an omit rule naming a target with no declared control still meets the command constraint', 'opencode run --format json --pure -m {model} --variant {effort} < {brief}', 'kimi', undefined, true],
  ] as Array<[string, string | undefined, string | undefined, string[]?, boolean?, boolean?]>)('%s', async (_what, command, held, requiredControls, ruleOnly, lossy = true) => {
    const kimi = 'openrouter/moonshotai/kimi-k3.1-pro';
    const qwen = ruleOnly ? 'openrouter/qwen/qwen-2.5-coder-32b-instruct' : 'openrouter/qwen/qwen3-coder-next';
    const route = { runner: 'opencode', servingProvider: 'openrouter', endpointPolicy: 'team-openrouter' };
    const policy = {
      mode: 'pull-equivalent',
      allowLossyEffort: lossy,
      allowedTargets: [{ ...route, provider: 'moonshotai' }, { ...route, provider: 'qwen' }],
      endpointPolicies: [{ id: 'team-openrouter', route: 'gateway', servingProvider: 'openrouter', endpoints: ['deepinfra'], ...(requiredControls ? { requiredControls } : {}) }],
      targets: ruleOnly ? [] : [openWeightTargetCell('qwen3-coder-next', 'team-openrouter')],
      rules: [{ id: 'omit-qwen', source: { model: kimi }, target: { ...route, author: 'qwen', model: qwen, effortAction: 'omit' } }],
    };
    h = await makeSlice({
      graph: G,
      config: {
        leaseTtlMs: 60_000,
        limits: { pools: [{ name: 'kimi', runners: ['opencode'], models: [kimi] }, { name: 'qwen', runners: ['opencode'], models: [qwen] }] },
        runner: { mode: 'pull', kind: 'opencode', claimWindowMs: 60_000, confirmProfile: false, opencode: { model: kimi, effort: 'high', ...(command ? { command } : {}) }, profileEquivalence: policy as never },
      } as never,
    });
    markExhausted(h.store, { name: 'kimi', resetAt: h.orch.now() + 60_000, reason: 'usage limit reached' }, h.orch.now());
    if (held) expect(h.orch.routeHold('T1')).toMatchObject({ name: held });
    else expect(h.orch.routeHold('T1')).toBeUndefined();
  });
});

/**
 * provider-profile-equivalence task 5.2: usage is accounted at the final model and serving route (design §8
 * "Provenance, safety, and accounting"; model-selection delta "Catalog evidence and route accounting" and "Original
 * selectors and resolved accounting").
 *
 * - The bound model is the only price key: the requested source model, the reported model and its normalized API ID
 *   are never priced, so a third-party GPT-OSS or Qwen endpoint is never priced as the first-party service.
 * - Harness/API IDs normalize only through an explicit identity (catalog API ID, the recorded serving provider's
 *   prefix, a registered harness ID on the same runner); a suffix, case change or other model is a conflict.
 * - Cost precedence: reported actual cost above zero, then the bound model's price, then unknown. A reported 0 is set
 *   aside (missing pricing is not free service); a self-hosted route without a price stays unknown and unpriced.
 * - A conflicting model or a backend outside the bound endpoint policy is a discrepancy: on the row, in a
 *   `launch.usageDiscrepancy` event and in `status.cost.usageDiscrepancies`.
 * - Unmetered and budget behavior is unchanged; rows without a final binding keep the legacy pricing contract.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { composeBrief } from '../../../src/brief/compose.js';
import { configSchema, type Config } from '../../../src/config.js';
import { accountBoundUsage, boundAccountingRoute, matchReportedBackend, matchReportedModel } from '../../../src/health/budgets.js';
import { endpointPolicyDigestOf } from '../../../src/runner/endpoint-policy.js';
import { endpointPolicySchema } from '../../../src/runner/equivalence.js';
import type { Launch, Store } from '../../../src/state/store.js';
import { usagePostBody } from '../../../src/worker/usage.js';
import { backends } from '../../state/backends.js';
import { makeHarness, type Harness } from '../../loop/harness.js';

type Json = Record<string, unknown>;

const OR = 'team-openrouter';
const OR_POLICY = { id: OR, route: 'gateway', servingProvider: 'openrouter', endpoints: ['deepinfra', 'together'] };
const OR_DIGEST = endpointPolicyDigestOf(endpointPolicySchema.parse(OR_POLICY));
const LOCAL = 'lab-vllm';
const LOCAL_POLICY = { id: LOCAL, route: 'local', servingProvider: 'lab', baseUrl: 'http://127.0.0.1:8000/v1', localOnly: true };
const LOCAL_DIGEST = endpointPolicyDigestOf(endpointPolicySchema.parse(LOCAL_POLICY));
const GPT_OSS = 'openrouter/openai/gpt-oss-120b';
const QWEN = 'openrouter/qwen/qwen3-coder-next';
const PRICE_ROUTE = { inputPerMTok: 0.1, outputPerMTok: 0.5 };
const PRICE_FIRST_PARTY = { inputPerMTok: 100, outputPerMTok: 1000 };
const TOKENS = { input: 1_000_000, output: 100_000 };

const cfg = (over: { prices?: Record<string, unknown>; policies?: unknown[] } = {}): Config =>
  configSchema.parse({ budgets: { prices: over.prices ?? {} }, runner: { profileEquivalence: { endpointPolicies: over.policies ?? [OR_POLICY, LOCAL_POLICY] } } });

const gptOssRoute = { model: GPT_OSS, runner: 'opencode' as const, author: 'openai', servingProvider: 'openrouter', endpointPolicy: OR, endpointPolicyDigest: OR_DIGEST, sourceModel: 'claude-sonnet-5-5' };
const localRoute = { model: 'lab/qwen3-coder-30b', runner: 'opencode' as const, author: 'qwen', servingProvider: 'lab', endpointPolicy: LOCAL, endpointPolicyDigest: LOCAL_DIGEST };

describe('explicit harness/API ID normalization', () => {
  it('recognizes the gateway API ID through the catalog identity and the recorded serving provider', () => {
    expect(matchReportedModel(gptOssRoute, 'openai/gpt-oss-120b')).toEqual({ match: 'normalized', by: 'catalog-api-id' });
    expect(matchReportedModel(gptOssRoute, GPT_OSS)).toEqual({ match: 'same' });
    expect(matchReportedModel(gptOssRoute, undefined)).toEqual({ match: 'unreported' });
    expect(matchReportedModel(localRoute, 'qwen3-coder-30b')).toEqual({ match: 'normalized', by: 'serving-provider-prefix' });
  });

  it('recognizes a registered harness ID of the same model on the same runner only', () => {
    expect(matchReportedModel({ model: 'claude-opus-5-5', runner: 'claude-code' }, 'opus')).toEqual({ match: 'normalized', by: 'harness-id' });
    // The Codex ID of the paired role is another model, not an alias.
    expect(matchReportedModel({ model: 'claude-opus-5-5', runner: 'claude-code' }, 'gpt-6.2-astra')).toEqual({ match: 'conflict' });
  });

  it('never matches by suffix, case, family or another serving provider', () => {
    for (const reported of ['openai/gpt-oss-120b:free', 'OpenAI/gpt-oss-120b', 'gpt-oss-120b', 'openai/gpt-oss-20b', 'deepinfra/openai/gpt-oss-120b', 'claude-sonnet-5-5'])
      expect(matchReportedModel(gptOssRoute, reported), reported).toEqual({ match: 'conflict' });
  });
});

describe('route pricing', () => {
  it('prices the route key, never the first-party key the API ID collides with', () => {
    const config = cfg({ prices: { [GPT_OSS]: PRICE_ROUTE, 'openai/gpt-oss-120b': PRICE_FIRST_PARTY, 'claude-sonnet-5-5': PRICE_FIRST_PARTY } });
    const r = accountBoundUsage(gptOssRoute, TOKENS, { model: 'openai/gpt-oss-120b' }, { config });
    expect(r.costUsd).toBe(0.15);
    expect(r.accounting).toMatchObject({ model: GPT_OSS, sourceModel: 'claude-sonnet-5-5', modelMatch: 'normalized', normalizedBy: 'catalog-api-id', costBasis: 'route-price', backendMatch: 'unreported' });
    expect(r.accounting).not.toHaveProperty('discrepancies');
  });

  it('leaves the cost unknown when only the first-party or source model has a price', () => {
    const config = cfg({ prices: { 'openai/gpt-oss-120b': PRICE_FIRST_PARTY, 'claude-sonnet-5-5': PRICE_FIRST_PARTY } });
    const r = accountBoundUsage(gptOssRoute, TOKENS, { model: 'openai/gpt-oss-120b' }, { config });
    expect(r.costUsd).toBeUndefined();
    expect(r.accounting.costBasis).toBe('unknown');
  });

  it('prefers the actual reported gateway cost over any price', () => {
    const r = accountBoundUsage(gptOssRoute, TOKENS, { model: 'openai/gpt-oss-120b', costUsd: 0.0731 }, { config: cfg({ prices: { [GPT_OSS]: PRICE_ROUTE } }) });
    expect(r).toMatchObject({ costUsd: 0.0731, accounting: { costBasis: 'reported' } });
  });

  it('sets a reported 0 aside: missing pricing is not free service', () => {
    const unpriced = accountBoundUsage(localRoute, TOKENS, { model: 'qwen3-coder-30b', costUsd: 0 }, { config: cfg() });
    expect(unpriced.costUsd).toBeUndefined();
    expect(unpriced.accounting).toMatchObject({ costBasis: 'unknown', zeroCostIgnored: true });
    const priced = accountBoundUsage(localRoute, TOKENS, { costUsd: 0 }, { config: cfg({ prices: { 'lab/qwen3-coder-30b': PRICE_ROUTE } }) });
    expect(priced).toMatchObject({ costUsd: 0.15, accounting: { costBasis: 'route-price', zeroCostIgnored: true } });
  });

  it('a conflicting model is a discrepancy and is priced as neither the source nor the reported model', () => {
    const config = cfg({ prices: { [GPT_OSS]: PRICE_ROUTE, 'claude-sonnet-5-5': PRICE_FIRST_PARTY } });
    const r = accountBoundUsage(gptOssRoute, TOKENS, { model: 'claude-sonnet-5-5' }, { config });
    expect(r.costUsd).toBeUndefined();
    expect(r.accounting).toMatchObject({ modelMatch: 'conflict', costBasis: 'unknown' });
    expect(r.accounting.discrepancies?.[0]).toContain('the requested source model');
    // An actual reported cost is still real spend and is counted; the discrepancy stays.
    const reported = accountBoundUsage(gptOssRoute, TOKENS, { model: 'openai/gpt-oss-20b', costUsd: 0.02 }, { config });
    expect(reported).toMatchObject({ costUsd: 0.02, accounting: { modelMatch: 'conflict', costBasis: 'reported' } });
    expect(reported.accounting.discrepancies).toHaveLength(1);
  });
});

describe('Claude request executed as Codex (model-selection delta "Original selectors and resolved accounting")', () => {
  const astra = { model: 'gpt-6.2-astra', runner: 'codex' as const, author: 'openai', sourceModel: 'claude-opus-5-5' };
  it('prices Codex tokens at GPT-6.2 Astra, never at Opus', () => {
    const both = cfg({ prices: { 'gpt-6.2-astra': PRICE_ROUTE, 'claude-opus-5-5': PRICE_FIRST_PARTY } });
    expect(accountBoundUsage(astra, TOKENS, { model: 'gpt-6.2-astra' }, { config: both })).toMatchObject({ costUsd: 0.15, accounting: { model: 'gpt-6.2-astra', sourceModel: 'claude-opus-5-5', costBasis: 'route-price', modelMatch: 'same' } });
    expect(accountBoundUsage(astra, TOKENS, {}, { config: both })).toMatchObject({ costUsd: 0.15, accounting: { modelMatch: 'unreported' } });
  });

  it('marks the cost unknown when only Opus has a price', () => {
    const r = accountBoundUsage(astra, TOKENS, {}, { config: cfg({ prices: { 'claude-opus-5-5': PRICE_FIRST_PARTY } }) });
    expect(r.costUsd).toBeUndefined();
    expect(r.accounting.costBasis).toBe('unknown');
  });

  it("recognizes an ID registered in the run policy's aliases, and nothing unregistered", () => {
    const aliases = [{ alias: 'astra', author: 'openai', model: 'gpt-6.2-astra', runner: 'codex', role: 'complex' }];
    const config = configSchema.parse({ budgets: { prices: { 'gpt-6.2-astra': PRICE_ROUTE } }, runner: { profileEquivalence: { aliases } } });
    expect(accountBoundUsage(astra, TOKENS, { model: 'astra' }, { config })).toMatchObject({ costUsd: 0.15, accounting: { modelMatch: 'normalized', normalizedBy: 'harness-id' } });
    expect(accountBoundUsage(astra, TOKENS, { model: 'astra' }, { config: cfg({ prices: { 'gpt-6.2-astra': PRICE_ROUTE } }) }).accounting.modelMatch).toBe('conflict');
  });
});

describe('reported backend against the bound endpoint policy', () => {
  const policies = [endpointPolicySchema.parse(OR_POLICY), endpointPolicySchema.parse(LOCAL_POLICY)];
  it('allows an allowlisted gateway endpoint and the pinned local base URL', () => {
    expect(matchReportedBackend(gptOssRoute, { endpoint: 'deepinfra' }, policies)).toEqual({ match: 'allowed' });
    expect(matchReportedBackend(localRoute, { baseUrl: 'http://127.0.0.1:8000/v1/' }, policies)).toEqual({ match: 'allowed' });
    expect(matchReportedBackend(gptOssRoute, undefined, policies)).toEqual({ match: 'unreported' });
  });

  it('flags an endpoint outside the allowlist or another server, even for the right model', () => {
    expect(matchReportedBackend(gptOssRoute, { endpoint: 'fireworks' }, policies)).toMatchObject({ match: 'outside' });
    expect(matchReportedBackend(localRoute, { baseUrl: 'https://openrouter.ai/api/v1' }, policies)).toMatchObject({ match: 'outside' });
    const r = accountBoundUsage(gptOssRoute, TOKENS, { backend: { endpoint: 'fireworks' } }, { config: cfg({ prices: { [GPT_OSS]: PRICE_ROUTE } }) });
    expect(r.accounting).toMatchObject({ backendMatch: 'outside', costBasis: 'route-price' });
    expect(r.accounting.discrepancies?.[0]).toContain('outside');
  });

  it('is unverified, not allowed, when the policy in force is not the bound one', () => {
    const changed = [endpointPolicySchema.parse({ ...OR_POLICY, endpoints: ['deepinfra', 'together', 'fireworks'] })];
    expect(matchReportedBackend(gptOssRoute, { endpoint: 'fireworks' }, changed)).toMatchObject({ match: 'unverified' });
    expect(matchReportedBackend(gptOssRoute, { endpoint: 'deepinfra' }, [])).toMatchObject({ match: 'unverified' });
  });

  it('is unverified when the report lacks the field the policy checks', () => {
    expect(matchReportedBackend(gptOssRoute, { baseUrl: 'https://openrouter.ai/api/v1' }, policies)).toMatchObject({ match: 'unverified' });
    expect(matchReportedBackend(localRoute, { endpoint: 'deepinfra' }, policies)).toMatchObject({ match: 'unverified' });
  });
});

describe('the worker usage post', () => {
  const result = JSON.stringify({ type: 'result', total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 2 } });
  it('passes a known backend through and never posts a zero cost', () => {
    expect(usagePostBody(result, { workerId: 'w', model: GPT_OSS, backend: { endpoint: 'deepinfra' } })).toEqual({ workerId: 'w', usage: { tokens: { input: 10, output: 2 }, model: GPT_OSS, backend: { endpoint: 'deepinfra' } } });
    expect(usagePostBody(result, { workerId: 'w' })?.usage).not.toHaveProperty('backend');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Daemon integration: the omission route of task 3.7 (Claude haiku/high bound to Qwen3 Coder Next on OpenRouter)

const KEY = 'k'.repeat(24);
const QWEN_ENTRY = {
  runner: 'opencode',
  author: 'qwen',
  servingProvider: 'openrouter',
  endpointPolicy: OR,
  endpointPolicyDigest: OR_DIGEST,
  routeEnforcement: ['model-pin', 'provider-only', 'require-parameters', 'fallback-control'],
  model: QWEN,
  effortControl: { kind: 'unadjustable' },
  adapterDigest: `sha256:${'a'.repeat(64)}`,
};
const OMITTING: Json = { protocol: 1, runner: 'opencode', inventory: [QWEN_ENTRY], features: { effortOmission: true } };
const POLICY: Json = {
  mode: 'pull-equivalent',
  allowedTargets: [
    { runner: 'claude-code', provider: 'anthropic' },
    { runner: 'opencode', provider: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR },
  ],
  endpointPolicies: [OR_POLICY],
  targets: [{ id: 'economical-openrouter', role: 'economical', runner: 'opencode', author: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR, model: QWEN, effortControl: { kind: 'unadjustable' } }],
  rules: [{ id: 'haiku-high-omit-qwen', source: { runner: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, target: { runner: 'opencode', author: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR, model: QWEN, effortAction: 'omit' } }],
  allowLossyEffort: true,
};
const GRAPH = `nodes:
  - { id: O, deps: [], description: d, acceptanceCriteria: [a], runner: claude-code, model: claude-haiku-5-5, effort: high }
  - { id: X, deps: [], description: d, acceptanceCriteria: [a], runner: claude-code, model: claude-opus-5-5, effort: high }
`;

const dirs: string[] = [];
const opened: Store[] = [];
afterEach(async () => {
  for (const s of opened.splice(0)) {
    try {
      s.close();
    } catch {
      /* closed */
    }
  }
  for (const b of backends) await b.release();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
afterAll(async () => {
  for (const b of backends) await b.shutdown();
});

async function started(budgets: { maxRunCostUsd?: number; prices?: Record<string, unknown> } = {}): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-ppe-5-2-'));
  dirs.push(dir);
  const store = await backends[0]!.open(dir);
  opened.push(store);
  const h = makeHarness({
    graph: GRAPH,
    store,
    dir: path.join(dir, 'data'),
    config: {
      leaseTtlMs: 60_000,
      capacity: 2,
      runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never },
      health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 },
      budgets: { maxLaunchMs: 0, maxRunCostUsd: 0, prices: {}, ...budgets } as never,
    },
  });
  await h.orch.tick();
  for (const l of h.store.listLaunches({ status: 'claimable' })) {
    if (!l.worktree) continue;
    const o = path.join(l.worktree, '.orchestrator');
    mkdirSync(o, { recursive: true });
    const { markdown, json } = composeBrief(h.orch.briefInput(l), { fallbackPath: path.join(o, 'report.json') });
    writeFileSync(path.join(o, 'brief.json'), JSON.stringify(json, null, 2));
    writeFileSync(path.join(o, 'brief.md'), markdown);
  }
  return h;
}

const launchOf = (h: Harness, taskId: string): Launch => [...h.store.listLaunches({ taskId })].sort((a, b) => a.launchNo - b.launchNo).at(-1)!;

async function bindQwen(h: Harness): Promise<Launch> {
  const negotiation = { executionProfile: OMITTING, claimKey: KEY };
  expect((await h.orch.claim({ workerId: 'oc-1', taskId: 'O', negotiation })).status).toBe(202);
  await h.orch.tick();
  const ok = await h.orch.claim({ workerId: 'oc-1', taskId: 'O', negotiation });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  const l = launchOf(h, 'O');
  expect(l.model).toBe(QWEN);
  expect(boundAccountingRoute(l)).toMatchObject({ model: QWEN, runner: 'opencode', author: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR, sourceModel: 'claude-haiku-5-5' });
  return l;
}

const post = (h: Harness, l: Launch, usage: Json) => h.orch.recordWorkerUsage(l.launchId, { workerId: 'oc-1', usage: { tokens: TOKENS, ...usage } });

describe('daemon accounting of a bound launch', () => {
  it('prices the gateway API ID at the serving route, not the first-party or source price', async () => {
    const h = await started({ prices: { [QWEN]: PRICE_ROUTE, 'qwen/qwen3-coder-next': PRICE_FIRST_PARTY, 'claude-haiku-5-5': PRICE_FIRST_PARTY } });
    const l = await bindQwen(h);
    expect(post(h, l, { model: 'qwen/qwen3-coder-next', backend: { endpoint: 'together' } })).toMatchObject({ status: 200, body: { recorded: true, costUsd: 0.15 } });
    const row = h.store.getLaunch(l.launchId)!;
    expect(row).toMatchObject({ costUsd: 0.15, costSource: 'priced', usageSource: 'worker', accounting: { model: QWEN, sourceModel: 'claude-haiku-5-5', modelMatch: 'normalized', backendMatch: 'allowed', costBasis: 'route-price' } });
    const ev = h.store.listEvents({ taskId: 'O', kind: 'launch.usage' }).map((e) => e.payload as Json);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ model: 'qwen/qwen3-coder-next', costSource: 'priced', accounting: { costBasis: 'route-price' } });
    expect(h.orch.status().cost).toMatchObject({ runUsd: 0.15, unpricedLaunches: 0 });
    expect(h.orch.status().cost).not.toHaveProperty('usageDiscrepancies');
    // A second post is a no-op: the first accounting stands.
    expect(post(h, l, { model: 'claude-haiku-5-5' })).toMatchObject({ status: 200, body: { recorded: false } });
    expect(h.store.getLaunch(l.launchId)!.accounting).toEqual(row.accounting);
  });

  it('a source-model report is a discrepancy: unknown cost, unpriced, in status and one event', async () => {
    const h = await started({ prices: { 'claude-haiku-5-5': PRICE_FIRST_PARTY } });
    const l = await bindQwen(h);
    expect(post(h, l, { model: 'claude-haiku-5-5', backend: { endpoint: 'fireworks' } })).toMatchObject({ status: 200, body: { recorded: true } });
    const row = h.store.getLaunch(l.launchId)!;
    expect(row.costUsd).toBeUndefined();
    expect(row.costSource).toBeUndefined();
    expect(row.accounting).toMatchObject({ modelMatch: 'conflict', backendMatch: 'outside', costBasis: 'unknown' });
    const cost = h.orch.status().cost;
    expect(cost).toMatchObject({ runUsd: 0, unpricedLaunches: 1 });
    expect(cost.usageDiscrepancies).toEqual([{ taskId: 'O', launchId: l.launchId, model: QWEN, reportedModel: 'claude-haiku-5-5', reportedBackend: { endpoint: 'fireworks' }, discrepancies: row.accounting!.discrepancies }]);
    expect(row.accounting!.discrepancies).toHaveLength(2);
    expect(h.store.listEvents({ taskId: 'O', kind: 'launch.usageDiscrepancy' })).toHaveLength(1);
  });

  it('an actual gateway cost counts toward the run cost budget and pauses admission as before', async () => {
    const h = await started({ maxRunCostUsd: 0.1, prices: { [QWEN]: PRICE_ROUTE } });
    const l = await bindQwen(h);
    post(h, l, { costUsd: 0.25 });
    expect(h.store.getLaunch(l.launchId)).toMatchObject({ costUsd: 0.25, costSource: 'reported', accounting: { costBasis: 'reported', modelMatch: 'unreported' } });
    await h.orch.tick();
    expect(h.orch.status()).toMatchObject({ paused: true, pausedReason: 'costBudget' });
  });

  it('the bound route price crosses the budget too', async () => {
    const h = await started({ maxRunCostUsd: 0.1, prices: { [QWEN]: PRICE_ROUTE } });
    const l = await bindQwen(h);
    post(h, l, { model: QWEN });
    expect(h.store.getLaunch(l.launchId)!.costUsd).toBe(0.15);
    await h.orch.tick();
    expect(h.orch.status()).toMatchObject({ paused: true, pausedReason: 'costBudget' });
  });

  it('a bound launch that ended with no usage is unmetered; a reservation that never bound is not', async () => {
    const h = await started();
    const negotiation = { executionProfile: OMITTING, claimKey: KEY };
    expect((await h.orch.claim({ workerId: 'oc-1', taskId: 'O', negotiation })).status).toBe(202);
    expect(launchOf(h, 'O').worker).toBeUndefined();
    expect(h.orch.status().cost.unmeteredLaunches).toBe(0);
    await h.orch.tick();
    expect((await h.orch.claim({ workerId: 'oc-1', taskId: 'O', negotiation })).status).toBe(200);
    const l = launchOf(h, 'O');
    h.orch.endLaunch(l, 'released');
    expect(h.store.getLaunch(l.launchId)!.status).toBe('ended');
    expect(h.orch.status().cost).toMatchObject({ unmeteredLaunches: 1, unpricedLaunches: 0, runUsd: 0 });
    // The worker's later post takes it out of the count; with no route price its cost stays unknown, not zero.
    expect(post(h, l, { model: QWEN, costUsd: 0 })).toMatchObject({ status: 200, body: { recorded: true } });
    expect(h.store.getLaunch(l.launchId)).toMatchObject({ accounting: { costBasis: 'unknown', zeroCostIgnored: true } });
    expect(h.store.getLaunch(l.launchId)!.costUsd).toBeUndefined();
    expect(h.orch.status().cost).toMatchObject({ unmeteredLaunches: 0, unpricedLaunches: 1, runUsd: 0 });
  });

  it('an exact legacy claim keeps the existing contract: posted model priced, no accounting, unchanged status', async () => {
    const h = await started({ prices: { 'claude-sonnet-5-5': PRICE_ROUTE } });
    const c = await h.orch.claim({ workerId: 'w1', taskId: 'X' });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    const l = h.store.getLaunch(String(c.body['launchId']))!;
    expect(l.binding).toBeUndefined();
    expect(h.orch.recordWorkerUsage(l.launchId, { workerId: 'w1', usage: { tokens: TOKENS, model: 'claude-sonnet-5-5' } })).toMatchObject({ status: 200, body: { recorded: true, costUsd: 0.15 } });
    const row = h.store.getLaunch(l.launchId)!;
    expect(row).toMatchObject({ costSource: 'priced', costUsd: 0.15 });
    expect(row).not.toHaveProperty('accounting');
    expect(Object.keys(h.orch.status().cost).sort()).toEqual(['byTask', 'ceilingUsd', 'overrides', 'runUsd', 'unmeteredLaunches', 'unpricedLaunches']);
    const ev = h.store.listEvents({ taskId: 'X', kind: 'launch.usage' }).map((e) => e.payload as Json);
    expect(ev[0]).not.toHaveProperty('accounting');
  });

  it('refuses a malformed backend before writing anything', async () => {
    const h = await started();
    const l = await bindQwen(h);
    expect(post(h, l, { backend: { endpoint: '' } }).status).toBe(400);
    expect(post(h, l, { backend: { region: 'eu' } }).status).toBe(400);
    expect(h.store.getLaunch(l.launchId)!.tokens).toBeUndefined();
  });
});

/**
 * Budgets: wall time per launch and cost per run. See specs/health-monitoring
 * "Launch time budget", "Usage accounting", and "Run cost budget".
 */
import type { Config, Price } from '../config.js';
import type { Id } from '../graph/model.js';
import type { TokenUsage } from '../runner/runner.js';
import type { Launch, Store } from '../state/store.js';
import type { Orchestrator } from '../loop/orchestrator.js';
import { launchProfileResolution } from '../launch/negotiation.js';
import { type AliasRegistry, buildAliasRegistry, identifySource, openWeightCandidate } from '../runner/coding-v1.js';
import { checkServedBackend, endpointPolicyDigestOf } from '../runner/endpoint-policy.js';
import { type EndpointPolicy, servingProviderOf } from '../runner/equivalence.js';
import type { RunnerKind } from '../runner/selection.js';
import type { AwakeClock } from './gaps.js';

/**
 * Awake time since spawn, excluding time the task spent waiting on questions (`waitedMs`, itself awake time, and the
 * awake time of a wait in progress). Gaps in the daemon's clock are left out. See specs/health-monitoring "Launch time budget".
 */
export function elapsedMs(launch: Launch, now: number, clock: AwakeClock): number {
  const start = launch.spawnedAt ?? launch.claimableAt ?? launch.createdAt;
  const waiting = launch.waitingSince !== undefined ? clock.awakeMs(launch.waitingSince, now) : 0;
  return Math.max(0, clock.awakeMs(start, now) - (launch.waitedMs ?? 0) - waiting);
}

/** Whether a launch at `elapsedMs` is ended under `budgets.maxLaunchMs` = `limit`; 0 disables it. Shared by the check and the configuration guard. */
export function exceedsTimeBudget(elapsedMs: number, limit: number): boolean {
  return limit > 0 && elapsedMs >= limit;
}

/** Returns true when the launch was ended for exceeding `budgets.maxLaunchMs`. */
export async function checkTimeBudget(o: Orchestrator, launch: Launch): Promise<boolean> {
  const max = o.effective().config.budgets.maxLaunchMs;
  if (!max) return false;
  // A sleep during the awaits before this check is a gap, left out of the elapsed time.
  o.noteClock();
  const elapsed = elapsedMs(launch, o.now(), o);
  if (!exceedsTimeBudget(elapsed, max)) return false;
  await o.runner.reap(launch);
  await o.recordUsage(launch);
  o.fail(launch.taskId, { kind: 'timeBudget', message: `launch ran ${Math.round(elapsed / 1000)}s, budget ${Math.round(max / 1000)}s` }, 'orchestrator', 'timeBudget');
  o.endLaunch(launch, 'timeBudget');
  await o.workspace.remove(launch);
  return true;
}

export function runCostUsd(store: Store): number {
  let total = 0;
  for (const l of store.listLaunches()) if (typeof l.costUsd === 'number') total += l.costUsd;
  return round(total);
}

export function costByTask(store: Store): Record<Id, number> {
  const out: Record<Id, number> = {};
  for (const l of store.listLaunches()) if (typeof l.costUsd === 'number') out[l.taskId] = round((out[l.taskId] ?? 0) + l.costUsd);
  return out;
}

/** Launches that recorded tokens but no cost: their price is unknown and they are outside the run cost. */
export function unpricedLaunches(store: Store): number {
  let n = 0;
  for (const l of store.listLaunches()) if (l.tokens && l.costUsd === undefined) n++;
  return n;
}

/**
 * Launches that ended (`ended` or `revoked`), had an agent (a worker claimed them or they were spawned), and hold no
 * usage at all: no cost, turns, duration, or tokens. Their cost is unknown and outside the run cost, and they never
 * overlap `unpricedLaunches`. The count falls when a worker posts usage for an ended launch.
 * See specs/health-monitoring "Usage accounting: unmetered launches".
 */
export function unmeteredLaunches(store: Store): number {
  let n = 0;
  for (const l of store.listLaunches()) {
    if (l.status !== 'ended' && l.status !== 'revoked') continue;
    if (!l.worker && l.spawnedAt === undefined) continue;
    if (l.costUsd !== undefined || l.turns !== undefined || l.durationMs !== undefined || l.tokens !== undefined) continue;
    n++;
  }
  return n;
}

export function tokensOf(store: Store): { run: TokenUsage; byTask: Record<Id, TokenUsage> } {
  const run: TokenUsage = { input: 0, output: 0 };
  const byTask: Record<Id, TokenUsage> = {};
  for (const l of store.listLaunches()) {
    if (!l.tokens) continue;
    addTokens(run, l.tokens);
    addTokens((byTask[l.taskId] ??= { input: 0, output: 0 }), l.tokens);
  }
  return { run, byTask };
}

function addTokens(into: TokenUsage, t: TokenUsage): void {
  into.input += t.input;
  into.output += t.output;
  for (const k of ['cachedInput', 'cacheWriteInput', 'reasoningOutput'] as const) if (t[k] !== undefined) into[k] = (into[k] ?? 0) + t[k];
}

/**
 * The USD cost of a launch's tokens at one model's rates per million tokens:
 *   (input - cachedInput) at inputPerMTok
 *   + cachedInput at cachedInputPerMTok (fallback inputPerMTok)
 *   + cacheWriteInput at cacheWriteInputPerMTok (fallback inputPerMTok)
 *   + output at outputPerMTok
 *   + reasoningOutput at reasoningOutputPerMTok (fallback outputPerMTok)
 * rounded to 1e-6. Assumed, unverified: cachedInput is part of input, and reasoningOutput is not part of output.
 */
export function priceUsage(tokens: TokenUsage, price: Price): number {
  const cached = tokens.cachedInput ?? 0;
  const usd =
    Math.max(0, tokens.input - cached) * price.inputPerMTok +
    cached * (price.cachedInputPerMTok ?? price.inputPerMTok) +
    (tokens.cacheWriteInput ?? 0) * (price.cacheWriteInputPerMTok ?? price.inputPerMTok) +
    tokens.output * price.outputPerMTok +
    (tokens.reasoningOutput ?? 0) * (price.reasoningOutputPerMTok ?? price.outputPerMTok);
  return round(usd / 1_000_000);
}

/** The configured price for a model, own keys only. */
export function priceFor(config: Config, model: string | undefined): Price | undefined {
  const prices = config.budgets.prices;
  return model !== undefined && Object.hasOwn(prices, model) ? prices[model] : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Route accounting for negotiated bindings (provider-profile-equivalence task 5.2)

/** What a usage report says it ran on: the model it names, the backend it reports, and its cost. All optional. */
export interface UsageReport {
  model?: string;
  backend?: { endpoint?: string; baseUrl?: string };
  costUsd?: number;
}

/**
 * How a reported model compares with the bound one. `normalized` only through an explicit identity: the coding-v1
 * catalog's API ID of the bound OpenCode selector, the selector without its recorded serving provider's prefix, or a
 * registered harness ID of the same canonical model on the same runner. Anything else is a `conflict`.
 */
export type ModelMatch = 'unreported' | 'same' | 'normalized' | 'conflict';
export type NormalizedBy = 'catalog-api-id' | 'serving-provider-prefix' | 'harness-id';
/** The reported backend against the bound endpoint policy; `unverified` when the policy in force is not the bound one or has nothing to check against. */
export type BackendMatch = 'unreported' | 'allowed' | 'outside' | 'unverified';
/** `reported`: the runner's or gateway's actual cost; `route-price`: `budgets.prices` for the bound model; `unknown`: neither. */
export type CostBasis = 'reported' | 'route-price' | 'unknown';

/** The accounting of a negotiated launch's usage, stored on its row with the first usage and in `launch.usage`. */
export interface RouteAccounting {
  /** The bound (final) model: the only price key. */
  model: string;
  runner: RunnerKind;
  author: string;
  servingProvider?: string;
  endpointPolicy?: string;
  /** The requested source model, when translated: never priced. */
  sourceModel?: string;
  reportedModel?: string;
  modelMatch: ModelMatch;
  normalizedBy?: NormalizedBy;
  reportedBackend?: { endpoint?: string; baseUrl?: string };
  backendMatch: BackendMatch;
  costBasis: CostBasis;
  /** A reported cost of exactly 0 was set aside: missing pricing is not free service. */
  zeroCostIgnored?: true;
  /** Why the report does not fit the binding: a conflicting model or a backend outside the bound policy. */
  discrepancies?: string[];
}

/** The final model and serving route a bound launch is accounted at; undefined for rows without a final binding (legacy, exact spawn, mixed). */
export function boundAccountingRoute(l: Pick<Launch, 'profileResolution' | 'binding' | 'model'>): Omit<RouteAccounting, 'modelMatch' | 'backendMatch' | 'costBasis'> & { endpointPolicyDigest?: string; effort?: Launch['effort'] | null } | undefined {
  const r = launchProfileResolution(l);
  if (!r || r.stage !== 'final') return undefined;
  const model = r.effective.model ?? l.model;
  if (model === undefined) return undefined;
  const s = r.servingRoute;
  const source = r.source?.model;
  return {
    model,
    runner: s.runner,
    author: s.author,
    ...(r.effective.effort !== undefined ? { effort: r.effective.effort } : {}),
    ...(s.servingProvider !== undefined ? { servingProvider: s.servingProvider } : {}),
    ...(s.endpointPolicy !== undefined ? { endpointPolicy: s.endpointPolicy } : {}),
    ...(s.endpointPolicyDigest !== undefined ? { endpointPolicyDigest: s.endpointPolicyDigest } : {}),
    ...(r.outcome === 'translated' && source !== undefined && source !== model ? { sourceModel: source } : {}),
  };
}

let bundledRegistry: AliasRegistry | undefined;

/**
 * Whether a reported model names the bound one. Exact first; then, for an OpenCode route, the catalog API ID of the
 * bound selector (`openrouter/openai/gpt-oss-120b` → `openai/gpt-oss-120b`) or the selector without the recorded
 * serving provider's prefix; then a registered harness ID of the same canonical model under the same runner. No
 * substring, case folding, suffix (`:free`) or family match: the identity must be explicit.
 */
export function matchReportedModel(bound: { model: string; runner: RunnerKind; servingProvider?: string; effort?: Launch['effort'] | null }, reported: string | undefined, registry?: AliasRegistry): { match: ModelMatch; by?: NormalizedBy } {
  if (reported === undefined) return { match: 'unreported' };
  if (reported === bound.model) return { match: 'same' };
  if (bound.runner === 'agy' && bound.effort && reported === `${bound.model}-${bound.effort}`) {
    return { match: 'normalized', by: 'harness-id' };
  }
  if (bound.runner === 'opencode') {
    if (openWeightCandidate(bound.model)?.apiId === reported) return { match: 'normalized', by: 'catalog-api-id' };
    const provider = bound.servingProvider ?? servingProviderOf(bound.model);
    if (provider && bound.model.startsWith(`${provider}/`) && bound.model.slice(provider.length + 1) === reported) return { match: 'normalized', by: 'serving-provider-prefix' };
  }
  const reg = registry ?? (bundledRegistry ??= (() => {
    const r = buildAliasRegistry();
    if (!r.ok) throw new Error('the bundled alias registry is invalid');
    return r.value;
  })());
  const a = identifySource(reg, bound.model);
  const b = identifySource(reg, reported);
  if (a && b && a.model.canonical === b.model.canonical && a.selectorRunner === bound.runner && b.selectorRunner === bound.runner) return { match: 'normalized', by: 'harness-id' };
  return { match: 'conflict' };
}

/** The reported backend against the bound endpoint policy, judged with `checkServedBackend` only when the policy in force still has the bound digest. */
export function matchReportedBackend(
  bound: { model: string; endpointPolicy?: string; endpointPolicyDigest?: string },
  backend: UsageReport['backend'],
  policies: readonly EndpointPolicy[],
): { match: BackendMatch; detail?: string } {
  if (!backend || (backend.endpoint === undefined && backend.baseUrl === undefined)) return { match: 'unreported' };
  if (bound.endpointPolicy === undefined) return { match: 'unverified', detail: 'the binding has no endpoint policy' };
  const policy = policies.find((p) => p.id === bound.endpointPolicy);
  if (!policy) return { match: 'unverified', detail: `endpoint policy ${bound.endpointPolicy} is no longer configured` };
  if (bound.endpointPolicyDigest === undefined || endpointPolicyDigestOf(policy) !== bound.endpointPolicyDigest) return { match: 'unverified', detail: `endpoint policy ${policy.id} changed after the binding` };
  if (policy.route === 'direct') return { match: 'unverified', detail: `direct policy ${policy.id} names no backend to check` };
  // A report without the field the policy checks cannot show a violation: it is unverified, not outside.
  if (policy.route === 'gateway' && backend.endpoint === undefined) return { match: 'unverified', detail: `gateway policy ${policy.id} checks the endpoint, and none was reported` };
  if (policy.route === 'local' && backend.baseUrl === undefined) return { match: 'unverified', detail: `local policy ${policy.id} checks the base URL, and none was reported` };
  const check = checkServedBackend({ policy, model: bound.model }, { route: policy.route, model: bound.model, ...backend });
  return check.ok ? { match: 'allowed' } : { match: 'outside', detail: check.detail };
}

/**
 * The accounting of a bound launch's usage. Cost precedence: a reported cost above zero (the actual runner/gateway
 * cost), then `budgets.prices` under the bound model's own key, then unknown. The requested source model, the
 * reported model and its normalized API ID are never price keys, so a third-party endpoint is never priced as the
 * first-party service. A reported 0 is not proof of free service: it is set aside. A conflicting model leaves a cost
 * without a reported one unknown, and is recorded as a discrepancy, as is a backend outside the bound policy.
 */
export function accountBoundUsage(
  route: NonNullable<ReturnType<typeof boundAccountingRoute>>,
  tokens: TokenUsage | undefined,
  report: UsageReport,
  o: { config: Config; registry?: AliasRegistry },
): { accounting: RouteAccounting; costUsd?: number } {
  const { endpointPolicyDigest, ...base } = route;
  const reg = o.registry ?? policyRegistry(o.config);
  const m = matchReportedModel(route, report.model, reg);
  const policies = o.config.runner.profileEquivalence?.endpointPolicies ?? [];
  const be = matchReportedBackend({ model: route.model, ...(route.endpointPolicy !== undefined ? { endpointPolicy: route.endpointPolicy } : {}), ...(endpointPolicyDigest !== undefined ? { endpointPolicyDigest } : {}) }, report.backend, policies);
  const discrepancies: string[] = [];
  if (m.match === 'conflict') discrepancies.push(`usage reports model ${report.model}, not the bound ${route.model}${route.sourceModel === report.model ? ' (the requested source model)' : ''}; it is not priced as either`);
  if (be.match === 'outside') discrepancies.push(`backend outside the bound route: ${be.detail}`);
  let costUsd: number | undefined;
  let costBasis: CostBasis = 'unknown';
  const zero = report.costUsd === 0;
  if (report.costUsd !== undefined && report.costUsd > 0) {
    costUsd = report.costUsd;
    costBasis = 'reported';
  } else if (tokens && m.match !== 'conflict') {
    const price = priceFor(o.config, route.model);
    if (price) {
      costUsd = priceUsage(tokens, price);
      costBasis = 'route-price';
    }
  }
  const accounting: RouteAccounting = {
    ...base,
    ...(report.model !== undefined ? { reportedModel: report.model } : {}),
    modelMatch: m.match,
    ...(m.by ? { normalizedBy: m.by } : {}),
    ...(report.backend ? { reportedBackend: report.backend } : {}),
    backendMatch: be.match,
    costBasis,
    ...(zero ? { zeroCostIgnored: true as const } : {}),
    ...(discrepancies.length > 0 ? { discrepancies } : {}),
  };
  return { accounting, ...(costUsd !== undefined ? { costUsd } : {}) };
}

/** The bundled aliases plus the run policy's `aliases`; the bundled registry alone when the policy's do not form one. */
function policyRegistry(config: Config): AliasRegistry | undefined {
  const extra = config.runner.profileEquivalence?.aliases ?? [];
  if (extra.length === 0) return undefined;
  const r = buildAliasRegistry(extra);
  return r.ok ? r.value : undefined;
}

/** One launch whose usage report does not fit its binding, for `status.cost.usageDiscrepancies`. */
export interface UsageDiscrepancy {
  taskId: Id;
  launchId: string;
  model: string;
  reportedModel?: string;
  reportedBackend?: { endpoint?: string; baseUrl?: string };
  discrepancies: string[];
}

export function usageDiscrepancies(store: Store): UsageDiscrepancy[] {
  const out: UsageDiscrepancy[] = [];
  for (const l of store.listLaunches()) {
    const a = l.accounting;
    if (!a?.discrepancies?.length) continue;
    out.push({ taskId: l.taskId, launchId: l.launchId, model: a.model, ...(a.reportedModel !== undefined ? { reportedModel: a.reportedModel } : {}), ...(a.reportedBackend ? { reportedBackend: a.reportedBackend } : {}), discrepancies: a.discrepancies });
  }
  return out;
}

export function budgetOverrides(store: Store): number {
  return Number(store.getKv('budgetOverrides') ?? 0);
}

/** The run cost ceiling: the budget times one plus the overrides, or undefined when unlimited. */
export function ceilingUsd(config: Config, store: Store): number | undefined {
  const budget = config.budgets.maxRunCostUsd;
  if (!budget) return undefined;
  return round(budget * (1 + budgetOverrides(store)));
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

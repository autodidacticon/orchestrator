/**
 * Gateway and self-hosted endpoint policies at resolution and execution time (task 2.5). The policy's shape is
 * validated by `equivalence.ts`; this module decides whether one worker inventory entry can honor a policy, derives
 * the routing directive an adapter must send, and judges fallbacks and served backends against it. See
 * openspec/changes/provider-profile-equivalence design §2 ("self-hosting"), §4 (`endpointPolicies`) and
 * specs/model-selection "Gateway route constraints" and "Self-hosted model identity".
 *
 * Everything here is pure: no network, catalog, clock, or process. Nothing calls a gateway to learn what it supports;
 * the worker declares its adapter's enforcement and the run's policy says what it requires.
 */
import {
  canonicalJson,
  contentDigest,
  endpointPolicySchema,
  isLocalBaseUrl,
  type DeploymentIdentity,
  type EndpointPolicy,
  type InventoryEntry,
  type RouteEnforcement,
} from './equivalence.js';

/** The digest of an endpoint policy: `contentDigest` of the defaults-filled entry. An inventory entry pins it. */
export function endpointPolicyDigestOf(policy: EndpointPolicy): string {
  return contentDigest(endpointPolicySchema.parse(policy));
}

/** What the adapter must enforce for a policy's route kind; every route pins its model. */
export function requiredEnforcement(policy: EndpointPolicy): RouteEnforcement[] {
  if (policy.route === 'gateway') return ['model-pin', 'provider-only', 'require-parameters', 'fallback-control'];
  if (policy.route === 'local') return ['model-pin', 'base-url-pin'];
  return ['model-pin'];
}

export type RouteCheck = { ok: true } | { ok: false; detail: string };

const sameDeployment = (a: DeploymentIdentity, b: DeploymentIdentity): boolean => canonicalJson(a) === canonicalJson(b);
const deploymentText = (d: DeploymentIdentity): string => `${d.checkpointRevision}${d.quantization ? `/${d.quantization}` : ''} on ${d.runtime}`;

/**
 * Whether one OpenCode inventory entry can execute on its endpoint policy:
 * - the policy exists and serves the entry's serving provider;
 * - the entry pins this policy's digest (a stale or foreign policy is not this route);
 * - the adapter declares every enforcement the route kind needs (absent declarations prove nothing);
 * - required controls hold: `tools` needs tool support, `reasoning` needs an adjustable control and no omission;
 * - a local route names a deployment identity, and it equals the reviewed cell's when the cell names one
 *   (a changed checkpoint, quantization or runtime is a different target).
 * Claude Code and Codex entries have no serving route and always pass.
 */
export function checkRouteEligibility(
  entry: InventoryEntry,
  policies: readonly EndpointPolicy[],
  opts: { deployment?: DeploymentIdentity; effortOmitted?: boolean } = {},
): RouteCheck {
  if (entry.runner !== 'opencode') return { ok: true };
  const id = entry.endpointPolicy;
  if (id === undefined) return { ok: false, detail: `${entry.model} names no endpoint policy` };
  const policy = policies.find((p) => p.id === id);
  if (!policy) return { ok: false, detail: `endpoint policy ${id} is not authorized by this run` };
  if (entry.servingProvider !== policy.servingProvider) return { ok: false, detail: `endpoint policy ${id} serves ${policy.servingProvider}, not ${entry.servingProvider ?? 'nothing'}` };
  const digest = endpointPolicyDigestOf(policy);
  if (entry.endpointPolicyDigest !== digest)
    return { ok: false, detail: `the worker pins endpoint policy ${id} at ${entry.endpointPolicyDigest ?? 'no digest'}, but the run's is ${digest}` };
  const declared = new Set(entry.routeEnforcement ?? []);
  const missing = requiredEnforcement(policy).filter((c) => !declared.has(c));
  if (missing.length > 0) return { ok: false, detail: `the adapter for ${entry.model} cannot enforce ${missing.join(', ')} required by ${policy.route} policy ${id}` };
  if (policy.requiredControls.includes('tools') && !entry.tools) return { ok: false, detail: `${entry.model} lacks tool support, which policy ${id} requires` };
  if (policy.requiredControls.includes('reasoning')) {
    if (entry.effortControl.kind === 'unadjustable') return { ok: false, detail: `${entry.model} has no reasoning control, which policy ${id} requires` };
    if (opts.effortOmitted) return { ok: false, detail: `policy ${id} requires reasoning, so the binding cannot omit effort` };
  }
  if (policy.route === 'local') {
    if (!entry.deployment) return { ok: false, detail: `${entry.model} on local policy ${id} names no deployment identity` };
    if (opts.deployment && !sameDeployment(opts.deployment, entry.deployment))
      return { ok: false, detail: `${entry.model} is deployed as ${deploymentText(entry.deployment)}, not the reviewed ${deploymentText(opts.deployment)}` };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------
// The routing directive an adapter carries (task 4.4 consumes it)

/** OpenRouter's provider-routing object, as the adapter must send it with the bound model. */
export interface OpenRouterProviderRouting {
  only: string[];
  allow_fallbacks: boolean;
  require_parameters: true;
}

/**
 * The routing directive of a bound route. It names exactly one model and never a model-fallback list or auto-router;
 * `constraints` carries the policy's existing access, region, or data-handling constraints through unweakened.
 */
export type RouteDirective =
  | { route: 'gateway'; servingProvider: string; model: string; provider: OpenRouterProviderRouting; constraints: string[]; policyDigest: string }
  | { route: 'local'; servingProvider: string; model: string; baseUrl: string; localOnly: boolean; deployment: DeploymentIdentity; allowFallbacks: false; constraints: string[]; policyDigest: string }
  | { route: 'direct'; servingProvider: string; model: string; allowFallbacks: false; constraints: string[]; policyDigest: string };

/** The directive for a bound model on its policy. A local route needs its deployment identity. */
export function routeDirective(policy: EndpointPolicy, model: string, deployment?: DeploymentIdentity): RouteDirective {
  const base = { servingProvider: policy.servingProvider, model, constraints: [...policy.constraints], policyDigest: endpointPolicyDigestOf(policy) };
  if (policy.route === 'gateway') {
    return { route: 'gateway', ...base, provider: { only: [...policy.endpoints], allow_fallbacks: policy.fallback === 'within-allowlist', require_parameters: true } };
  }
  if (policy.route === 'local') {
    if (!deployment) throw new Error(`local policy ${policy.id} binds a deployment identity`);
    return { route: 'local', ...base, baseUrl: policy.baseUrl as string, localOnly: policy.localOnly, deployment, allowFallbacks: false };
  }
  return { route: 'direct', ...base, allowFallbacks: false };
}

// ---------------------------------------------------------------------------------------------------------------
// Fallback and served-backend judgments at execution time

/** Where a request went, or would go next: the route kind, the model, and the gateway endpoint or base URL. */
export interface ServedBackend {
  route: 'gateway' | 'local' | 'direct';
  model: string;
  /** The gateway's endpoint/provider that served it (OpenRouter's reported provider). */
  endpoint?: string;
  /** The self-hosted server's base URL. */
  baseUrl?: string;
}

/** The bound side of a judgment: the policy and the bound model. */
export interface BoundRoute {
  policy: EndpointPolicy;
  model: string;
}

const sameOrigin = (a: string, b: string): boolean => {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.protocol === y.protocol && x.host === y.host && x.pathname.replace(/\/+$/, '') === y.pathname.replace(/\/+$/, '');
  } catch {
    return false;
  }
};

/**
 * Whether a backend is within the bound route: the same route kind and model, a gateway endpoint from the allowlist,
 * or the pinned base URL. Anything else is a constraint violation even when it serves the right author/model, and a
 * cloud backend is never within a local or local-only route.
 */
export function checkServedBackend(bound: BoundRoute, served: ServedBackend): RouteCheck {
  const { policy, model } = bound;
  if (served.model !== model) return { ok: false, detail: `the backend served ${served.model}, not the bound ${model}; cross-model fallback is not permitted` };
  if (served.route !== policy.route) {
    const cloud = policy.route === 'local' ? `; ${policy.localOnly ? 'local-only' : 'local'} policy ${policy.id} never substitutes a cloud endpoint` : '';
    return { ok: false, detail: `the request went to a ${served.route} route, not ${policy.route} policy ${policy.id}${cloud}` };
  }
  if (policy.route === 'gateway') {
    if (served.endpoint === undefined) return { ok: false, detail: `the gateway reported no serving endpoint to check against policy ${policy.id}` };
    if (!policy.endpoints.includes(served.endpoint)) return { ok: false, detail: `endpoint ${served.endpoint} is outside policy ${policy.id}'s allowlist (${policy.endpoints.join(', ')})` };
  }
  if (policy.route === 'local') {
    if (served.baseUrl === undefined || !sameOrigin(served.baseUrl, policy.baseUrl as string))
      return { ok: false, detail: `the request went to ${served.baseUrl ?? 'an unknown server'}, not policy ${policy.id}'s pinned ${policy.baseUrl}` };
    if (policy.localOnly && !isLocalBaseUrl(served.baseUrl)) return { ok: false, detail: `local-only policy ${policy.id} cannot serve from ${served.baseUrl}` };
  }
  return { ok: true };
}

/**
 * Whether a fallback from a failed backend to another is permitted: only on a gateway policy with
 * `fallback: within-allowlist`, only for the same bound model, and only to another allowlisted endpoint. A local,
 * local-only, or direct route never falls back, and nothing widens the endpoint set or changes the model.
 */
export function permitsFallback(bound: BoundRoute, from: ServedBackend, to: ServedBackend): RouteCheck {
  const { policy } = bound;
  if (policy.route !== 'gateway') return { ok: false, detail: `${policy.localOnly ? 'local-only ' : ''}${policy.route} policy ${policy.id} has no fallback; the failure is handled as a normal runtime failure` };
  if (policy.fallback !== 'within-allowlist') return { ok: false, detail: `policy ${policy.id} has provider fallback off` };
  const target = checkServedBackend(bound, to);
  if (!target.ok) return target;
  if (to.endpoint === from.endpoint) return { ok: false, detail: `endpoint ${to.endpoint ?? '?'} is the one that failed` };
  return { ok: true };
}

/**
 * The allowlisted gateway endpoints still open for the next attempt: the whole allowlist before any attempt, then the
 * untried remainder only when fallback is permitted. An empty result is route exhaustion, a normal runtime failure,
 * never a reason to widen the set. Local and direct routes have no gateway endpoints.
 */
export function remainingEndpoints(policy: EndpointPolicy, tried: readonly string[]): string[] {
  if (policy.route !== 'gateway') return [];
  if (tried.length === 0) return [...policy.endpoints];
  if (policy.fallback !== 'within-allowlist') return [];
  return policy.endpoints.filter((e) => !tried.includes(e));
}

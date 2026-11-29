/**
 * Provider profile equivalence: the versioned policy, source identity, worker target inventory, rule, warning and
 * resolution-result types, and their pure all-or-nothing validators. Nothing here resolves a launch or reads run
 * state; the coding-v1 data (task 1.2), the resolver (1.3) and the configuration wiring (2.1) build on these types.
 * See openspec/changes/provider-profile-equivalence (design §2–§5, §8) and specs/model-selection "Profile equivalence policy".
 *
 * Four identities are kept apart on purpose:
 * - model author: who made the model (`anthropic`, `openai`, `deepseek`, ...); a gateway is never an author;
 * - serving provider: the OpenCode provider/configuration key that serves it (`openrouter`, `ollama`, `anthropic`);
 * - endpoint policy: the named, authorized routing constraints for that serving provider;
 * - deployment identity: checkpoint revision, quantization, and runtime of a self-hosted serving.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { EFFORT_LEVELS_BY_KIND, MODEL_PATTERN, OPENCODE_MODEL_PATTERN, RUNNER_KINDS, effortSchema, type Effort, type RunnerKind, type Selection } from './selection.js';

/** The policy schema version this daemon reads. */
export const PROFILE_EQUIVALENCE_VERSION = 1 as const;
/** The execution-profile protocol version a negotiating worker sends. */
export const EXECUTION_PROFILE_PROTOCOL = 1 as const;

/** `off` keeps every existing selection path; `pull-equivalent` enables negotiated pull translation only. */
export const PROFILE_EQUIVALENCE_MODES = ['off', 'pull-equivalent'] as const;
export type ProfileEquivalenceMode = (typeof PROFILE_EQUIVALENCE_MODES)[number];

/** The workload roles of the coding matrices (design §2). */
export const WORKLOAD_ROLES = ['complex', 'general', 'economical'] as const;
export type WorkloadRole = (typeof WORKLOAD_ROLES)[number];

/** The author each non-OpenCode runner executes; OpenCode's author is per inventory entry. */
export const RUNNER_AUTHOR: Readonly<Record<Exclude<RunnerKind, 'opencode'>, string>> = { 'claude-code': 'anthropic', codex: 'openai' };

/** Serving providers that are routing gateways and never a model's author (design §2 "the gateway `openrouter` is never the model author"). */
export const GATEWAY_PROVIDERS = ['openrouter'] as const;

/** Route kinds of an endpoint policy: a hosted gateway, the author's own API, or a pinned self-hosted server. */
export const ENDPOINT_ROUTES = ['gateway', 'direct', 'local'] as const;
export type EndpointRoute = (typeof ENDPOINT_ROUTES)[number];

/** Controls an endpoint policy can require of every backend it routes to. */
export const REQUIRED_CONTROLS = ['tools', 'reasoning'] as const;
export type RequiredControl = (typeof REQUIRED_CONTROLS)[number];

/** Fallback within an endpoint policy: none, or only among its allowed endpoints for the same bound model and controls. */
export const ENDPOINT_FALLBACKS = ['none', 'within-allowlist'] as const;

/**
 * What an installed OpenCode adapter can enforce on the outgoing request (design §4 `endpointPolicies`, task 2.5):
 * - `model-pin`: it sends exactly the bound model, with no model-fallback list or auto-routing;
 * - `provider-only`: it sends the policy's endpoint allowlist (OpenRouter `provider.only`);
 * - `require-parameters`: it sends OpenRouter `provider.require_parameters: true`;
 * - `fallback-control`: it sends OpenRouter `provider.allow_fallbacks` as the policy says (the gateway's default is on);
 * - `base-url-pin`: it sends a self-hosted request only to the policy's pinned base URL.
 * A route whose policy needs a capability the entry does not declare is ineligible.
 */
export const ROUTE_ENFORCEMENTS = ['model-pin', 'provider-only', 'require-parameters', 'fallback-control', 'base-url-pin'] as const;
export type RouteEnforcement = (typeof ROUTE_ENFORCEMENTS)[number];

/** Reasons a worker cannot take a task; named in preview and status (design §5, §7). */
export const UNAVAILABLE_REASONS = [
  'mode-not-pull',
  'exact-policy',
  'unknown-source',
  'contradictory-source',
  'missing-source-default',
  'ambiguous-cell',
  'missing-cell',
  'missing-target-metadata',
  'disallowed-target',
  'unsupported-effort',
  'lossy-effort-disallowed',
  'omission-unsupported',
  'route-policy',
  'incompatible-execution',
] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

// ---------------------------------------------------------------------------------------------------------------
// Identifier shapes

/** A lowercase-or-mixed safe name: an author, serving provider, policy, cell, rule, or alias identifier. */
export const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const safeId = z.string().regex(SAFE_ID_PATTERN, { message: 'letters, digits, dots, colons, underscores, and hyphens, starting with a letter or digit' });

/**
 * An OpenCode selector with a serving provider and one or more model segments, each of MODEL_PATTERN's shape, so
 * `openrouter/deepseek/deepseek-v4.1-flash-1017` is accepted while empty or traversal segments, whitespace, shell
 * syntax and inline `#variant` are not. This is selection.ts's OPENCODE_MODEL_PATTERN, so policy and inventory data
 * take exactly the shape graph, import, configuration and price keys take.
 */
export function isRouteModelId(s: unknown): s is string {
  return typeof s === 'string' && OPENCODE_MODEL_PATTERN.test(s);
}

/** The serving provider of an OpenCode selector: its first segment. */
export function servingProviderOf(model: string): string {
  return model.slice(0, model.indexOf('/'));
}

/**
 * The catalog author segment of an OpenRouter selector (`openrouter/<author>/<model>`), or undefined for another
 * serving provider. A gateway route serves many authors; the selector, not the gateway credential, names whose model it is.
 */
export function gatewayAuthorOf(model: string): string | undefined {
  const parts = model.split('/');
  return parts[0] === 'openrouter' && parts.length >= 3 ? parts[1] : undefined;
}

/**
 * A base URL that stays on this machine or a private network: loopback, `localhost`, `.local`, RFC 1918, link-local, or
 * IPv6 unique-local/link-local. A local-only policy pins one of these; a public host is a cloud endpoint whatever it serves.
 */
export function isLocalBaseUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
}

/** Mutable routing aliases that are never target identities (design §2: `latest`, `openrouter/auto`). */
export function isMutableModelId(model: string): boolean {
  const parts = model.split('/');
  const last = parts[parts.length - 1] ?? '';
  return parts.some((p) => p === 'latest' || p.endsWith(':latest')) || last === 'auto' || last.startsWith('auto:');
}

/** The model shape a runner executes: a flat name for Claude Code and Codex, a nested route selector for OpenCode. */
export function isTargetModelFor(runner: RunnerKind, model: string): boolean {
  return runner === 'opencode' ? isRouteModelId(model) : MODEL_PATTERN.test(model);
}

const runnerSchema = z.enum(RUNNER_KINDS);
const roleSchema = z.enum(WORKLOAD_ROLES);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'a date as YYYY-MM-DD' });
const digestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/, { message: 'a digest as sha256:<64 hex>' });

// ---------------------------------------------------------------------------------------------------------------
// Effort control metadata

/**
 * What adjustable effort a target exposes (design §3). `levels` lists the named levels a target honors; `toggle` (a
 * reasoning on/off switch) and `budget` (token budgets) are not levels and need an explicit adapter mapping before
 * any level can bind; `unadjustable` has no effort control and binds only through an exact omission rule.
 */
export const effortControlSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('levels'), levels: z.array(effortSchema).min(1) }).strict(),
  z.object({ kind: z.literal('toggle') }).strict(),
  z.object({ kind: z.literal('budget') }).strict(),
  z.object({ kind: z.literal('unadjustable') }).strict(),
]);
export type EffortControl = z.infer<typeof effortControlSchema>;

/** Self-hosted deployment identity; a changed checkpoint or quantization is a different target (design §2). */
export const deploymentSchema = z
  .object({
    checkpointRevision: z.string().min(1),
    quantization: z.string().min(1).optional(),
    runtime: z.string().min(1),
  })
  .strict();
export type DeploymentIdentity = z.infer<typeof deploymentSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Policy parts

/** An authorized destination route (design §4 `endpointPolicies`). */
export const endpointPolicySchema = z
  .object({
    id: safeId,
    route: z.enum(ENDPOINT_ROUTES),
    servingProvider: safeId,
    /** Allowed gateway endpoints/providers (OpenRouter `provider.only`); empty for local and direct routes. */
    endpoints: z.array(safeId).default([]),
    /** The pinned base URL of a local server. */
    baseUrl: z.string().url().optional(),
    fallback: z.enum(ENDPOINT_FALLBACKS).default('none'),
    /** OpenRouter `require_parameters`; gateways must enforce it. */
    requireParameters: z.boolean().default(true),
    requiredControls: z.array(z.enum(REQUIRED_CONTROLS)).default([]),
    /** Never route to a cloud endpoint, even for the same weights. */
    localOnly: z.boolean().default(false),
    /** Existing access, region, or data-handling constraints carried through unweakened. */
    constraints: z.array(z.string().min(1)).default([]),
  })
  .strict();
export type EndpointPolicy = z.infer<typeof endpointPolicySchema>;

/** One target the run authorizes; OpenCode targets also name a serving provider and endpoint policy. */
export const allowedTargetSchema = z
  .object({ runner: runnerSchema, provider: safeId, servingProvider: safeId.optional(), endpointPolicy: safeId.optional() })
  .strict();
export type AllowedTarget = z.infer<typeof allowedTargetSchema>;

/**
 * An explicit source identity: a selector the registry recognizes, its canonical author and model, its role, the
 * runner that executes it when a task names no runner, and its registered IDs under other harnesses of the same
 * author (same-author version preservation, design §5 step 4). Substring or prefix matching never adds one.
 */
export const sourceIdentitySchema = z
  .object({
    alias: z.string().min(1),
    author: safeId,
    model: safeId,
    runner: runnerSchema,
    role: roleSchema.optional(),
    harnessIds: z.object({ 'claude-code': z.string(), codex: z.string(), opencode: z.array(z.string()) }).partial().strict().default({}),
  })
  .strict();
export type SourceIdentity = z.infer<typeof sourceIdentitySchema>;

/** The target fields shared by selected cells, rules, and inventory: runner, author, route, and exact model ID. */
const targetIdentityShape = {
  runner: runnerSchema,
  author: safeId,
  servingProvider: safeId.optional(),
  endpointPolicy: safeId.optional(),
  model: z.string().min(1),
  deployment: deploymentSchema.optional(),
};

/** A selected role cell for one execution route: exactly one per role, runner, serving provider, and endpoint policy. */
export const targetCellSchema = z
  .object({ id: safeId, role: roleSchema, ...targetIdentityShape, effortControl: effortControlSchema.optional(), evidenceDate: isoDate.optional() })
  .strict();
export type TargetCell = z.infer<typeof targetCellSchema>;

/** `set` binds a named level; `omit` (OpenCode, unadjustable targets only) binds no effort at all. */
export const EFFORT_ACTIONS = ['set', 'omit'] as const;
export type EffortAction = (typeof EFFORT_ACTIONS)[number];

/**
 * An exact source-profile → target-profile rule. An absent source runner or effort matches any; a target effort
 * absent with action `set` preserves the requested level. Remaps and omission still need `allowLossyEffort` at
 * resolution; the flag permits a named rule and never invents one.
 *
 * Duplicates are judged on the canonical source (an alias and its canonical selector are the same source) and the
 * target route. Rules that differ only in specificity may coexist; the resolver prefers the most specific match (runner
 * and effort both set, then effort, then runner, then model only).
 */
export const equivalenceRuleSchema = z
  .object({
    id: safeId,
    source: z.object({ runner: runnerSchema.optional(), model: z.string().min(1), effort: effortSchema.optional() }).strict(),
    target: z.object({ ...targetIdentityShape, effort: effortSchema.optional(), effortAction: z.enum(EFFORT_ACTIONS).default('set') }).strict(),
  })
  .strict();
export type EquivalenceRule = z.infer<typeof equivalenceRuleSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Validation helpers

interface Issue {
  path: (string | number)[];
  message: string;
}

/** A runner/route pair: the non-OpenCode runners name their fixed author and no route; OpenCode names both. */
function routeIssues(
  t: { runner: RunnerKind; author: string; servingProvider?: string; endpointPolicy?: string; model?: string },
  path: (string | number)[],
  authorKey: string,
  policies: Map<string, EndpointPolicy> | null,
): Issue[] {
  const out: Issue[] = [];
  const policy = t.endpointPolicy === undefined ? undefined : policies?.get(t.endpointPolicy);
  const gatewayAuthor = (GATEWAY_PROVIDERS as readonly string[]).includes(t.author) || (policy?.route === 'gateway' && policy.servingProvider === t.author);
  if (gatewayAuthor) out.push({ path: [...path, authorKey], message: `${t.author} is a serving gateway, never a model author` });
  if (t.runner !== 'opencode') {
    const expected = RUNNER_AUTHOR[t.runner];
    if (t.author !== expected) out.push({ path: [...path, authorKey], message: `${t.runner} executes ${expected} models, not ${t.author}` });
    if (t.servingProvider !== undefined) out.push({ path: [...path, 'servingProvider'], message: `${t.runner} has no serving route; servingProvider is for opencode` });
    if (t.endpointPolicy !== undefined) out.push({ path: [...path, 'endpointPolicy'], message: `${t.runner} has no serving route; endpointPolicy is for opencode` });
    if (t.model !== undefined && !MODEL_PATTERN.test(t.model)) out.push({ path: [...path, 'model'], message: `${JSON.stringify(t.model)} is not a ${t.runner} model` });
  } else {
    if (t.servingProvider === undefined) out.push({ path: [...path, 'servingProvider'], message: 'an opencode target names its servingProvider' });
    if (t.endpointPolicy === undefined) out.push({ path: [...path, 'endpointPolicy'], message: 'an opencode target names its endpointPolicy' });
    if (t.model !== undefined) {
      if (!isRouteModelId(t.model)) out.push({ path: [...path, 'model'], message: `${JSON.stringify(t.model)} is not an opencode provider/model selector of safe segments` });
      else if (t.servingProvider !== undefined && servingProviderOf(t.model) !== t.servingProvider)
        out.push({ path: [...path, 'model'], message: `${t.model} is not served by ${t.servingProvider}` });
      else {
        // An author authorizes its own models behind a gateway, never the gateway's other authors (design §2).
        const named = gatewayAuthorOf(t.model);
        if (named !== undefined && named !== t.author) out.push({ path: [...path, authorKey], message: `${t.model} is ${named}'s model, not ${t.author}'s` });
      }
    }
    if (policies && t.endpointPolicy !== undefined) {
      const p = policies.get(t.endpointPolicy);
      if (!p) out.push({ path: [...path, 'endpointPolicy'], message: `unknown endpoint policy ${t.endpointPolicy}` });
      else if (t.servingProvider !== undefined && p.servingProvider !== t.servingProvider)
        out.push({ path: [...path, 'endpointPolicy'], message: `endpoint policy ${p.id} serves ${p.servingProvider}, not ${t.servingProvider}` });
    }
  }
  if (t.model !== undefined && isMutableModelId(t.model)) out.push({ path: [...path, 'model'], message: `${t.model} is a mutable routing alias, not a target identity` });
  return out;
}

/** Levels a control declares that its runner does not accept, and repeated levels. */
function controlIssues(runner: RunnerKind, control: EffortControl | undefined, path: (string | number)[]): Issue[] {
  if (control?.kind !== 'levels') return [];
  const out: Issue[] = [];
  const accepted = EFFORT_LEVELS_BY_KIND[runner] as readonly string[];
  control.levels.forEach((l, i) => {
    if (!accepted.includes(l)) out.push({ path: [...path, 'levels', i], message: `${runner} does not accept effort ${l}` });
    if (control.levels.indexOf(l) !== i) out.push({ path: [...path, 'levels', i], message: `effort ${l} is listed twice` });
  });
  return out;
}

const routeKey = (t: { runner: string; servingProvider?: string; endpointPolicy?: string }): string => `${t.runner}|${t.servingProvider ?? ''}|${t.endpointPolicy ?? ''}`;
const targetKey = (t: { runner: string; author: string; servingProvider?: string; endpointPolicy?: string }): string => `${routeKey(t)}|${t.author}`;
const allowedKey = (t: AllowedTarget): string => `${routeKey(t)}|${t.provider}`;

function sourceModelOk(runner: RunnerKind | undefined, model: string): boolean {
  return runner ? isTargetModelFor(runner, model) : MODEL_PATTERN.test(model) || isRouteModelId(model);
}

// ---------------------------------------------------------------------------------------------------------------
// The policy

const policyObject = z
  .object({
    version: z.literal(PROFILE_EQUIVALENCE_VERSION).default(PROFILE_EQUIVALENCE_VERSION),
    mode: z.enum(PROFILE_EQUIVALENCE_MODES).default('off'),
    /** The named matrix revision; its content is resolved and digested, never a mutable path. */
    matrix: safeId.default('coding-v1'),
    allowLossyEffort: z.boolean().default(false),
    allowedTargets: z.array(allowedTargetSchema).default([]),
    endpointPolicies: z.array(endpointPolicySchema).default([]),
    aliases: z.array(sourceIdentitySchema).default([]),
    targets: z.array(targetCellSchema).default([]),
    rules: z.array(equivalenceRuleSchema).default([]),
  })
  .strict();

/** Cross-field checks: references, duplicates, ambiguity, runner/route pairs, and controls. */
function policyIssues(p: z.infer<typeof policyObject>): Issue[] {
  const out: Issue[] = [];
  const policies = new Map<string, EndpointPolicy>();
  p.endpointPolicies.forEach((e, i) => {
    const path = ['endpointPolicies', i];
    if (policies.has(e.id)) out.push({ path: [...path, 'id'], message: `duplicate endpoint policy ${e.id}` });
    else policies.set(e.id, e);
    if ((GATEWAY_PROVIDERS as readonly string[]).includes(e.servingProvider) && e.route !== 'gateway')
      out.push({ path: [...path, 'route'], message: `${e.servingProvider} is a gateway route` });
    if (e.route === 'gateway') {
      if (e.endpoints.length === 0) out.push({ path: [...path, 'endpoints'], message: `gateway policy ${e.id} needs a nonempty endpoint allowlist` });
      if (!e.requireParameters) out.push({ path: [...path, 'requireParameters'], message: `gateway policy ${e.id} must require parameter support` });
      if (e.localOnly) out.push({ path: [...path, 'localOnly'], message: `gateway policy ${e.id} cannot be local-only` });
      if (e.baseUrl !== undefined) out.push({ path: [...path, 'baseUrl'], message: `gateway policy ${e.id} is routed by its endpoint allowlist, not a base URL` });
    } else {
      if (e.endpoints.length > 0) out.push({ path: [...path, 'endpoints'], message: `${e.route} policy ${e.id} has no gateway endpoints` });
      if (e.fallback !== 'none') out.push({ path: [...path, 'fallback'], message: `${e.route} policy ${e.id} cannot fall back` });
      if (e.route === 'local' && e.baseUrl === undefined) out.push({ path: [...path, 'baseUrl'], message: `local policy ${e.id} pins its base URL` });
      if (e.route === 'local' && e.baseUrl !== undefined && !/^https?:\/\//i.test(e.baseUrl)) out.push({ path: [...path, 'baseUrl'], message: `local policy ${e.id} pins an http(s) base URL` });
      if (e.localOnly && e.baseUrl !== undefined && !isLocalBaseUrl(e.baseUrl))
        out.push({ path: [...path, 'baseUrl'], message: `local-only policy ${e.id} pins ${e.baseUrl}, which is not a loopback or private address` });
      if (e.route === 'direct' && e.localOnly) out.push({ path: [...path, 'localOnly'], message: `direct policy ${e.id} is not local` });
    }
  });

  const allowed = new Set<string>();
  p.allowedTargets.forEach((t, i) => {
    const key = allowedKey(t);
    if (allowed.has(key)) out.push({ path: ['allowedTargets', i], message: `duplicate allowed target ${key}` });
    allowed.add(key);
    out.push(...routeIssues({ ...t, author: t.provider }, ['allowedTargets', i], 'provider', policies));
  });

  // Every recognized selector names one canonical model; a second meaning is ambiguous.
  const seen = new Map<string, string>();
  const aliasIds = new Set<string>();
  const metaByCanonical = new Map<string, { runner: RunnerKind; role?: WorkloadRole; alias: string }>();
  p.aliases.forEach((a, i) => {
    const path = ['aliases', i];
    const canonical = `${a.author}/${a.model}`;
    if (aliasIds.has(a.alias)) out.push({ path: [...path, 'alias'], message: `duplicate alias ${a.alias}` });
    aliasIds.add(a.alias);
    const meta = metaByCanonical.get(canonical);
    if (!meta) metaByCanonical.set(canonical, { runner: a.runner, role: a.role, alias: a.alias });
    else {
      if (meta.runner !== a.runner) out.push({ path: [...path, 'runner'], message: `${canonical} is ambiguous: alias ${meta.alias} names source runner ${meta.runner}, alias ${a.alias} names ${a.runner}` });
      if (meta.role !== a.role) out.push({ path: [...path, 'role'], message: `${canonical} is ambiguous: alias ${meta.alias} names role ${meta.role ?? 'none'}, alias ${a.alias} names ${a.role ?? 'none'}` });
    }
    if (!sourceModelOk(a.runner, a.alias)) out.push({ path: [...path, 'alias'], message: `${JSON.stringify(a.alias)} is not a ${a.runner} model` });
    if ((GATEWAY_PROVIDERS as readonly string[]).includes(a.author)) out.push({ path: [...path, 'author'], message: `${a.author} is a serving gateway, never a model author` });
    if (a.runner !== 'opencode' && RUNNER_AUTHOR[a.runner] !== a.author) out.push({ path: [...path, 'runner'], message: `${a.runner} executes ${RUNNER_AUTHOR[a.runner]} models, not ${a.author}` });
    const names: [string, (string | number)[]][] = [[a.alias, [...path, 'alias']]];
    for (const [k, v] of Object.entries(a.harnessIds) as [RunnerKind, string | string[]][]) {
      const ids = Array.isArray(v) ? v : [v];
      ids.forEach((id, j) => {
        const hp = Array.isArray(v) ? [...path, 'harnessIds', k, j] : [...path, 'harnessIds', k];
        if (k !== 'opencode' && RUNNER_AUTHOR[k] !== a.author) out.push({ path: hp, message: `${k} cannot run ${a.author}'s ${a.model}` });
        if (!isTargetModelFor(k, id)) out.push({ path: hp, message: `${JSON.stringify(id)} is not a ${k} model` });
        else if (isMutableModelId(id)) out.push({ path: hp, message: `${id} is a mutable routing alias, not a target identity` });
        names.push([id, hp]);
      });
    }
    for (const [name, np] of names) {
      const named = gatewayAuthorOf(name);
      if (named !== undefined && named !== a.author) out.push({ path: np, message: `${name} is ${named}'s model, not ${a.author}'s` });
      const prior = seen.get(name);
      if (prior !== undefined && prior !== canonical) out.push({ path: np, message: `alias ${name} is ambiguous: ${prior} and ${canonical}` });
      else seen.set(name, canonical);
    }
  });

  const cellIds = new Set<string>();
  const cellByRole = new Map<string, string>();
  const controlByTarget = new Map<string, EffortControl>();
  p.targets.forEach((c, i) => {
    const path = ['targets', i];
    if (cellIds.has(c.id)) out.push({ path: [...path, 'id'], message: `duplicate target cell ${c.id}` });
    cellIds.add(c.id);
    const roleKey = `${c.role}|${routeKey(c)}`;
    const prior = cellByRole.get(roleKey);
    if (prior !== undefined) out.push({ path, message: `ambiguous cell: ${prior} and ${c.id} both select ${c.role} for ${routeKey(c)}` });
    else cellByRole.set(roleKey, c.id);
    out.push(...routeIssues(c, path, 'author', policies), ...targetLocalIssues(c, path, policies));
    if (!allowed.has(targetKey(c))) out.push({ path, message: `target cell ${c.id} (${targetKey(c)}) is not an allowed target` });
    out.push(...controlIssues(c.runner, c.effortControl, [...path, 'effortControl']));
    if (c.effortControl) controlByTarget.set(`${targetKey(c)}|${c.model}`, c.effortControl);
  });

  const ruleIds = new Set<string>();
  const ruleKeys = new Map<string, string>();
  p.rules.forEach((r, i) => {
    const path = ['rules', i];
    if (ruleIds.has(r.id)) out.push({ path: [...path, 'id'], message: `duplicate rule ${r.id}` });
    ruleIds.add(r.id);
    const key = `${r.source.runner ?? '*'}|${seen.get(r.source.model) ?? r.source.model}|${r.source.effort ?? '*'}->${routeKey(r.target)}`;
    const prior = ruleKeys.get(key);
    if (prior !== undefined) out.push({ path, message: `duplicate rule: ${prior} and ${r.id} both map ${key}` });
    else ruleKeys.set(key, r.id);
    if (!sourceModelOk(r.source.runner, r.source.model)) out.push({ path: [...path, 'source', 'model'], message: `${JSON.stringify(r.source.model)} is not a source model selector` });
    const t = r.target;
    const tp = [...path, 'target'];
    out.push(...routeIssues(t, tp, 'author', policies), ...targetLocalIssues(t, tp, policies));
    if (!allowed.has(targetKey(t))) out.push({ path: tp, message: `rule ${r.id} targets ${targetKey(t)}, which is not an allowed target` });
    const control = controlByTarget.get(`${targetKey(t)}|${t.model}`);
    if (t.effortAction === 'omit') {
      if (t.runner !== 'opencode') out.push({ path: [...tp, 'effortAction'], message: `only an opencode target can omit effort; ${t.runner} keeps its effort contract` });
      if (t.effort !== undefined) out.push({ path: [...tp, 'effort'], message: `rule ${r.id} omits effort and cannot also set ${t.effort}` });
      if (control && control.kind !== 'unadjustable') out.push({ path: [...tp, 'effortAction'], message: `rule ${r.id} omits effort on a target with ${control.kind} control` });
    } else {
      const effort = t.effort ?? r.source.effort;
      if (effort !== undefined && !(EFFORT_LEVELS_BY_KIND[t.runner] as readonly string[]).includes(effort))
        out.push({ path: [...tp, 'effort'], message: `${t.runner} does not accept effort ${effort}${t.effort === undefined ? ' preserved from the source' : ''}` });
      else if (control && control.kind !== 'levels') out.push({ path: [...tp, 'effort'], message: `target ${t.model} has ${control.kind} control, not named effort levels` });
      else if (control?.kind === 'levels' && effort !== undefined && !control.levels.includes(effort))
        out.push({ path: [...tp, 'effort'], message: `target ${t.model} declares no ${effort} level` });
    }
  });
  return out;
}

/** Local deployments pin their deployment identity; gateway and direct routes carry none. */
function targetLocalIssues(t: { runner: RunnerKind; endpointPolicy?: string; deployment?: DeploymentIdentity }, path: (string | number)[], policies: Map<string, EndpointPolicy>): Issue[] {
  if (t.runner !== 'opencode' || t.endpointPolicy === undefined) return t.deployment ? [{ path: [...path, 'deployment'], message: 'only a local opencode route has a deployment identity' }] : [];
  const route = policies.get(t.endpointPolicy)?.route;
  if (route === 'local' && !t.deployment) return [{ path: [...path, 'deployment'], message: 'a local route names its checkpoint revision and runtime' }];
  if (route !== undefined && route !== 'local' && t.deployment) return [{ path: [...path, 'deployment'], message: `a ${route} route has no deployment identity` }];
  return [];
}

/** The policy schema: strict fields plus cross-field checks; 2.1 embeds it under `runner.profileEquivalence`. */
export const profileEquivalencePolicySchema = policyObject.superRefine((p, ctx) => {
  for (const i of policyIssues(p)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: i.path, message: i.message });
});
export type ProfileEquivalencePolicy = z.infer<typeof policyObject>;
export type ProfileEquivalencePolicyInput = z.input<typeof policyObject>;

/** A validated policy with its content digest. */
export interface ResolvedProfileEquivalence {
  policy: ProfileEquivalencePolicy;
  digest: string;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; issues: { path: string; message: string }[] };

function failure(error: z.ZodError): { ok: false; issues: { path: string; message: string }[] } {
  return { ok: false, issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) };
}

/**
 * Validate a complete policy object. All or nothing: any issue refuses the whole value, naming each field path.
 * An absent (undefined) policy is the default: mode off.
 */
export function parseProfileEquivalencePolicy(input: unknown): ParseResult<ResolvedProfileEquivalence> {
  const r = profileEquivalencePolicySchema.safeParse(input ?? {});
  if (!r.success) return failure(r.error);
  return { ok: true, value: { policy: r.data, digest: contentDigest(r.data) } };
}

/** The default: equivalence off, no targets. */
export function defaultProfileEquivalence(): ProfileEquivalencePolicy {
  return policyObject.parse({});
}

// ---------------------------------------------------------------------------------------------------------------
// The worker's execution profile

/**
 * One model a worker can execute. Author, serving provider, exact configured model ID, endpoint policy (by ID and
 * digest), deployment identity, controls, evidence date, and adapter/options digest are separate fields; one entry
 * never authorizes another behind the same gateway.
 */
export const inventoryEntrySchema = z
  .object({
    ...targetIdentityShape,
    endpointPolicyDigest: digestSchema.optional(),
    effortControl: effortControlSchema,
    tools: z.boolean().default(true),
    evidenceDate: isoDate.optional(),
    adapterDigest: digestSchema.optional(),
    /** What the installed OpenCode adapter enforces on this entry's route; absent proves nothing (task 2.5). */
    routeEnforcement: z.array(z.enum(ROUTE_ENFORCEMENTS)).optional(),
  })
  .strict();
export type InventoryEntry = z.infer<typeof inventoryEntrySchema>;

const executionProfileObject = z
  .object({
    protocol: z.literal(EXECUTION_PROFILE_PROTOCOL),
    runner: runnerSchema,
    inventory: z.array(inventoryEntrySchema).min(1),
    /** Binding features the client implements; omission needs explicit support (design §3). */
    features: z.object({ effortOmission: z.boolean().default(false) }).strict().default({}),
    /** The client's digest of the other fields; checked when sent. */
    digest: digestSchema.optional(),
  })
  .strict();

export type ExecutionProfile = Omit<z.infer<typeof executionProfileObject>, 'digest'> & { digest: string };

function executionProfileIssues(p: z.infer<typeof executionProfileObject>): Issue[] {
  const out: Issue[] = [];
  const keys = new Set<string>();
  p.inventory.forEach((e, i) => {
    const path = ['inventory', i];
    if (e.runner !== p.runner) out.push({ path: [...path, 'runner'], message: `a ${p.runner} worker cannot list a ${e.runner} entry` });
    out.push(...routeIssues(e, path, 'author', null));
    if (e.runner === 'opencode' && e.endpointPolicy !== undefined && e.endpointPolicyDigest === undefined)
      out.push({ path: [...path, 'endpointPolicyDigest'], message: 'an opencode entry pins its endpoint policy digest' });
    out.push(...controlIssues(e.runner, e.effortControl, [...path, 'effortControl']));
    if (e.routeEnforcement !== undefined) {
      if (e.runner !== 'opencode') out.push({ path: [...path, 'routeEnforcement'], message: `${e.runner} has no serving route to enforce` });
      e.routeEnforcement.forEach((c, j) => {
        if (e.routeEnforcement?.indexOf(c) !== j) out.push({ path: [...path, 'routeEnforcement', j], message: `${c} is listed twice` });
      });
    }
    const key = `${e.model}|${e.endpointPolicy ?? ''}`;
    if (keys.has(key)) out.push({ path: [...path, 'model'], message: `duplicate inventory entry ${e.model}${e.endpointPolicy ? ` via ${e.endpointPolicy}` : ''}` });
    keys.add(key);
  });
  return out;
}

/** Validate a worker's execution profile and compute its digest; a sent digest must match. */
export function parseExecutionProfile(input: unknown): ParseResult<ExecutionProfile> {
  const r = executionProfileObject
    .superRefine((p, ctx) => {
      for (const i of executionProfileIssues(p)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: i.path, message: i.message });
    })
    .safeParse(input);
  if (!r.success) return failure(r.error);
  const { digest: sent, ...rest } = r.data;
  const digest = contentDigest(rest);
  if (sent !== undefined && sent !== digest) return { ok: false, issues: [{ path: 'digest', message: `digest ${sent} does not match the profile's ${digest}` }] };
  return { ok: true, value: { ...rest, digest } };
}

// ---------------------------------------------------------------------------------------------------------------
// Profiles, warnings, and resolution results

/** Where a model executes: runner, author, and for OpenCode its serving route and any deployment identity. */
export interface ExecutionIdentity {
  runner: RunnerKind;
  author: string;
  model: string;
  servingProvider?: string;
  endpointPolicy?: string;
  endpointPolicyDigest?: string;
  deployment?: DeploymentIdentity;
}

/** The issue's request, captured before any destination-kind default or effort fallback (design §5 step 1). */
export interface SourceProfile extends ExecutionIdentity {
  effort: Effort;
  role?: WorkloadRole;
  /** The selectors as the task carried them; absent keys came from confirmed source defaults. */
  requested: { runner?: RunnerKind; model?: string; effort?: Effort };
}

/** The bound execution profile. `effort` is null only for a negotiated omission binding. */
export interface EffectiveProfile extends ExecutionIdentity {
  effort: Effort | null;
  effortControl: 'controlled' | 'unadjustable';
  effortAction: 'preserve' | 'remap' | 'omit';
  adapterDigest?: string;
}

/** An allowed effort loss: a named remap (up or down) or omission. */
export interface EffortLoss {
  requested: Effort;
  effective: Effort | null;
  direction: 'up' | 'down' | 'omitted';
}

/** One durable warning per translated binding (design §7); repeats reuse its id. */
export interface TranslationWarning {
  id: string;
  requested: SourceProfile;
  effective: EffectiveProfile;
  matrix: string;
  policyDigest: string;
  /** The content digest of the bundled matrix revision; the policy digest covers only its name. */
  matrixDigest: string;
  /** The rule that chose the target model: an exact rule id, a selected or bundled cell id, or `<matrix>.same-author`. */
  ruleId: string;
  /** The rule that changed effort, when it is not `ruleId` (for example the bundled ultra-to-max rule). */
  effortRuleId?: string;
  effortLoss: EffortLoss | null;
  message: string;
}

/**
 * Why an exact (untranslated) selection was returned: equivalence is off or the run mode is spawn or mixed, the task
 * is `profilePolicy: exact`, the worker is legacy (no execution profile), or a negotiating worker matches the source.
 */
export const EXACT_BASES = ['equivalence-off', 'spawn', 'mixed', 'exact-policy', 'legacy-worker', 'matching-worker'] as const;
export type ExactBasis = (typeof EXACT_BASES)[number];

/**
 * The pure resolver's answer for one task and one worker. `exact` carries the existing launch selection (runner, model,
 * effort and, when the kind's fallback applied, effortRequested); `source` is present when the portable source was
 * captured (pull-equivalent only), and is absent for an unregistered model, which has no author.
 */
export type ResolutionResult =
  | { outcome: 'exact'; basis: ExactBasis; selection: Selection; source?: SourceProfile }
  | {
      outcome: 'translated';
      source: SourceProfile;
      effective: EffectiveProfile;
      ruleId: string;
      effortRuleId?: string;
      matrix: string;
      policyDigest: string;
      matrixDigest: string;
      warning: TranslationWarning;
    }
  | { outcome: 'unavailable'; reason: UnavailableReason; detail: string; alternatives: EffectiveProfile[] };

// ---------------------------------------------------------------------------------------------------------------
// Digest

/** JSON with object keys sorted at every depth and undefined members dropped. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** sha256 of canonical JSON, independent of key order. */
export function contentDigest(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')}`;
}

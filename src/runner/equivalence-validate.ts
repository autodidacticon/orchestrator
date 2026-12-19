/**
 * Cross-field policy and execution-profile validation for provider profile equivalence.
 * Re-exported by `src/runner/equivalence.ts`. See specs/model-selection "Profile equivalence policy".
 */
import { z } from 'zod';
import { AGY_SERVING_PROVIDER, agyKnownAuthorOf } from './agy-parse.js';
import {
  type AllowedTarget,
  allowedTargetSchema,
  contentDigest,
  type DeploymentIdentity,
  type EffortControl,
  type EndpointPolicy,
  endpointPolicySchema,
  equivalenceRuleSchema,
  EXECUTION_PROFILE_PROTOCOL,
  GATEWAY_PROVIDERS,
  gatewayAuthorOf,
  inventoryEntrySchema,
  isLocalBaseUrl,
  isMutableModelId,
  isRouteModelId,
  isTargetModelFor,
  PROFILE_EQUIVALENCE_MODES,
  PROFILE_EQUIVALENCE_VERSION,
  RUNNER_AUTHOR,
  SAFE_ID_PATTERN,
  servingProviderOf,
  sourceIdentitySchema,
  targetCellSchema,
  type WorkloadRole,
} from './equivalence-schema.js';
import { EFFORT_LEVELS_BY_KIND, MODEL_PATTERN, RUNNER_KINDS, type RunnerKind } from './selection.js';

const safeId = z.string().regex(SAFE_ID_PATTERN, { message: 'letters, digits, dots, colons, underscores, and hyphens, starting with a letter or digit' });
const runnerSchema = z.enum(RUNNER_KINDS);
const digestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/, { message: 'a digest as sha256:<64 hex>' });
const HTTP_URL_RE = new RegExp('^https?://', 'i');

interface Issue {
  path: (string | number)[];
  message: string;
}

/** A runner/route pair: fixed-author runners name their fixed author and no route; OpenCode names both; multi-author flat-slug runners validate their model pattern and optional servingProvider. */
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
  if (t.runner === 'agy') {
    if (t.servingProvider !== AGY_SERVING_PROVIDER) {
      out.push({ path: [...path, 'servingProvider'], message: `an agy target names servingProvider ${JSON.stringify(AGY_SERVING_PROVIDER)}` });
    }
    if (t.endpointPolicy !== undefined) out.push({ path: [...path, 'endpointPolicy'], message: 'agy has no endpointPolicy; endpointPolicy is for opencode' });
    if (t.model !== undefined) {
      if (!isTargetModelFor('agy', t.model)) out.push({ path: [...path, 'model'], message: `${JSON.stringify(t.model)} is not an agy model` });
      else {
        const knownAuthor = agyKnownAuthorOf(t.model);
        if (knownAuthor !== undefined && t.author !== knownAuthor) {
          out.push({ path: [...path, authorKey], message: `${t.model} is ${knownAuthor}'s model, not ${t.author}'s` });
        }
      }
    }
  } else if (t.runner !== 'opencode') {
    const expected = RUNNER_AUTHOR[t.runner];
    if (expected !== undefined && t.author !== expected) out.push({ path: [...path, authorKey], message: `${t.runner} executes ${expected} models, not ${t.author}` });
    if (expected !== undefined && t.servingProvider !== undefined) {
      out.push({ path: [...path, 'servingProvider'], message: `${t.runner} has no serving route; servingProvider is for opencode` });
    }
    if (t.endpointPolicy !== undefined) out.push({ path: [...path, 'endpointPolicy'], message: `${t.runner} has no serving route; endpointPolicy is for opencode` });
    if (t.model !== undefined && !isTargetModelFor(t.runner, t.model)) out.push({ path: [...path, 'model'], message: `${JSON.stringify(t.model)} is not a ${t.runner} model` });
  } else {
    if (t.servingProvider === undefined) out.push({ path: [...path, 'servingProvider'], message: 'an opencode target names its servingProvider' });
    if (t.endpointPolicy === undefined) out.push({ path: [...path, 'endpointPolicy'], message: 'an opencode target names its endpointPolicy' });
    if (t.model !== undefined) {
      if (!isRouteModelId(t.model)) out.push({ path: [...path, 'model'], message: `${JSON.stringify(t.model)} is not an opencode provider/model selector of safe segments` });
      else if (t.servingProvider !== undefined && servingProviderOf(t.model) !== t.servingProvider) {
        out.push({ path: [...path, 'model'], message: `${t.model} is not served by ${t.servingProvider}` });
      } else {
        const named = gatewayAuthorOf(t.model);
        if (named !== undefined && named !== t.author) out.push({ path: [...path, authorKey], message: `${t.model} is ${named}'s model, not ${t.author}'s` });
      }
    }
    if (policies && t.endpointPolicy !== undefined) {
      const p = policies.get(t.endpointPolicy);
      if (!p) out.push({ path: [...path, 'endpointPolicy'], message: `unknown endpoint policy ${t.endpointPolicy}` });
      else if (t.servingProvider !== undefined && p.servingProvider !== t.servingProvider) {
        out.push({ path: [...path, 'endpointPolicy'], message: `endpoint policy ${p.id} serves ${p.servingProvider}, not ${t.servingProvider}` });
      }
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

const policyObject = z
  .object({
    version: z.literal(PROFILE_EQUIVALENCE_VERSION).default(PROFILE_EQUIVALENCE_VERSION),
    mode: z.enum(PROFILE_EQUIVALENCE_MODES).default('off'),
    matrix: safeId.default('coding-v1'),
    allowLossyEffort: z.boolean().default(false),
    allowedTargets: z.array(allowedTargetSchema).default([]),
    endpointPolicies: z.array(endpointPolicySchema).default([]),
    aliases: z.array(sourceIdentitySchema).default([]),
    targets: z.array(targetCellSchema).default([]),
    rules: z.array(equivalenceRuleSchema).default([]),
  })
  .strict();

function policyIssues(p: z.infer<typeof policyObject>): Issue[] {
  const out: Issue[] = [];
  const policies = new Map<string, EndpointPolicy>();
  p.endpointPolicies.forEach((e, i) => {
    const path = ['endpointPolicies', i];
    if (policies.has(e.id)) out.push({ path: [...path, 'id'], message: `duplicate endpoint policy ${e.id}` });
    else policies.set(e.id, e);
    if ((GATEWAY_PROVIDERS as readonly string[]).includes(e.servingProvider) && e.route !== 'gateway') {
      out.push({ path: [...path, 'route'], message: `${e.servingProvider} is a gateway route` });
    }
    if (e.route === 'gateway') {
      if (e.endpoints.length === 0) out.push({ path: [...path, 'endpoints'], message: `gateway policy ${e.id} needs a nonempty endpoint allowlist` });
      if (!e.requireParameters) out.push({ path: [...path, 'requireParameters'], message: `gateway policy ${e.id} must require parameter support` });
      if (e.localOnly) out.push({ path: [...path, 'localOnly'], message: `gateway policy ${e.id} cannot be local-only` });
      if (e.baseUrl !== undefined) out.push({ path: [...path, 'baseUrl'], message: `gateway policy ${e.id} is routed by its endpoint allowlist, not a base URL` });
    } else {
      if (e.endpoints.length > 0) out.push({ path: [...path, 'endpoints'], message: `${e.route} policy ${e.id} has no gateway endpoints` });
      if (e.fallback !== 'none') out.push({ path: [...path, 'fallback'], message: `${e.route} policy ${e.id} cannot fall back` });
      if (e.route === 'local' && e.baseUrl === undefined) out.push({ path: [...path, 'baseUrl'], message: `local policy ${e.id} pins its base URL` });
      if (e.route === 'local' && e.baseUrl !== undefined && !HTTP_URL_RE.test(e.baseUrl)) out.push({ path: [...path, 'baseUrl'], message: `local policy ${e.id} pins an http(s) base URL` });
      if (e.localOnly && e.baseUrl !== undefined && !isLocalBaseUrl(e.baseUrl)) {
        out.push({ path: [...path, 'baseUrl'], message: `local-only policy ${e.id} pins ${e.baseUrl}, which is not a loopback or private address` });
      }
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
      if (meta.runner !== a.runner) {
        out.push({ path: [...path, 'runner'], message: `${canonical} is ambiguous: alias ${meta.alias} names source runner ${meta.runner}, alias ${a.alias} names ${a.runner}` });
      }
      if (meta.role !== a.role) {
        out.push({ path: [...path, 'role'], message: `${canonical} is ambiguous: alias ${meta.alias} names role ${meta.role ?? 'none'}, alias ${a.alias} names ${a.role ?? 'none'}` });
      }
    }
    if (!sourceModelOk(a.runner, a.alias)) out.push({ path: [...path, 'alias'], message: `${JSON.stringify(a.alias)} is not a ${a.runner} model` });
    if ((GATEWAY_PROVIDERS as readonly string[]).includes(a.author)) out.push({ path: [...path, 'author'], message: `${a.author} is a serving gateway, never a model author` });
    const fixedRunnerAuthor = RUNNER_AUTHOR[a.runner];
    if (fixedRunnerAuthor !== undefined && fixedRunnerAuthor !== a.author) {
      out.push({ path: [...path, 'runner'], message: `${a.runner} executes ${fixedRunnerAuthor} models, not ${a.author}` });
    }
    const names: [string, (string | number)[]][] = [[a.alias, [...path, 'alias']]];
    for (const [k, v] of Object.entries(a.harnessIds) as [RunnerKind, string | string[]][]) {
      const ids = Array.isArray(v) ? v : [v];
      ids.forEach((id, j) => {
        const hp = Array.isArray(v) ? [...path, 'harnessIds', k, j] : [...path, 'harnessIds', k];
        const expectedAuthor = RUNNER_AUTHOR[k];
        if (expectedAuthor !== undefined && expectedAuthor !== a.author) out.push({ path: hp, message: `${k} cannot run ${a.author}'s ${a.model}` });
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
      if (effort !== undefined && !(EFFORT_LEVELS_BY_KIND[t.runner] as readonly string[]).includes(effort)) {
        out.push({ path: [...tp, 'effort'], message: `${t.runner} does not accept effort ${effort}${t.effort === undefined ? ' preserved from the source' : ''}` });
      } else if (control && control.kind !== 'levels') out.push({ path: [...tp, 'effort'], message: `target ${t.model} has ${control.kind} control, not named effort levels` });
      else if (control?.kind === 'levels' && effort !== undefined && !control.levels.includes(effort)) {
        out.push({ path: [...tp, 'effort'], message: `target ${t.model} declares no ${effort} level` });
      }
    }
  });
  return out;
}

function targetLocalIssues(t: { runner: RunnerKind; endpointPolicy?: string; deployment?: DeploymentIdentity }, path: (string | number)[], policies: Map<string, EndpointPolicy>): Issue[] {
  if (t.runner !== 'opencode' || t.endpointPolicy === undefined) {
    return t.deployment ? [{ path: [...path, 'deployment'], message: 'only a local opencode route has a deployment identity' }] : [];
  }
  const route = policies.get(t.endpointPolicy)?.route;
  if (route === 'local' && !t.deployment) return [{ path: [...path, 'deployment'], message: 'a local route names its checkpoint revision and runtime' }];
  if (route !== undefined && route !== 'local' && t.deployment) return [{ path: [...path, 'deployment'], message: `a ${route} route has no deployment identity` }];
  return [];
}

/** The policy schema: strict fields plus cross-field checks. */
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

/** Validate a complete policy object (all or nothing). */
export function parseProfileEquivalencePolicy(input: unknown): ParseResult<ResolvedProfileEquivalence> {
  const r = profileEquivalencePolicySchema.safeParse(input ?? {});
  if (!r.success) return failure(r.error);
  return { ok: true, value: { policy: r.data, digest: contentDigest(r.data) } };
}

/** The default: equivalence off, no targets. */
export function defaultProfileEquivalence(): ProfileEquivalencePolicy {
  return policyObject.parse({});
}

const executionProfileObject = z
  .object({
    protocol: z.literal(EXECUTION_PROFILE_PROTOCOL),
    runner: runnerSchema,
    inventory: z.array(inventoryEntrySchema).min(1),
    features: z.object({ effortOmission: z.boolean().default(false) }).strict().default({}),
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
    if (e.runner === 'opencode' && e.endpointPolicy !== undefined && e.endpointPolicyDigest === undefined) {
      out.push({ path: [...path, 'endpointPolicyDigest'], message: 'an opencode entry pins its endpoint policy digest' });
    }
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

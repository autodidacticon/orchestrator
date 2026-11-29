/**
 * provider-profile-equivalence task 4.4: carry a bound OpenCode model, its actual variant/options, and its endpoint
 * policy through the installed OpenCode adapter. See design §3 ("For controlled efforts, persist the actual variant
 * and translated request-options digest"), §4 (`endpointPolicies`), and specs/model-selection "Explicit effort
 * omission", "Gateway route constraints" and "Self-hosted model identity". docs/opencode-profile-adapter.md is the
 * operator's guide.
 *
 * What the installed adapter does with the generated config was established by capture against a local stand-in
 * endpoint (test/fixtures/opencode/profile-equivalence, opencode 1.18.30):
 * - `provider.<sp>.models.<id>.options` is sent in the request body, so `options.provider` reaches OpenRouter as its
 *   `provider` routing object (`only`, `allow_fallbacks`, `require_parameters`);
 * - the variant named by `--variant` sends its options (`reasoning.effort`), and with no `--variant` and
 *   `reasoning: false` the body has no reasoning field at all;
 * - OpenCode sends a title request to its `small_model`, by default another model through the same gateway without
 *   the routing options, and even on the bound model with its own reasoning setting (`effort: none`, or `low` through
 *   the OpenAI-compatible SDK); the route disables the title agent (`agent.title.disable`, which sends none) and pins
 *   `small_model` to the bound model for any other side request;
 * - the OpenAI-compatible SDK of a self-hosted provider sends a variant's `reasoningEffort` as `reasoning_effort`;
 * - every config layer (project `opencode.json`, `.opencode/opencode.json`, the global config, `OPENCODE_CONFIG`)
 *   deep-merges into OPENCODE_CONFIG_CONTENT: the launch config wins on the keys it sets, but a layer can add keys it
 *   does not set (`provider.order`, a `models` fallback list, `reasoningEffort`) or an agent `model`/`variant`. So the
 *   resolved config (`opencode debug config`) must equal what the route generated, or the launch is refused.
 * - tool definitions are sent, and the assistant's `reasoning`/`reasoning_details` (with its signature) return on the
 *   next turn, so reasoning continuation passes through the adapter unchanged; nothing here strips it.
 *
 * Everything but `readResolvedOpenCodeConfig` is pure.
 */
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { canonicalJson, contentDigest, deploymentSchema, endpointPolicySchema, isMutableModelId, isRouteModelId, servingProviderOf, type DeploymentIdentity, type EndpointPolicy } from './equivalence.js';
import { endpointPolicyDigestOf, routeDirective, type RouteDirective } from './endpoint-policy.js';
import { hasModelSlot, templateEffortConflict } from './command.js';
import { effortSchema, type Effort } from './selection.js';

/**
 * The adapter revision the generated config and the captures were established against. It is part of the adapter
 * digest, so a binding pinned to an older revision's options is refused rather than silently re-interpreted.
 */
export const OPENCODE_ADAPTER_REVISION = 'opencode-1.18.30/route-v1';

/** What the bound model supports, as the worker's inventory declares it (never inferred from a catalog at claim time). */
export interface OpenCodeModelCapabilities {
  tools: boolean;
  /** Effective context window in tokens. */
  context?: number;
  /** Maximum output tokens. */
  output?: number;
  /** Input and output modalities (OpenCode's `modalities`). */
  modalities?: { input: string[]; output: string[] };
}

/** What the task needs of the model; a missing capability makes the route ineligible regardless of role or effort. */
export interface OpenCodeRequirements {
  tools?: boolean;
  minContext?: number;
  inputModalities?: string[];
}

/** Everything the adapter needs to execute one bound OpenCode target. */
export interface OpenCodeRouteInput {
  /** The full OpenCode selector, e.g. `openrouter/deepseek/deepseek-v4.1-flash-1017`. */
  model: string;
  /** The bound effort; null only for an omission binding. */
  effort: Effort | null;
  effortAction: 'preserve' | 'remap' | 'omit';
  /** The worker-held policy body; its digest must equal the bound one. */
  endpointPolicy: EndpointPolicy;
  endpointPolicyDigest: string;
  deployment?: DeploymentIdentity;
  /** The bound adapter/options digest; when present the generated one must equal it. */
  adapterDigest?: string;
  capabilities: OpenCodeModelCapabilities;
  requirements?: OpenCodeRequirements;
  /**
   * The request options each declared level sends (OpenCode variant options). A gateway route defaults to OpenRouter's
   * `{ reasoning: { effort: <level> } }`; a local or direct route has no default, since gateway controls never transfer.
   */
  variantOptions?: Partial<Record<Effort, Record<string, unknown>>>;
  /** The AI SDK package of a self-hosted provider (e.g. `@ai-sdk/openai-compatible`). */
  npm?: string;
  /** Pin the gateway's base URL (a capture harness or an authorized proxy). Covered by the adapter digest. */
  gatewayBaseUrl?: string;
}

/** A route the adapter can execute: the generated config fragments, the variant, and the digest that pins them. */
export interface OpenCodeRoute {
  model: string;
  servingProvider: string;
  /** The model ID inside the provider block: the selector without its serving-provider prefix. */
  providerModelId: string;
  directive: RouteDirective;
  /** `provider[servingProvider]` of the launch config. */
  providerBlock: Record<string, unknown>;
  /** The launch config's `small_model`: the bound model, so any side request (compaction) takes the same route. */
  smallModel: string;
  /** The launch config's `agent` block: the title agent disabled, so no side request with OpenCode's own small-model settings is sent. */
  agentBlock: { title: { disable: true } };
  /** The `--variant` to pass; undefined for an omission binding. */
  variant?: string;
  /** The extra request-body fields every task request must carry (routing and the variant's options). */
  requestOptions: Record<string, unknown>;
  adapterDigest: string;
}

export type RouteResult = { ok: true; route: OpenCodeRoute } | { ok: false; detail: string };

const REASONING_KEY = /reasoning|effort|thinking|budget/i;

function hasReasoningKey(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  return Object.entries(v as Record<string, unknown>).some(([k, x]) => REASONING_KEY.test(k) || hasReasoningKey(x));
}

/** Which requirements the capabilities miss, as text; empty when all are met. */
export function missingRequirements(c: OpenCodeModelCapabilities, r: OpenCodeRequirements | undefined): string[] {
  const out: string[] = [];
  if (!r) return out;
  if (r.tools && !c.tools) out.push('tool calling');
  if (r.minContext !== undefined && (c.context === undefined || c.context < r.minContext)) out.push(`a context of ${r.minContext} tokens (declared ${c.context ?? 'unknown'})`);
  for (const m of r.inputModalities ?? []) if (!(c.modalities?.input ?? ['text']).includes(m)) out.push(`${m} input`);
  return out;
}

/**
 * The route for one bound OpenCode target, or why the installed adapter cannot execute it. Refused: a selector that is
 * not a nested OpenCode ID or is a mutable alias, a policy of another serving provider or another digest, a missing
 * required control or task capability, an omission with a level or under a reasoning-required policy, a controlled
 * effort without request options for its route, a local route without a deployment identity or pinned base URL, and a
 * generated digest that differs from the bound one.
 */
export function openCodeRoute(input: OpenCodeRouteInput): RouteResult {
  const { model, endpointPolicy: policy } = input;
  if (!isRouteModelId(model)) return { ok: false, detail: `${model} is not an OpenCode provider/model selector` };
  if (isMutableModelId(model)) return { ok: false, detail: `${model} is a mutable routing alias, not a target identity` };
  const sp = servingProviderOf(model);
  if (policy.servingProvider !== sp) return { ok: false, detail: `endpoint policy ${policy.id} serves ${policy.servingProvider}, not ${sp}` };
  const digest = endpointPolicyDigestOf(policy);
  if (digest !== input.endpointPolicyDigest) return { ok: false, detail: `the bound endpoint policy digest ${input.endpointPolicyDigest} is not ${policy.id}'s ${digest}` };
  if (policy.route === 'gateway' && policy.endpoints.length === 0) return { ok: false, detail: `gateway policy ${policy.id} has an empty endpoint allowlist` };
  if (policy.route === 'gateway' && !policy.requireParameters) return { ok: false, detail: `gateway policy ${policy.id} does not require parameter support` };
  const caps = input.capabilities;
  if (policy.requiredControls.includes('tools') && !caps.tools) return { ok: false, detail: `${model} lacks tool support, which policy ${policy.id} requires` };
  const missing = missingRequirements(caps, input.requirements);
  if (missing.length) return { ok: false, detail: `${model} lacks ${missing.join(', ')}, which the task requires` };

  const omit = input.effortAction === 'omit';
  if (omit !== (input.effort === null)) return { ok: false, detail: `effort ${String(input.effort)} with effort action ${input.effortAction}` };
  if (omit && policy.requiredControls.includes('reasoning')) return { ok: false, detail: `policy ${policy.id} requires reasoning, so the binding cannot omit effort` };
  let variantOpts: Record<string, unknown> | undefined;
  if (!omit) {
    const level = input.effort as Effort;
    variantOpts = input.variantOptions?.[level] ?? (policy.route === 'gateway' ? { reasoning: { effort: level } } : undefined);
    if (!variantOpts) return { ok: false, detail: `${policy.route} policy ${policy.id} declares no request options for effort ${level}; gateway controls do not transfer` };
    if (!hasReasoningKey(variantOpts)) return { ok: false, detail: `the options for effort ${level} carry no reasoning control` };
  }

  let directive: RouteDirective;
  try {
    directive = routeDirective(policy, model, input.deployment);
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
  const providerModelId = model.slice(sp.length + 1);
  const routing: Record<string, unknown> = directive.route === 'gateway' ? { provider: { ...directive.provider } } : {};
  const modelBlock: Record<string, unknown> = {
    name: providerModelId,
    tool_call: caps.tools,
    reasoning: !omit,
    ...(caps.context !== undefined || caps.output !== undefined ? { limit: { context: caps.context ?? 0, output: caps.output ?? 0 } } : {}),
    ...(caps.modalities ? { modalities: caps.modalities } : {}),
    options: routing,
    ...(variantOpts ? { variants: { [input.effort as Effort]: variantOpts } } : {}),
  };
  const baseURL = directive.route === 'local' ? directive.baseUrl : input.gatewayBaseUrl;
  if (directive.route !== 'gateway' && input.gatewayBaseUrl !== undefined) return { ok: false, detail: 'gatewayBaseUrl applies only to a gateway route' };
  const providerBlock: Record<string, unknown> = {
    ...(input.npm ? { npm: input.npm } : {}),
    ...(baseURL ? { options: { baseURL } } : {}),
    models: { [providerModelId]: modelBlock },
  };
  const agentBlock = { title: { disable: true as const } };
  const adapterDigest = contentDigest({ revision: OPENCODE_ADAPTER_REVISION, providerBlock, smallModel: model, agentBlock, variant: input.effort, directive });
  if (input.adapterDigest !== undefined && input.adapterDigest !== adapterDigest)
    return { ok: false, detail: `the bound adapter/options digest ${input.adapterDigest} is not this adapter's ${adapterDigest}` };
  return {
    ok: true,
    route: {
      model,
      servingProvider: sp,
      providerModelId,
      directive,
      providerBlock,
      smallModel: model,
      agentBlock,
      ...(omit ? {} : { variant: input.effort as Effort }),
      requestOptions: { ...routing, ...(variantOpts ?? {}) },
      adapterDigest,
    },
  };
}

/** The bound fields a claim's `opencode.profile` carries (src/loop/orchestrator.ts claimBlocks). */
export interface ClaimedOpenCodeProfile {
  model: string;
  effort: Effort | null;
  effortAction: 'preserve' | 'remap' | 'omit';
  endpointPolicy?: string;
  endpointPolicyDigest?: string;
  adapterDigest?: string;
}

/**
 * A worker's route for a claimed profile: the policy body is the worker's own copy, found by the bound ID; the digest
 * check in `openCodeRoute` proves it is the policy the daemon bound. The worker's inventory supplies the rest.
 */
export function openCodeRouteForClaim(
  profile: ClaimedOpenCodeProfile,
  worker: { endpointPolicies: readonly EndpointPolicy[] } & Omit<OpenCodeRouteInput, 'model' | 'effort' | 'effortAction' | 'endpointPolicy' | 'endpointPolicyDigest' | 'adapterDigest'>,
): RouteResult {
  if (profile.endpointPolicy === undefined || profile.endpointPolicyDigest === undefined) return { ok: false, detail: `the claim for ${profile.model} binds no endpoint policy` };
  const policy = worker.endpointPolicies.find((p) => p.id === profile.endpointPolicy);
  if (!policy) return { ok: false, detail: `this worker holds no endpoint policy ${profile.endpointPolicy}` };
  const { endpointPolicies: _p, ...rest } = worker;
  return openCodeRoute({
    ...rest,
    model: profile.model,
    effort: profile.effort,
    effortAction: profile.effortAction,
    endpointPolicy: policy,
    endpointPolicyDigest: profile.endpointPolicyDigest,
    ...(profile.adapterDigest !== undefined ? { adapterDigest: profile.adapterDigest } : {}),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Worker-held route material (PPE repair 7.1). The execution profile names a route by policy ID and digest only; the
// adapter needs the policy body and the per-model inputs the digests cover. The operator writes them for the worker
// environment, next to the execution profile. docs/opencode-profile-adapter.md "Route material" is the guide.

/** The protocol of an OpenCode route material file. */
export const OPENCODE_ROUTE_MATERIAL_PROTOCOL = 1;

const capabilitiesSchema = z
  .object({
    tools: z.boolean(),
    context: z.number().int().positive().optional(),
    output: z.number().int().positive().optional(),
    modalities: z.object({ input: z.array(z.string().min(1)), output: z.array(z.string().min(1)) }).strict().optional(),
  })
  .strict();

const routeModelSchema = z
  .object({
    /** The full OpenCode selector, as in the execution profile's inventory entry. */
    model: z.string().min(1),
    /** The endpoint policy ID this entry is for (one model can be served through several policies). */
    endpointPolicy: z.string().min(1),
    capabilities: capabilitiesSchema,
    /** The request options of each declared level (OpenCode variant options); required on a local or direct route. */
    variantOptions: z.record(effortSchema, z.record(z.unknown())).optional(),
    /** The AI SDK package of a self-hosted provider. */
    npm: z.string().min(1).optional(),
    /** A pinned gateway base URL (a capture harness or an authorized proxy); a gateway route only. */
    gatewayBaseUrl: z.string().url().optional(),
    /** The deployment identity of a self-hosted model; must equal the inventory entry's when both state it. */
    deployment: deploymentSchema.optional(),
  })
  .strict();

const routeMaterialSchema = z
  .object({
    protocol: z.literal(OPENCODE_ROUTE_MATERIAL_PROTOCOL),
    /** The worker's own copies of the endpoint policies it routes through; each digest must equal the bound one. */
    endpointPolicies: z.array(endpointPolicySchema).min(1),
    models: z.array(routeModelSchema).min(1),
  })
  .strict();

export type OpenCodeRouteMaterial = z.infer<typeof routeMaterialSchema>;
export type OpenCodeRouteModel = OpenCodeRouteMaterial['models'][number];

/** Parse route material (already JSON-decoded): the schema, unique policy IDs and (model, policy) pairs, and known policy references. Throws naming the problem. */
export function parseOpenCodeRouteMaterial(raw: unknown): OpenCodeRouteMaterial {
  const r = routeMaterialSchema.safeParse(raw);
  if (!r.success) throw new Error(`OpenCode route material is invalid: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  const m = r.data;
  const ids = new Set<string>();
  for (const p of m.endpointPolicies) {
    if (ids.has(p.id)) throw new Error(`OpenCode route material is invalid: endpoint policy ${p.id} is listed twice`);
    ids.add(p.id);
  }
  const keys = new Set<string>();
  for (const e of m.models) {
    if (!ids.has(e.endpointPolicy)) throw new Error(`OpenCode route material is invalid: model ${e.model} names endpoint policy ${e.endpointPolicy}, which the material does not hold`);
    const k = `${e.model}|${e.endpointPolicy}`;
    if (keys.has(k)) throw new Error(`OpenCode route material is invalid: model ${e.model} via ${e.endpointPolicy} is listed twice`);
    keys.add(k);
  }
  return m;
}

/** Route material from JSON text; throws naming the problem. */
export function openCodeRouteMaterialFromText(text: string): OpenCodeRouteMaterial {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`OpenCode route material is not JSON: ${(e as Error).message}`);
  }
  return parseOpenCodeRouteMaterial(raw);
}

/** The inventory fields of the worker's execution profile this check reads. */
export interface RouteInventoryEntry {
  runner?: string;
  model: string;
  endpointPolicy?: string;
  endpointPolicyDigest?: string;
  adapterDigest?: string;
  deployment?: DeploymentIdentity;
}

/** What a claim says about its OpenCode route: whether it is a negotiated binding, its runner, and its `opencode.profile`. */
export interface OpenCodeClaimFacts {
  /** The claim carries a public binding record (a negotiated claim). */
  bound: boolean;
  /** The runner the claim names (the binding's target runner first). */
  runner?: string;
  /** The claim's `opencode.profile`, if any. */
  profile?: ClaimedOpenCodeProfile;
}

/** Whether a claim must run on an enforced route: it carries an `opencode.profile`, or it is a binding whose runner is OpenCode. */
export function claimNeedsOpenCodeRoute(c: OpenCodeClaimFacts): boolean {
  return c.profile !== undefined || (c.bound && c.runner === 'opencode');
}

export type ClaimRouteResult = { ok: true; route?: OpenCodeRoute } | { ok: false; detail: string };

/**
 * The route a claimed OpenCode launch must run on, from the worker's own material and inventory (never from the
 * daemon's digests alone). No route (legacy exact execution) only for a claim with no binding and no profile. Refused:
 * a bound OpenCode claim without a profile, a worker without route material or without an execution-profile inventory,
 * a bound model and policy the inventory or the material does not list, an inventory digest other than the bound one, a
 * deployment the inventory and the material state differently, an inventory adapter digest other than the bound one,
 * and anything `openCodeRoute` refuses (a policy body whose digest is not the bound one, a generated adapter digest that
 * is not the pinned one, missing controls).
 */
export function claimedOpenCodeRoute(c: OpenCodeClaimFacts, worker: { material?: OpenCodeRouteMaterial; inventory?: readonly RouteInventoryEntry[] }): ClaimRouteResult {
  if (!claimNeedsOpenCodeRoute(c)) return { ok: true };
  const p = c.profile;
  if (!p) return { ok: false, detail: 'the negotiated OpenCode claim carries no opencode.profile, so its route cannot be built' };
  if (!worker.material) return { ok: false, detail: 'this worker holds no OpenCode route material (the endpoint policy bodies and model inputs of its routes)' };
  if (!worker.inventory) return { ok: false, detail: 'this worker has no execution-profile inventory to match the bound route against' };
  if (p.endpointPolicy === undefined || p.endpointPolicyDigest === undefined) return { ok: false, detail: `the claim for ${p.model} binds no endpoint policy` };
  const inv = worker.inventory.find((e) => (e.runner === undefined || e.runner === 'opencode') && e.model === p.model && e.endpointPolicy === p.endpointPolicy);
  if (!inv) return { ok: false, detail: `this worker's execution profile lists no ${p.model} via ${p.endpointPolicy}` };
  if (inv.endpointPolicyDigest !== p.endpointPolicyDigest) return { ok: false, detail: `the bound endpoint policy digest ${p.endpointPolicyDigest} is not the inventory's ${String(inv.endpointPolicyDigest)}` };
  const mm = worker.material.models.find((e) => e.model === p.model && e.endpointPolicy === p.endpointPolicy);
  if (!mm) return { ok: false, detail: `this worker's route material has no entry for ${p.model} via ${p.endpointPolicy}` };
  if (inv.deployment && mm.deployment && canonicalJson(inv.deployment) !== canonicalJson(mm.deployment)) return { ok: false, detail: `the route material's deployment of ${p.model} is not the inventory's` };
  if (inv.adapterDigest !== undefined && p.adapterDigest !== undefined && inv.adapterDigest !== p.adapterDigest)
    return { ok: false, detail: `the bound adapter digest ${p.adapterDigest} is not the inventory's ${inv.adapterDigest}` };
  const deployment = mm.deployment ?? inv.deployment;
  const adapterDigest = p.adapterDigest ?? inv.adapterDigest;
  const r = openCodeRouteForClaim(
    { ...p, ...(adapterDigest !== undefined ? { adapterDigest } : {}) },
    {
      endpointPolicies: worker.material.endpointPolicies,
      capabilities: mm.capabilities,
      ...(mm.variantOptions ? { variantOptions: mm.variantOptions } : {}),
      ...(mm.npm ? { npm: mm.npm } : {}),
      ...(mm.gatewayBaseUrl ? { gatewayBaseUrl: mm.gatewayBaseUrl } : {}),
      ...(deployment ? { deployment } : {}),
    },
  );
  return r.ok ? { ok: true, route: r.route } : r;
}

/**
 * Why a command template cannot be verified as the process that will run, or undefined. The resolved-configuration
 * check runs the template's own program (`<program> debug config --pure`), so a bound route's template is parsed by a
 * closed grammar (PPE repair 7.4), not by a denylist of bad flags. Tokens are separated by spaces and tabs only (any
 * other control or non-ASCII character is refused, since the shell would not split there); nothing is quoted,
 * escaped or expanded, so the tokens the shell passes are exactly the tokens checked:
 *
 *   PROGRAM run ( --format json | --print-logs | --log-level LEVEL | {pure} | --pure | -m {model} | {variant} )* < {brief}
 *
 * PROGRAM is `opencode` or an absolute path ending in `/opencode` (letters, digits, `._+@-/` only). LEVEL is DEBUG,
 * INFO, WARN or ERROR. Exactly one `-m {model}` and exactly one pure token; `{variant}` and each other option at
 * most once; `< {brief}` ends the command. Refused, among everything else the grammar does not name: a command list,
 * pipe, line break, expansion or substitution (`;`, `&`, `|`, a newline, a backtick, `$`); any quote or backslash
 * (the shell would remove it and pass a different token, e.g. `--ag'ent'` or `--d\\ir`); glob and other shell
 * characters; a variable assignment or second program; an attached or `=` value (`-mother/model`, `--model=x`);
 * a second model; a negated or valued boolean (`--no-pure`, `--pure=false`); `--` and positional words (which
 * would end or move flag parsing); the flags that move the run elsewhere (`OPENCODE_RUN_UNVERIFIED_FLAGS`); any other
 * redirection. The supported default template (`DEFAULT_OPENCODE_COMMAND`) is in the grammar. Answers the program.
 */
export function openCodeTemplateProgram(template: string): { ok: true; program: string } | { ok: false; detail: string } {
  const no = (detail: string) => ({ ok: false as const, detail: `the OpenCode command template ${detail}` });
  // A trailing line break (a YAML block scalar) ends the one command; any other one starts a second.
  template = template.replace(/\n+$/, '');
  if (/[;&|`$\r\n]/.test(template)) return no('runs more than one plain opencode command (a ;, &, |, line break, backtick or $ would run or pass something the route check never saw)');
  if (/['"\\]/.test(template)) return no('quotes or escapes a word; the shell would pass a different word than the route check parsed');
  // The shell separates words only at space and tab: any other control or non-ASCII character (form feed, NBSP,
  // U+2028) would be one blank here and part of a word there.
  if (/[^\x20-\x7e\t]/.test(template)) return no('contains a character other than printable ASCII, space or tab; the shell would split its words differently');
  const t = template.replace(/^[ \t]+|[ \t]+$/g, '');
  const words = t.split(/[ \t]+/);
  const program = words[0] ?? '';
  if (program !== 'opencode' && !/^\/[A-Za-z0-9._+@/-]*\/opencode$/.test(program)) return no(`runs ${program || 'nothing'}, not opencode; the route check cannot verify another program`);
  if (words[1] !== 'run') return no(`runs opencode ${words[1] ?? '(nothing)'}, not opencode run`);
  const seen = new Map<string, number>();
  const once = (k: string): string | undefined => {
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    return n > 1 ? no(`passes ${k} more than once; a later one would override what the route check verified`).detail : undefined;
  };
  for (let i = 2; i < words.length; i++) {
    const w = words[i]!;
    const next = words[i + 1];
    let dup: string | undefined;
    if (w === '<') {
      if (next !== '{brief}' || i + 2 !== words.length) return no('must end with < {brief} and redirect nothing else');
      return seen.get('-m') !== 1 ? no('does not pass -m {model}') : !seen.get('pure') ? no('would not run --pure; plugins could rewrite the bound parameters') : { ok: true, program };
    }
    const name = w.split('=')[0]!;
    if (OPENCODE_RUN_UNVERIFIED_FLAGS.includes(name)) return no(`passes ${name}, which runs somewhere the route check did not verify`);
    if (w === '{pure}' || w === '--pure') dup = once('pure');
    else if (w === '{variant}') dup = once('{variant}');
    else if (w === '--print-logs') dup = once(w);
    else if (w === '-m' || w === '--model') {
      if (next !== '{model}') return no('names a model other than the {model} slot');
      if (w === '--model') return no('passes --model; the supported grammar takes the model only as -m {model}');
      dup = once('-m');
      i++;
    } else if (w === '--format') {
      if (next !== 'json') return no('passes a --format other than json');
      dup = once(w);
      i++;
    } else if (w === '--log-level') {
      if (!['DEBUG', 'INFO', 'WARN', 'ERROR'].includes(next ?? '')) return no('passes an unsupported --log-level');
      dup = once(w);
      i++;
    } else if (name === '-m' || name === '--model' || /^-m./.test(w)) return no('sets the model itself (an attached or = value overrides the {model} slot)');
    else if (/^--no-/.test(w) || name === '--pure' || name === '--print-logs') return no(`passes ${w}, which negates or sets a value on a boolean flag`);
    else if (name === '--variant') return no('sets the variant itself');
    else if (w === '--') return no('passes --, which ends flag parsing');
    else if (w.startsWith('-')) return no(`passes ${w}, a flag outside the supported grammar`);
    else return no(`passes the word ${w}, outside the supported grammar (a positional word or unknown slot)`);
    if (dup) return { ok: false, detail: dup };
  }
  return no('must end with < {brief}; a run whose stdin stays open hangs');
}

/** `opencode run` flags (1.18.30) that would run the task somewhere other than what `debug config` verified in the worktree. */
export const OPENCODE_RUN_UNVERIFIED_FLAGS: readonly string[] = ['--attach', '--dir', '--agent', '--session', '-s', '--continue', '-c', '--fork', '--command', '--port', '-p', '--password', '-u', '--username', '--share'];

/**
 * Why a launch's command cannot carry the route, or undefined: the model must come from the `{model}` slot and equal
 * the bound model; the command must run `--pure` (a literal `--pure`, or `{pure}` with `runner.opencode.pure` on), since
 * plugins can rewrite request parameters; a controlled route's effort must be the bound variant and reach the command
 * through `{variant}` (a template without it would silently run at the model's default); an omission launch's template
 * must not send an effort. A pull worker also requires the closed grammar of `openCodeTemplateProgram` first
 * (`enforceClaimedOpenCodeRoute`); the daemon's OpenCodeRunner is given no route in production (src/main.ts).
 */
export function routeCommandProblem(route: OpenCodeRoute, launch: { model?: string; effort?: Effort }, template: string, pure: boolean): string | undefined {
  if (launch.model !== route.model) return `the launch runs ${launch.model ?? 'no model'}, not the bound ${route.model}`;
  if (!hasModelSlot(template)) return 'the OpenCode command template does not take the model from the {model} slot';
  if (!/(^|\s)--pure\b/.test(template) && !(pure && template.includes('{pure}'))) return 'the OpenCode command would not run --pure; plugins could rewrite the bound parameters';
  if (route.variant === undefined) {
    if (launch.effort !== undefined) return `an omission route cannot run with effort ${launch.effort}`;
    return templateEffortConflict(template);
  }
  if (launch.effort !== route.variant) return `the launch effort ${launch.effort ?? 'none'} is not the bound variant ${route.variant}`;
  if (/(^|[\s'"=])--variant\b/.test(template) || template.includes('{effort}') || template.includes('{model}#')) return 'the OpenCode command template sets the variant itself';
  if (!template.includes('{variant}')) return `the OpenCode command template has no {variant} slot, so the bound variant ${route.variant} would not be sent`;
  return undefined;
}

const emptyObject = (v: unknown): boolean => v === undefined || (typeof v === 'object' && v !== null && Object.keys(v).length === 0);

/**
 * Every way OpenCode's resolved configuration (`opencode debug config`) departs from the route: the serving provider's
 * block must equal the generated one exactly (a layer that adds `order`, a `models` fallback list, a base URL or a
 * reasoning option is a conflict, whichever key it uses), `small_model` must be the bound model, any top-level `model`
 * must be the bound one, no agent or mode may name a model, a variant or options, and no plugin may be configured.
 * An allowlist by equality, not a denylist of known keys: OpenCode merges every layer into the launch config.
 */
export function resolvedConfigProblems(resolved: Record<string, unknown>, route: OpenCodeRoute): string[] {
  const out: string[] = [];
  const providers = (resolved['provider'] ?? {}) as Record<string, unknown>;
  const block = providers[route.servingProvider];
  if (canonicalJson(block) !== canonicalJson(route.providerBlock)) out.push(`provider.${route.servingProvider} differs from the bound route (another config layer adds or changes keys)`);
  if (resolved['small_model'] !== route.smallModel) out.push(`small_model is ${String(resolved['small_model'])}, not the bound ${route.smallModel}`);
  if (resolved['model'] !== undefined && resolved['model'] !== route.model) out.push(`model is ${String(resolved['model'])}, not the bound ${route.model}`);
  const agents = (resolved['agent'] ?? {}) as Record<string, Record<string, unknown> | undefined>;
  if (agents['title']?.['disable'] !== true) out.push('the title agent is not disabled; it would send a side request with its own settings');
  for (const section of ['agent', 'mode'] as const) {
    for (const [name, a] of Object.entries((resolved[section] ?? {}) as Record<string, Record<string, unknown>>)) {
      if (!a || typeof a !== 'object') continue;
      if (section === 'agent' && name === 'title' && a['disable'] === true) continue;
      if (a['model'] !== undefined && a['model'] !== route.model) out.push(`${section}.${name}.model is ${String(a['model'])}`);
      if (a['variant'] !== undefined) out.push(`${section}.${name}.variant is ${String(a['variant'])}`);
      if (!emptyObject(a['options'])) out.push(`${section}.${name}.options adds request options`);
      for (const k of Object.keys(a)) if (REASONING_KEY.test(k)) out.push(`${section}.${name}.${k} sets a reasoning option`);
    }
  }
  if (Array.isArray(resolved['plugin']) && resolved['plugin'].length > 0) out.push('a plugin is configured; plugins can rewrite request parameters');
  return out;
}

/** The request-body spellings of an option key: as written, and snake_case (the OpenAI-compatible SDK's `reasoning_effort`). */
const wireKeys = (k: string): string[] => [k, k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)];

/**
 * Every way captured request bodies break the route: each must name the bound model ID with no fallback list, carry
 * the routing object exactly (and none on a local or direct route), and carry the variant's options; an omission
 * route's requests carry no reasoning or effort field at all. The route disables the title agent, so every request is
 * a task request. Used by the capture tests; a worker can apply it to a proxy's log.
 */
export function capturedRequestProblems(bodies: readonly Record<string, unknown>[], route: OpenCodeRoute): string[] {
  const out: string[] = [];
  if (bodies.length === 0) out.push('no request was captured');
  bodies.forEach((b, i) => {
    const at = `request ${i + 1}`;
    if (b['model'] !== route.providerModelId) out.push(`${at} names model ${String(b['model'])}, not ${route.providerModelId}`);
    if (b['models'] !== undefined) out.push(`${at} carries a model fallback list`);
    if (route.directive.route === 'gateway') {
      if (canonicalJson(b['provider']) !== canonicalJson(route.requestOptions['provider'])) out.push(`${at} provider routing is ${canonicalJson(b['provider'])}`);
    } else if (b['provider'] !== undefined) out.push(`${at} carries gateway routing on a ${route.directive.route} route`);
    if (route.variant === undefined) {
      for (const k of Object.keys(b)) if (REASONING_KEY.test(k)) out.push(`${at} sends ${k} on an omission route`);
    } else {
      for (const [k, v] of Object.entries(route.requestOptions)) {
        if (k === 'provider') continue;
        const sent = wireKeys(k).find((w) => b[w] !== undefined);
        if (sent === undefined || canonicalJson(b[sent]) !== canonicalJson(v)) out.push(`${at} ${k} is ${sent === undefined ? 'absent' : canonicalJson(b[sent])}, not ${canonicalJson(v)}`);
      }
    }
  });
  return out;
}

/**
 * OpenCode's resolved configuration in the launch's environment and directory: `opencode debug config --pure`, which
 * starts no session and calls no model. Rejects when it cannot run or prints no JSON object; the caller refuses the
 * launch then (an unverifiable layering is not an enforced route).
 */
export function readResolvedOpenCodeConfig(cwd: string, env: Record<string, string | undefined>, opts: { command?: string; timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.command ?? 'opencode', ['debug', 'config', '--pure'], { cwd, env: { ...env, PWD: cwd }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 30_000);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const start = stdout.indexOf('{');
      try {
        if (code !== 0 || start < 0) throw new Error(`opencode debug config exited ${String(code)}: ${stderr.trim().slice(-300)}`);
        const v = JSON.parse(stdout.slice(start)) as unknown;
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('opencode debug config printed no object');
        resolve(v as Record<string, unknown>);
      } catch (e) {
        reject(e as Error);
      }
    });
  });
}

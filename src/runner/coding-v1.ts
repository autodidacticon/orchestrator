/**
 * The coding-v1 model-equivalence matrix: its role/effort data, the twelve open-weight candidate cells, the explicit
 * alias registry, and the narrow pure lookups the resolver (task 1.3) composes. See
 * openspec/changes/provider-profile-equivalence design §2–§3 and specs/model-selection "Model role matrix",
 * "Same-provider model versions", "Open-weight candidate registry", "Model-aware effort equivalence", and
 * "Partial effort ladders".
 *
 * ROLE PLACEMENT IS A POLICY INFERENCE. Every row below is proposed workload-routing policy inferred from each
 * provider's own role guidance and the Claude families; it is not a benchmark result, not a provider-endorsed
 * equivalence, not a price equivalence, and not a recommendation to replace a stronger model without evaluation.
 * Open weights do not imply free hosted inference or identical licenses. A table row is a candidate, never an ordered
 * fallback list: an OpenCode route binds only an explicitly selected cell or an exact rule.
 *
 * The data was transcribed from the design's catalog snapshot dated 2026-11-28 (CODING_V1_EVIDENCE_DATE). It is
 * versioned: the content behind `coding-v1` must not change; a catalog change or newly released model needs a reviewed
 * revision under a new matrix name. Nothing here reads run state, performs discovery, or is imported by a live
 * selection path; with profile equivalence off, behavior is unchanged.
 */
import {
  RUNNER_AUTHOR,
  contentDigest,
  isRouteModelId,
  servingProviderOf,
  sourceIdentitySchema,
  type EffortControl,
  type EffortLoss,
  type ParseResult,
  type SourceIdentity,
  type TargetCell,
  type UnavailableReason,
  type WorkloadRole,
} from './equivalence.js';
import { EFFORT_LEVELS_ALL, EFFORT_LEVELS_BY_KIND, MODEL_PATTERN, type Effort, type RunnerKind } from './selection.js';

export const CODING_V1 = 'coding-v1' as const;

/** The date the model IDs, weight references, and reasoning metadata were checked against the public catalog. */
export const CODING_V1_EVIDENCE_DATE = '2026-11-28' as const;

/** Where the evidence came from (design "Evidence and Calibration"). Public listing proves neither access nor quality. */
export const CODING_V1_SOURCES = {
  catalog: 'https://openrouter.ai/api/v1/models',
  reasoningControls: 'https://openrouter.ai/docs/guides/best-practices/reasoning-tokens',
  providerRouting: 'https://openrouter.ai/docs/guides/routing/provider-selection',
  openaiModelGuidance: 'https://learn.chatgpt.com/docs/models',
  claudeEffortGuidance: 'https://platform.claude.com/docs/en/build-with-claude/effort',
  opencodeModels: 'https://opencode.ai/docs/models/',
  opencodeGateways: 'https://opencode.ai/docs/providers/#gateways',
} as const;

/** The statement every preview and evidence report repeats about role placement. */
export const CODING_V1_POLICY_NOTE =
  'coding-v1 role placement is proposed routing policy inferred from provider role guidance; it is not measured equivalence, a benchmark result, or a cost equivalence.';

// ---------------------------------------------------------------------------------------------------------------
// Reference cells (design §2 "Proposed model equivalency matrix")

const CLAUDE_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly Effort[];
const CODEX_ULTRA_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const satisfies readonly Effort[];
const CODEX_LUNA_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly Effort[];
/** OpenCode accepts no ultra (selection.ts); the Anthropic cells declare the Claude ladder as variants. */
const OPENCODE_ANTHROPIC_LEVELS = CLAUDE_LEVELS;

/** One role row: the Anthropic, Codex, and OpenCode-using-Anthropic cells. The OpenCode-using-OpenAI cell is never bundled. */
export interface ReferenceRow {
  role: WorkloadRole;
  anthropic: string;
  openai: string;
  opencodeAnthropic: string;
  openaiLevels: readonly Effort[];
}

export const CODING_V1_REFERENCE_ROWS: readonly ReferenceRow[] = [
  { role: 'complex', anthropic: 'claude-opus-5-5', openai: 'gpt-6.2-astra', opencodeAnthropic: 'anthropic/claude-opus-5-5', openaiLevels: CODEX_ULTRA_LEVELS },
  { role: 'general', anthropic: 'claude-sonnet-5-5', openai: 'gpt-6.2-sol', opencodeAnthropic: 'anthropic/claude-sonnet-5-5', openaiLevels: CODEX_ULTRA_LEVELS },
  { role: 'economical', anthropic: 'claude-haiku-5-5', openai: 'gpt-6-luna', opencodeAnthropic: 'anthropic/claude-haiku-5-5', openaiLevels: CODEX_LUNA_LEVELS },
];

function referenceRow(role: WorkloadRole): ReferenceRow {
  const row = CODING_V1_REFERENCE_ROWS.find((r) => r.role === role);
  if (!row) throw new Error(`coding-v1 has no ${role} row`);
  return row;
}

/** The bundled cell id of a role on a runner, e.g. `coding-v1.general.codex`. */
export function referenceCellId(role: WorkloadRole, runner: 'claude-code' | 'codex'): string {
  return `${CODING_V1}.${role}.${runner}`;
}

/** The bundled Claude Code or Codex cell of a role: the default for those routes unless the policy selects another. */
export function referenceTargetCell(role: WorkloadRole, runner: 'claude-code' | 'codex'): TargetCell {
  const row = referenceRow(role);
  return runner === 'claude-code'
    ? { id: referenceCellId(role, runner), role, runner, author: 'anthropic', model: row.anthropic, effortControl: { kind: 'levels', levels: [...CLAUDE_LEVELS] }, evidenceDate: CODING_V1_EVIDENCE_DATE }
    : { id: referenceCellId(role, runner), role, runner, author: 'openai', model: row.openai, effortControl: { kind: 'levels', levels: [...row.openaiLevels] }, evidenceDate: CODING_V1_EVIDENCE_DATE };
}

/**
 * The OpenCode-using-Anthropic cell of a role, for a policy to select on its own endpoint policy. The serving provider
 * is the selector's first segment (`anthropic`); a route through a gateway registers its own cell.
 */
export function opencodeAnthropicTargetCell(role: WorkloadRole, endpointPolicy: string): TargetCell {
  const model = referenceRow(role).opencodeAnthropic;
  return {
    id: `${CODING_V1}.${role}.opencode-anthropic`,
    role,
    runner: 'opencode',
    author: 'anthropic',
    servingProvider: servingProviderOf(model),
    endpointPolicy,
    model,
    effortControl: { kind: 'levels', levels: [...OPENCODE_ANTHROPIC_LEVELS] },
    evidenceDate: CODING_V1_EVIDENCE_DATE,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Open-weight effort classes (design §3 "Open-weight effort matrix")

export const EFFORT_CLASSES = ['A', 'B', 'C', 'D', 'E'] as const;
export type EffortClass = (typeof EFFORT_CLASSES)[number];

export interface EffortClassSpec {
  /** The gateway's reported adjustable levels, intersected at claim time with the endpoint and the worker's variants. */
  control: EffortControl;
  /**
   * Remap candidates an operator may name in an exact rule. They are never applied automatically: each needs a
   * configured rule and `allowLossyEffort: true`, including upward rounding. Class E has none; it binds only through a
   * model-specific `effortAction: omit` rule.
   */
  remapCandidates: Partial<Record<Effort, Effort>>;
}

export const CODING_V1_EFFORT_CLASSES: Readonly<Record<EffortClass, EffortClassSpec>> = {
  A: { control: { kind: 'levels', levels: ['low', 'high', 'max'] }, remapCandidates: { medium: 'high', xhigh: 'max', ultra: 'max' } },
  B: { control: { kind: 'levels', levels: ['low', 'medium', 'high', 'xhigh', 'max'] }, remapCandidates: { ultra: 'max' } },
  C: { control: { kind: 'levels', levels: ['low', 'medium', 'high'] }, remapCandidates: { xhigh: 'high', max: 'high', ultra: 'high' } },
  D: { control: { kind: 'levels', levels: ['low', 'medium'] }, remapCandidates: { high: 'medium', xhigh: 'medium', max: 'medium', ultra: 'medium' } },
  E: { control: { kind: 'unadjustable' }, remapCandidates: {} },
};

// ---------------------------------------------------------------------------------------------------------------
// The twelve open-weight candidates (design §2 "Open-weight candidate cells")

export interface OpenWeightCandidate {
  /** The cell id: the selector's last segment. */
  id: string;
  role: WorkloadRole;
  /** The Claude–Codex pair whose role this candidate is proposed for. */
  referencePair: 'Opus–Astra' | 'Sonnet–Sol' | 'Haiku–Luna';
  name: string;
  /** The canonical model author, from the catalog ID; never the gateway. */
  author: string;
  /** The OpenCode selector through OpenRouter (keep the full selector for OpenCode). */
  selector: string;
  /** The direct OpenRouter API ID: the selector without `openrouter/`. Kept for accounting (task 5.2), never an alias. */
  apiId: string;
  /** The author's weight repository: evidence of identity, not an executable OpenCode ID. */
  weights: string;
  effortClass: EffortClass;
  evidenceDate: typeof CODING_V1_EVIDENCE_DATE;
}

function candidate(id: string, role: WorkloadRole, name: string, author: string, weights: string, effortClass: EffortClass): OpenWeightCandidate {
  const referencePair = role === 'complex' ? 'Opus–Astra' : role === 'general' ? 'Sonnet–Sol' : 'Haiku–Luna';
  const apiId = `${author}/${id}`;
  return { id, role, referencePair, name, author, selector: `openrouter/${apiId}`, apiId, weights, effortClass, evidenceDate: CODING_V1_EVIDENCE_DATE };
}

const HF = 'https://huggingface.co';

export const CODING_V1_OPEN_WEIGHT: readonly OpenWeightCandidate[] = [
  candidate('kimi-k3.1-pro', 'complex', 'Kimi K3.1 Pro', 'moonshotai', `${HF}/moonshotai/Kimi-K3.1-Pro`, 'A'),
  candidate('glm-5.3', 'complex', 'GLM 5.3', 'z-ai', `${HF}/zai-org/GLM-5.3`, 'A'),
  candidate('deepseek-v4-pro-0813', 'complex', 'DeepSeek V4 Pro 0813', 'deepseek', `${HF}/deepseek-ai/DeepSeek-V4-Pro-0813`, 'A'),
  candidate('deepseek-v4.1-flash-1017', 'general', 'DeepSeek V4.1 Flash 1017', 'deepseek', `${HF}/deepseek-ai/DeepSeek-V4.1-Flash-1017`, 'A'),
  candidate('minimax-m3.1-flash', 'general', 'MiniMax M3.1 Flash', 'minimax', `${HF}/MiniMaxAI/MiniMax-M3.1-Flash`, 'B'),
  candidate('qwen3-coder-next', 'general', 'Qwen3 Coder Next', 'qwen', `${HF}/Qwen/Qwen3-Coder-Next`, 'E'),
  candidate('devstral-2512', 'general', 'Devstral 2 123B', 'mistralai', `${HF}/mistralai/Devstral-2-123B-Instruct-2512`, 'E'),
  candidate('gpt-oss-120b', 'general', 'GPT-OSS 120B', 'openai', `${HF}/openai/gpt-oss-120b`, 'C'),
  candidate('glm-5.3-flash', 'economical', 'GLM 5.3 Flash', 'z-ai', `${HF}/zai-org/GLM-5.3-Flash`, 'A'),
  candidate('gpt-oss-20b', 'economical', 'GPT-OSS 20B', 'openai', `${HF}/openai/gpt-oss-20b`, 'C'),
  candidate('qwen3-coder-30b-a3b-instruct', 'economical', 'Qwen3 Coder 30B A3B Instruct', 'qwen', `${HF}/Qwen/Qwen3-Coder-30B-A3B-Instruct`, 'E'),
  candidate('nemotron-3-super-120b-a12b', 'economical', 'Nemotron 3 Super 120B A12B', 'nvidia', `${HF}/nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-FP8`, 'D'),
];

/** The canonical author IDs registered for the open-weight candidates; `openrouter` is never one of them. */
export const CODING_V1_OPEN_WEIGHT_AUTHORS = ['moonshotai', 'z-ai', 'deepseek', 'minimax', 'qwen', 'mistralai', 'openai', 'nvidia'] as const;

export function openWeightCandidate(idOrSelector: string): OpenWeightCandidate | undefined {
  return CODING_V1_OPEN_WEIGHT.find((c) => c.id === idOrSelector || c.selector === idOrSelector);
}

/**
 * An open-weight candidate as a selectable cell on an OpenRouter endpoint policy. Selecting it is the operator's act
 * (`targets[]`); the matrix never selects one. Self-hosted servings register their own cell, model ID, deployment
 * identity, and controls instead: gateway controls do not transfer to a local runtime.
 */
export function openWeightTargetCell(idOrSelector: string, endpointPolicy: string): TargetCell {
  const c = openWeightCandidate(idOrSelector);
  if (!c) throw new Error(`coding-v1 has no open-weight candidate ${idOrSelector}`);
  return {
    id: c.id,
    role: c.role,
    runner: 'opencode',
    author: c.author,
    servingProvider: 'openrouter',
    endpointPolicy,
    model: c.selector,
    effortControl: structuredClone(CODING_V1_EFFORT_CLASSES[c.effortClass].control),
    evidenceDate: c.evidenceDate,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The explicit alias registry (design §2 "Recognize explicit, reviewed aliases")

/**
 * The bundled source identities. Each selector is recognized exactly; nothing is matched by substring, prefix, or
 * family name. The OpenCode-using-Anthropic IDs are harness IDs of the Claude models, not separate sources. No
 * OpenCode ID is registered for an OpenAI Codex model and no Codex ID for GPT-OSS: those need configuration.
 */
export const CODING_V1_ALIASES: readonly SourceIdentity[] = [
  ...CODING_V1_REFERENCE_ROWS.flatMap((r): SourceIdentity[] => {
    const short = r.anthropic.replace(/^claude-/, '').replace(/-5-5$/, '');
    return [
      { alias: r.anthropic, author: 'anthropic', model: r.anthropic, runner: 'claude-code', role: r.role, harnessIds: { opencode: [r.opencodeAnthropic] } },
      { alias: short, author: 'anthropic', model: r.anthropic, runner: 'claude-code', role: r.role, harnessIds: {} },
      { alias: r.openai, author: 'openai', model: r.openai, runner: 'codex', role: r.role, harnessIds: {} },
    ];
  }),
  // The repository's existing Codex default and its siblings, preserved by version on a Codex route.
  { alias: 'gpt-6-astra', author: 'openai', model: 'gpt-6-astra', runner: 'codex', role: 'complex', harnessIds: {} },
  { alias: 'gpt-6-sol', author: 'openai', model: 'gpt-6-sol', runner: 'codex', role: 'general', harnessIds: {} },
  { alias: 'gpt-6.1-sol', author: 'openai', model: 'gpt-6.1-sol', runner: 'codex', role: 'general', harnessIds: {} },
  ...CODING_V1_OPEN_WEIGHT.map((c): SourceIdentity => ({ alias: c.selector, author: c.author, model: c.id, runner: 'opencode', role: c.role, harnessIds: {} })),
];

/** One canonical model with every selector that names it. */
export interface RegisteredModel {
  canonical: string;
  author: string;
  model: string;
  /** The runner that executes it when a task names no runner. */
  runner: RunnerKind;
  role?: WorkloadRole;
  /** Selectors per runner: its aliases under their runner plus registered harness IDs. */
  ids: Record<RunnerKind, string[]>;
}

export interface AliasRegistry {
  models: ReadonlyMap<string, RegisteredModel>;
  /** Selector → canonical model and the runner whose shape it is. */
  selectors: ReadonlyMap<string, { canonical: string; runner: RunnerKind }>;
}

const emptyIds = (): Record<RunnerKind, string[]> => ({ 'claude-code': [], codex: [], opencode: [], agy: [] });

/**
 * The bundled aliases plus a policy's `aliases` additions. An addition may restate a bundled identity or register
 * another harness ID of the same canonical model (for example a configured OpenCode ID for `gpt-6-astra`); it may not
 * give a selector a second meaning or a canonical model another source runner or role. All or nothing.
 */
export function buildAliasRegistry(additions: readonly unknown[] = []): ParseResult<AliasRegistry> {
  const models = new Map<string, RegisteredModel>();
  const selectors = new Map<string, { canonical: string; runner: RunnerKind }>();
  const issues: { path: string; message: string }[] = [];
  const add = (a: SourceIdentity, path: string): void => {
    const canonical = `${a.author}/${a.model}`;
    let m = models.get(canonical);
    if (!m) {
      m = { canonical, author: a.author, model: a.model, runner: a.runner, ids: emptyIds(), ...(a.role ? { role: a.role } : {}) };
      models.set(canonical, m);
    } else {
      if (m.runner !== a.runner) issues.push({ path: `${path}.runner`, message: `${canonical} is registered with source runner ${m.runner}, not ${a.runner}` });
      if (m.role !== a.role) issues.push({ path: `${path}.role`, message: `${canonical} is registered with role ${m.role ?? 'none'}, not ${a.role ?? 'none'}` });
    }
    const named: [string, RunnerKind, string][] = [[a.alias, a.runner, `${path}.alias`]];
    for (const [k, v] of Object.entries(a.harnessIds) as [RunnerKind, string | string[]][]) {
      (Array.isArray(v) ? v : [v]).forEach((id, j) => named.push([id, k, Array.isArray(v) ? `${path}.harnessIds.${k}.${j}` : `${path}.harnessIds.${k}`]));
    }
    for (const [id, runner, p] of named) {
      const prior = selectors.get(id);
      if (prior && (prior.canonical !== canonical || prior.runner !== runner)) {
        issues.push({ path: p, message: `selector ${id} is ambiguous: ${prior.canonical} (${prior.runner}) and ${canonical} (${runner})` });
        continue;
      }
      if (!prior) {
        selectors.set(id, { canonical, runner });
        m.ids[runner].push(id);
      }
    }
  };
  CODING_V1_ALIASES.forEach((a, i) => add(a, `bundled.${i}`));
  additions.forEach((input, i) => {
    const r = sourceIdentitySchema.safeParse(input);
    if (!r.success) for (const e of r.error.issues) issues.push({ path: ['aliases', i, ...e.path].join('.'), message: e.message });
    else add(r.data, `aliases.${i}`);
  });
  return issues.length > 0 ? { ok: false, issues } : { ok: true, value: { models, selectors } };
}

/** A recognized source selector: its canonical model and the runner shape the selector itself has. */
export interface IdentifiedSource {
  selector: string;
  selectorRunner: RunnerKind;
  model: RegisteredModel;
}

/** Exact lookup only; an unknown selector, future suffix, or fine-tune is unidentified (`undefined`). */
export function identifySource(registry: AliasRegistry, selector: string): IdentifiedSource | undefined {
  const hit = registry.selectors.get(selector);
  const model = hit && registry.models.get(hit.canonical);
  return hit && model ? { selector, selectorRunner: hit.runner, model } : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Target model lookup: same-author preservation, then the role cell

/** A worker's execution route. */
export interface Route {
  runner: RunnerKind;
  servingProvider?: string;
  endpointPolicy?: string;
}

const sameRoute = (a: Route, b: Route): boolean => a.runner === b.runner && (a.servingProvider ?? '') === (b.servingProvider ?? '') && (a.endpointPolicy ?? '') === (b.endpointPolicy ?? '');

export type Lookup<T> = { ok: true; value: T } | { ok: false; reason: UnavailableReason; detail: string; candidates?: TargetCell[] };

/**
 * Same-author version preservation (design §5 step 4): the selector as written on its own runner and serving provider,
 * otherwise the one registered ID of the same canonical model on the target runner (and, for OpenCode, the route's
 * serving provider). Never synthesized from another runner's slug; an absent ID leaves the mapping unresolved.
 */
export function sameAuthorModel(source: IdentifiedSource, route: Route): Lookup<string> {
  const { model, selector, selectorRunner } = source;
  const onRoute = (id: string): boolean => (route.runner === 'opencode' ? isRouteModelId(id) && route.servingProvider === servingProviderOf(id) : MODEL_PATTERN.test(id));
  if (selectorRunner === route.runner && onRoute(selector)) return { ok: true, value: selector };
  const ids = model.ids[route.runner].filter(onRoute);
  // On Claude Code and Codex several aliases can name one model (`opus`, `claude-opus-5-5`); prefer the canonical ID.
  const pick = ids.includes(model.model) ? model.model : ids.length === 1 ? ids[0] : undefined;
  if (pick !== undefined) return { ok: true, value: pick };
  const where = route.runner === 'opencode' ? `opencode via ${route.servingProvider ?? '?'}` : route.runner;
  return ids.length > 1
    ? { ok: false, reason: 'ambiguous-cell', detail: `${model.canonical} has several registered ${where} IDs (${ids.join(', ')})` }
    : { ok: false, reason: 'missing-target-metadata', detail: `${model.canonical} has no registered ${where} ID; register one rather than changing its version or family` };
}

/**
 * The role cell for a route. A cell the policy selected for that role and route wins. Claude Code and Codex routes
 * otherwise use coding-v1's bundled cell. An OpenCode route always needs a selected cell: matrix rows are candidates,
 * and several in the worker's inventory are ambiguous rather than ranked by price, order, or recency.
 */
export function roleCell(role: WorkloadRole, route: Route, selected: readonly TargetCell[], inventoryModels?: readonly string[]): Lookup<TargetCell> {
  const chosen = selected.find((c) => c.role === role && sameRoute(c, route));
  if (chosen) return { ok: true, value: chosen };
  if (route.runner === 'claude-code' || route.runner === 'codex') return { ok: true, value: referenceTargetCell(role, route.runner) };
  if (route.runner === 'agy') {
    return { ok: false, reason: 'missing-cell', detail: `coding-v1 defines no bundled ${role} cell for agy` };
  }
  const candidates = [
    ...(route.servingProvider === 'anthropic' && route.endpointPolicy ? [opencodeAnthropicTargetCell(role, route.endpointPolicy)] : []),
    ...(route.servingProvider === 'openrouter' && route.endpointPolicy
      ? CODING_V1_OPEN_WEIGHT.filter((c) => c.role === role).map((c) => openWeightTargetCell(c.id, route.endpointPolicy as string))
      : []),
  ];
  const offered = inventoryModels ? candidates.filter((c) => inventoryModels.includes(c.model)) : candidates;
  return offered.length > 1
    ? { ok: false, reason: 'ambiguous-cell', detail: `${offered.length} ${role} candidates (${offered.map((c) => c.id).join(', ')}) and no selected cell or exact rule`, candidates: offered }
    : { ok: false, reason: 'missing-cell', detail: `no ${role} cell is selected for opencode via ${route.servingProvider ?? '?'}/${route.endpointPolicy ?? '?'}`, candidates: offered };
}

/** A rule already matched by the resolver's precedence (task 1.3): exact rules precede role cells. */
export interface MatchedRule {
  id: string;
  target: { runner: RunnerKind; author: string; model: string; servingProvider?: string; endpointPolicy?: string };
}

export interface TargetModel {
  author: string;
  model: string;
  /** How it was chosen. */
  via: 'rule' | 'same-author' | 'role-cell';
  ruleId?: string;
  cell?: TargetCell;
}

/**
 * The target model of a recognized source on a route: an exact rule, else same-author preservation, else the role
 * cell. A role cell by the source's own author with a different model is a family change (for example GPT-6.2 Sol to
 * GPT-OSS, or GPT-OSS to a Codex cell) and needs an exact rule. A shared gateway is never shared authorship.
 */
export function targetModel(source: IdentifiedSource, route: Route, selected: readonly TargetCell[], opts: { rule?: MatchedRule; inventoryModels?: readonly string[] } = {}): Lookup<TargetModel> {
  if (opts.rule) return { ok: true, value: { author: opts.rule.target.author, model: opts.rule.target.model, via: 'rule', ruleId: opts.rule.id } };
  const author = source.model.author;
  const routeAuthor = route.runner === 'opencode' ? undefined : RUNNER_AUTHOR[route.runner];
  const same = sameAuthorModel(source, route);
  // On an OpenCode route a preserved ID binds only if the worker can execute it; a gateway serving other authors does
  // not make the source's model available, so fall through to that route's selected cell.
  const executable = !same.ok || route.runner !== 'opencode' || !opts.inventoryModels || opts.inventoryModels.includes(same.value);
  if (same.ok && executable) return { ok: true, value: { author, model: same.value, via: 'same-author' } };
  if (routeAuthor === author && !same.ok) return same;
  const role = source.model.role;
  if (!role) return { ok: false, reason: 'unknown-source', detail: `${source.model.canonical} has no registered role` };
  const cell = roleCell(role, route, selected, opts.inventoryModels);
  if (!cell.ok) return cell;
  if (cell.value.author === author)
    return { ok: false, reason: 'missing-target-metadata', detail: `${source.model.canonical} to ${cell.value.model} changes ${author} model family; it needs an exact rule` };
  return { ok: true, value: { author: cell.value.author, model: cell.value.model, via: 'role-cell', cell: cell.value } };
}

// ---------------------------------------------------------------------------------------------------------------
// Effort mapping (design §3)

/** The bundled rule id of coding-v1's ultra → max loss on the reference cells. */
export const CODING_V1_ULTRA_TO_MAX_RULE = `${CODING_V1}.ultra-to-max` as const;

/**
 * Whether the bundled ultra → max rule covers a target: the Claude 5.5, GPT-6 Luna, and OpenCode-Anthropic reference
 * cells (and other Anthropic/OpenAI models without ultra). Open-weight cells, GPT-OSS included, need a configured
 * rule: the open-weight table lists ultra → max as an explicit candidate, never automatic.
 */
export function bundledUltraToMaxApplies(target: { author: string; model: string }): boolean {
  return (target.author === 'anthropic' || target.author === 'openai') && openWeightCandidate(target.model) === undefined;
}

export interface EffortTarget {
  runner: RunnerKind;
  author: string;
  model: string;
  effortControl: EffortControl;
}

export type EffortMapping =
  | { ok: true; effective: Effort | null; action: 'preserve' | 'remap' | 'omit'; loss: EffortLoss | null; ruleId?: string }
  | { ok: false; reason: Extract<UnavailableReason, 'unsupported-effort' | 'lossy-effort-disallowed' | 'omission-unsupported'>; detail: string };

const rank = (e: Effort): number => EFFORT_LEVELS_ALL.indexOf(e);

/**
 * Map a requested effort onto a target. Matching levels are preserved. Every other outcome needs a named rule and
 * `allowLossyEffort`: an exact rule's remap (up or down) or omission, or the bundled ultra → max rule on the reference
 * cells. The flag never invents a mapping, a missing level never becomes a default, and toggles or budgets are not
 * levels without an adapter mapping. Omission also needs a client that negotiated it.
 */
export function mapEffort(
  requested: Effort,
  target: EffortTarget,
  opts: { allowLossyEffort: boolean; rule?: { id: string; effort?: Effort; effortAction?: 'set' | 'omit' }; omissionSupported?: boolean },
): EffortMapping {
  const control = target.effortControl;
  const accepts = (e: Effort): boolean => (EFFORT_LEVELS_BY_KIND[target.runner] as readonly string[]).includes(e) && control.kind === 'levels' && control.levels.includes(e);
  const lossy = (effective: Effort, ruleId: string): EffortMapping =>
    opts.allowLossyEffort
      ? { ok: true, effective, action: 'remap', ruleId, loss: { requested, effective, direction: rank(effective) > rank(requested) ? 'up' : 'down' } }
      : { ok: false, reason: 'lossy-effort-disallowed', detail: `${requested} → ${effective} on ${target.model} (rule ${ruleId}) needs allowLossyEffort` };
  const rule = opts.rule;
  if (rule?.effortAction === 'omit') {
    if (target.runner !== 'opencode' || control.kind !== 'unadjustable')
      return { ok: false, reason: 'unsupported-effort', detail: `rule ${rule.id} omits effort, but ${target.model} on ${target.runner} has ${control.kind} control` };
    if (!opts.allowLossyEffort) return { ok: false, reason: 'lossy-effort-disallowed', detail: `omitting ${requested} on ${target.model} (rule ${rule.id}) needs allowLossyEffort` };
    if (!opts.omissionSupported) return { ok: false, reason: 'omission-unsupported', detail: `the worker did not negotiate effort omission for ${target.model}` };
    return { ok: true, effective: null, action: 'omit', ruleId: rule.id, loss: { requested, effective: null, direction: 'omitted' } };
  }
  if (rule?.effort !== undefined && rule.effort !== requested) {
    if (!accepts(rule.effort)) return { ok: false, reason: 'unsupported-effort', detail: `rule ${rule.id} maps to ${rule.effort}, which ${target.model} does not declare` };
    return lossy(rule.effort, rule.id);
  }
  if (accepts(requested)) return { ok: true, effective: requested, action: 'preserve', loss: null, ...(rule ? { ruleId: rule.id } : {}) };
  if (control.kind !== 'levels')
    return {
      ok: false,
      reason: 'unsupported-effort',
      detail:
        control.kind === 'unadjustable'
          ? `${target.model} has no adjustable effort; ${requested} binds only through an exact omission rule`
          : `${target.model} exposes a reasoning ${control.kind}, not named levels; it needs an adapter mapping`,
    };
  if (requested === 'ultra' && bundledUltraToMaxApplies(target) && accepts('max')) return lossy('max', CODING_V1_ULTRA_TO_MAX_RULE);
  const candidateRemap = openWeightCandidate(target.model);
  const hint = candidateRemap ? CODING_V1_EFFORT_CLASSES[candidateRemap.effortClass].remapCandidates[requested] : undefined;
  return {
    ok: false,
    reason: 'unsupported-effort',
    detail: `${target.model} declares no ${requested} level (${control.levels.join(', ')})${hint ? `; an exact ${requested} → ${hint} rule with allowLossyEffort could bind it` : ''}`,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The versioned content

/** Everything coding-v1 bundles, as plain data. Its digest is pinned by a test: the content behind the name never drifts. */
export function codingV1Matrix(): {
  revision: typeof CODING_V1;
  evidenceDate: string;
  note: string;
  sources: typeof CODING_V1_SOURCES;
  referenceRows: readonly ReferenceRow[];
  claudeLevels: readonly Effort[];
  opencodeAnthropicLevels: readonly Effort[];
  effortClasses: Readonly<Record<EffortClass, EffortClassSpec>>;
  openWeight: readonly OpenWeightCandidate[];
  aliases: readonly SourceIdentity[];
  ultraToMaxRule: string;
} {
  return {
    revision: CODING_V1,
    evidenceDate: CODING_V1_EVIDENCE_DATE,
    note: CODING_V1_POLICY_NOTE,
    sources: CODING_V1_SOURCES,
    referenceRows: CODING_V1_REFERENCE_ROWS,
    claudeLevels: CLAUDE_LEVELS,
    opencodeAnthropicLevels: OPENCODE_ANTHROPIC_LEVELS,
    effortClasses: CODING_V1_EFFORT_CLASSES,
    openWeight: CODING_V1_OPEN_WEIGHT,
    aliases: CODING_V1_ALIASES,
    ultraToMaxRule: CODING_V1_ULTRA_TO_MAX_RULE,
  };
}

export function codingV1Digest(): string {
  return contentDigest(codingV1Matrix());
}

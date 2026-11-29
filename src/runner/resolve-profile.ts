/**
 * The pure, mode-aware profile resolver (task 1.3): for one task and one worker, the existing exact selection or a
 * translated execution profile under `runner.profileEquivalence`. See openspec/changes/provider-profile-equivalence
 * design §1, §3 and §5, and specs/model-selection "Pull mode translates explicit profiles", "Spawn and mixed preserve
 * requested profiles", "Portable source profile capture", and "Mapping failures do not consume work".
 *
 * Everything here is a function of its arguments: no store, clock, randomness, discovery, or process. Preview (2.3)
 * and the claim's transactional recheck (3.x) are meant to call the same `resolveProfile`. Nothing in the claim,
 * admission, or spawn paths calls it yet, so with the default policy (mode off) behavior is unchanged; only
 * `exactSelection`, the existing selection rule lifted out of the orchestrator, is live.
 *
 * Resolution order:
 * 1. Gate. Policy off, run mode spawn or mixed, or a `profilePolicy: exact` task keeps the existing selection for a
 *    worker of that runner (or no worker); any other worker is refused (`mode-not-pull`, `exact-policy`).
 * 2. Capture the portable source from the task's raw selectors before any kind fallback: identify the model through
 *    the explicit registry; with no runner selector, the selector's registered runner is the source runner; an explicit
 *    effort stays as written (ultra stays ultra); missing model or effort come from the source kind's leaves, and an
 *    unconfirmed leaf leaves the source unresolved (`missing-source-default`) for every worker.
 * 3. A legacy worker, or a negotiating worker on the source runner that lists the source model, gets the exact source
 *    selection with the kind's existing effort fallback. Unknown or contradictory sources stop here for other workers.
 * 4. Otherwise, per route the worker's inventory offers: the most specific exact rule, else same-author preservation,
 *    else the role cell (`targetModel`); then the run's allowed targets, inventory membership, and the effort mapping
 *    against the cell's controls intersected with the inventory entry's. Several equally preferred routes that bind
 *    different profiles are ambiguous.
 * An OpenCode entry, exact or translated, must also satisfy its endpoint policy (task 2.5, `endpoint-policy.ts`): the
 * pinned policy digest, the adapter's declared enforcement, required tool/reasoning controls, and on a local route the
 * reviewed deployment identity; otherwise that route is `route-policy` and never silently replaced.
 */
import {
  CODING_V1_EFFORT_CLASSES,
  buildAliasRegistry,
  identifySource,
  mapEffort,
  openWeightCandidate,
  opencodeAnthropicTargetCell,
  referenceTargetCell,
  targetModel,
  CODING_V1_REFERENCE_ROWS,
  type AliasRegistry,
  type IdentifiedSource,
  type MatchedRule,
  type Route,
  type TargetModel,
} from './coding-v1.js';
import {
  contentDigest,
  isRouteModelId,
  servingProviderOf,
  type EffectiveProfile,
  type EffortControl,
  type EquivalenceRule,
  type ExactBasis,
  type ExecutionProfile,
  type InventoryEntry,
  type ProfileEquivalencePolicy,
  type ResolutionResult,
  type SourceProfile,
  type TargetCell,
  type TranslationWarning,
  type UnavailableReason,
} from './equivalence.js';
import { checkRouteEligibility } from './endpoint-policy.js';
import { EFFORT_FALLBACK, isEffort, isEffortFor, isModelNameFor, isRunnerKind, MODEL_PATTERN, type Effort, type RunnerKind, type Selection } from './selection.js';

/** The run's execution mode (the store's `RunnerMode`, restated to keep this module free of state imports). */
export type RunMode = 'spawn' | 'pull' | 'mixed';

/** A task's selectors as its effective payload carries them; values of the wrong shape count as absent. */
export interface TaskSelectors {
  runner?: unknown;
  model?: unknown;
  effort?: unknown;
  /** `exact` prohibits translation in every mode (design "Risks"; validation is task 2.2). */
  profilePolicy?: unknown;
}

/** One runner kind's model and effort leaves. */
export interface KindDefault {
  model: string;
  effort: Effort;
}

/**
 * A kind's leaves and whether each is confirmed: set by the operator (argument or file), or the profile hold is off.
 * The caller computes confirmation exactly as the profile hold does; a leaf on its built-in default under the hold is
 * unconfirmed and leaves a portable source unresolved.
 */
export interface SourceDefault extends KindDefault {
  modelConfirmed: boolean;
  effortConfirmed: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// The existing exact selection

/** A selection and whether its model and effort came from the task. See specs/model-selection "Profile sources of a task". */
export interface ExactSelection {
  selection: Selection;
  modelFromTask: boolean;
  effortFromTask: boolean;
}

/** The kind's effort for a requested level: kept when supported, else the kind's fallback, else the kind's default. */
function kindEffort(runner: RunnerKind, requested: Effort, fallbackDefault: Effort): { effort: Effort; fits: boolean; fallsBack: boolean } {
  const fallback = EFFORT_FALLBACK[runner]?.[requested];
  const fits = isEffortFor(runner, requested);
  const fallsBack = !fits && fallback !== undefined && isEffortFor(runner, fallback);
  return { effort: fits ? requested : fallsBack ? (fallback as Effort) : fallbackDefault, fits, fallsBack };
}

/**
 * The existing selection rule, unchanged: the task's runner selector over the run kind, then its model and effort
 * selectors over that kind's own leaves. A model of another kind's shape is not bound and the kind's default applies;
 * an effort the kind lacks takes the kind's fallback (claude-code and opencode `ultra -> max`) and records
 * `effortRequested`. The orchestrator's `selectionFor` delegates here. See specs/model-selection.
 */
export function exactSelection(task: TaskSelectors, kind: RunnerKind, defaults: Readonly<Record<RunnerKind, KindDefault>>): ExactSelection {
  const runner: RunnerKind = isRunnerKind(task.runner) ? task.runner : kind;
  const d = defaults[runner];
  const asked = isEffort(task.effort);
  const requested: Effort = asked ? (task.effort as Effort) : d.effort;
  const { effort, fits, fallsBack } = kindEffort(runner, requested, d.effort);
  const modelFromTask = isModelNameFor(runner, task.model);
  return {
    selection: { runner, model: modelFromTask ? (task.model as string) : d.model, effort, ...(effort !== requested ? { effortRequested: requested } : {}) },
    modelFromTask,
    effortFromTask: asked && (fits || fallsBack),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Portable source capture (design §5 step 1)

export type ProfileKey = 'model' | 'effort';

/** The issue's request as the portable source, captured before any destination-kind default or effort fallback. */
export interface CapturedSource {
  runner: RunnerKind;
  model: string;
  /** As requested or from the source kind's leaf; never lowered by a kind fallback. */
  effort: Effort;
  requested: { runner?: RunnerKind; model?: string; effort?: Effort };
  sources: { runner: 'task' | 'registry' | 'run-kind'; model: 'task' | 'default'; effort: 'task' | 'default' };
  /** Keys that came from an unconfirmed source-kind leaf. */
  missing: ProfileKey[];
  identity?: IdentifiedSource;
  /** Why the source cannot be translated; a worker on its runner still gets the exact selection. */
  unresolved?: { reason: Extract<UnavailableReason, 'unknown-source' | 'contradictory-source'>; detail: string };
}

/** A selector of a safe model shape: a flat name or a nested route ID (task 1.4 extends the graph check to the latter). */
function modelSelector(v: unknown): string | undefined {
  return typeof v === 'string' && (MODEL_PATTERN.test(v) || isRouteModelId(v)) ? v : undefined;
}

/**
 * Capture the source profile. The model is identified only by exact registry lookup. With no runner selector the
 * selector's registered runner supplies the source runner (a Codex model on a Claude Code run is a Codex source); an
 * explicit runner the selector does not belong to is contradictory. Missing keys come from the source kind's leaves.
 */
export function captureSource(task: TaskSelectors, runKind: RunnerKind, defaults: Readonly<Record<RunnerKind, SourceDefault>>, registry: AliasRegistry): CapturedSource {
  const explicit = isRunnerKind(task.runner) ? task.runner : undefined;
  const reqModel = modelSelector(task.model);
  const reqEffort = isEffort(task.effort) ? task.effort : undefined;
  const asked = reqModel === undefined ? undefined : identifySource(registry, reqModel);
  const runner: RunnerKind = explicit ?? asked?.selectorRunner ?? runKind;
  const d = defaults[runner];
  let unresolved: CapturedSource['unresolved'];
  let model: string;
  let modelSource: 'task' | 'default';
  let identity: IdentifiedSource | undefined;
  if (reqModel !== undefined && asked) {
    identity = asked;
    model = reqModel;
    modelSource = 'task';
    if (explicit !== undefined && explicit !== asked.selectorRunner)
      unresolved = { reason: 'contradictory-source', detail: `runner ${explicit} contradicts ${reqModel}, a registered ${asked.selectorRunner} selector of ${asked.model.canonical}` };
  } else if (reqModel !== undefined) {
    // An unregistered model keeps the live rule: bound when it has the runner's shape (task 1.4 widens it), else the kind's default.
    const bound = isModelNameFor(runner, reqModel);
    model = bound ? reqModel : d.model;
    modelSource = bound ? 'task' : 'default';
    unresolved = { reason: 'unknown-source', detail: `${reqModel} has no registered identity; configure an alias or exact rule rather than inferring one` };
  } else {
    model = d.model;
    modelSource = 'default';
    identity = identifySource(registry, model);
    if (!identity) unresolved = { reason: 'unknown-source', detail: `the ${runner} default model ${model} has no registered identity` };
    else if (identity.selectorRunner !== runner) unresolved = { reason: 'contradictory-source', detail: `the ${runner} default model ${model} is a registered ${identity.selectorRunner} selector` };
  }
  const effort = reqEffort ?? d.effort;
  const effortSource = reqEffort !== undefined ? 'task' : 'default';
  const missing: ProfileKey[] = [];
  if (modelSource === 'default' && !d.modelConfirmed) missing.push('model');
  if (effortSource === 'default' && !d.effortConfirmed) missing.push('effort');
  return {
    runner,
    model,
    effort,
    requested: { ...(explicit ? { runner: explicit } : {}), ...(reqModel !== undefined ? { model: reqModel } : {}), ...(reqEffort ? { effort: reqEffort } : {}) },
    sources: { runner: explicit ? 'task' : asked ? 'registry' : 'run-kind', model: modelSource, effort: effortSource },
    missing,
    ...(identity ? { identity } : {}),
    ...(unresolved ? { unresolved } : {}),
  };
}

/** The captured source as a SourceProfile, when it has a registered identity. */
function sourceProfileOf(cap: CapturedSource): SourceProfile | undefined {
  if (!cap.identity || cap.unresolved) return undefined;
  const m = cap.identity.model;
  return {
    runner: cap.runner,
    author: m.author,
    model: cap.model,
    ...(cap.runner === 'opencode' ? { servingProvider: servingProviderOf(cap.model) } : {}),
    effort: cap.effort,
    ...(m.role ? { role: m.role } : {}),
    requested: cap.requested,
  };
}

/** The exact selection of a captured source: its runner and model, effort through the kind's existing fallback. */
function sourceSelection(cap: CapturedSource, defaults: Readonly<Record<RunnerKind, KindDefault>>): Selection {
  const { effort } = kindEffort(cap.runner, cap.effort, defaults[cap.runner].effort);
  return { runner: cap.runner, model: cap.model, effort, ...(effort !== cap.effort ? { effortRequested: cap.effort } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------
// The resolver

export interface ProfileResolutionInput {
  /** The run's mode in force. */
  mode: RunMode;
  /** The resolved policy and its digest (2.1's `policyDigestOf`). */
  policy: ProfileEquivalencePolicy;
  policyDigest: string;
  /** The bundled matrix content digest (2.1's `matrixDigestOf`). */
  matrixDigest: string;
  task: TaskSelectors;
  /** The run kind in force: the runner of a task with no runner selector and no registered model. */
  runKind: RunnerKind;
  defaults: Readonly<Record<RunnerKind, SourceDefault>>;
  /** The negotiating worker's validated execution profile; absent for a legacy worker (or a spawn). */
  worker?: ExecutionProfile;
  /** The registry of bundled plus policy aliases; built from `policy.aliases` when absent. */
  registry?: AliasRegistry;
  /** A stable identity for the binding (the launch id); it seeds the warning id. */
  bindingKey?: string;
}

const unavailable = (reason: UnavailableReason, detail: string, alternatives: EffectiveProfile[] = []): ResolutionResult => ({ outcome: 'unavailable', reason, detail, alternatives });

/**
 * Resolve one task's profile for one worker. Pure and deterministic: the same input gives a deep-equal result, and no
 * input is modified. The worker's runner filter, access mode, and authentication are the caller's checks.
 */
export function resolveProfile(input: ProfileResolutionInput): ResolutionResult {
  const { policy, task, runKind, defaults, worker } = input;
  const legacy = exactSelection(task, runKind, defaults).selection;

  // 1. Gate: no translation outside pull-equivalent pull mode or for an exact task.
  const gate: ExactBasis | undefined = policy.mode === 'off' ? 'equivalence-off' : input.mode === 'spawn' ? 'spawn' : input.mode === 'mixed' ? 'mixed' : task.profilePolicy === 'exact' ? 'exact-policy' : undefined;
  if (gate !== undefined) {
    if (!worker || worker.runner === legacy.runner) return { outcome: 'exact', basis: gate, selection: legacy };
    if (gate === 'exact-policy') return unavailable('exact-policy', `the task is profilePolicy: exact on ${legacy.runner}; a ${worker.runner} worker cannot translate it`);
    const why = gate === 'equivalence-off' ? 'profile equivalence is off' : `translation to another provider requires pull mode; this run is in ${input.mode} mode`;
    return unavailable('mode-not-pull', `${why}; the task runs ${legacy.runner}, not ${worker.runner}`);
  }

  // 2. Capture the portable source.
  let registry = input.registry;
  if (!registry) {
    const r = buildAliasRegistry(policy.aliases);
    if (!r.ok) return unavailable('unknown-source', `the policy's aliases do not form a registry: ${r.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`);
    registry = r.value;
  }
  const cap = captureSource(task, runKind, defaults, registry);
  if (cap.missing.length > 0)
    return unavailable('missing-source-default', `the ${cap.runner} ${cap.missing.join(' and ')} ${cap.missing.length > 1 ? 'are' : 'is'} unconfirmed built-in defaults; confirm the source profile before any worker claims it`);
  const source = sourceProfileOf(cap);
  const pinned = sourceSelection(cap, defaults);

  // 3. Exact: a legacy worker, or a negotiating worker on the source runner that lists the source model.
  if (!worker) return { outcome: 'exact', basis: 'legacy-worker', selection: pinned, ...(source ? { source } : {}) };
  if (worker.runner === cap.runner) {
    // The worker lists the model as written or, on Claude Code and Codex, under another registered alias of it (`haiku`
    // and `claude-haiku-5-5`). An OpenCode ID names its serving route, so only the exact selector matches there.
    const same = cap.identity && !cap.unresolved && cap.runner !== 'opencode' ? cap.identity.model.ids[cap.runner] : [];
    const entry = worker.inventory.find((e) => e.model === pinned.model) ?? worker.inventory.find((e) => same.includes(e.model));
    if (entry) {
      // A negotiated claim's selected entry satisfies the allowed-target policy, exact or not (pull-runner "Negotiated claim execution profile").
      const allowed = input.policy.allowedTargets.some((t) => routeKey(routeOf(t)) === routeKey(routeOf(entry)) && t.provider === entry.author);
      if (!allowed) return unavailable('disallowed-target', `${routeName(routeOf(entry))}: ${entry.author} is not an allowed target of this run`);
      // An exact OpenCode binding still runs on its endpoint policy, so the route must be enforceable (task 2.5).
      const reviewed = policy.targets.find((c) => routeKey(routeOf(c)) === routeKey(routeOf(entry)) && c.model === entry.model)?.deployment;
      const routeOk = checkRouteEligibility(entry, policy.endpointPolicies, reviewed ? { deployment: reviewed } : {});
      if (!routeOk.ok) return unavailable('route-policy', `${routeName(routeOf(entry))}: ${routeOk.detail}`);
      const supported = entry.effortControl.kind === 'levels' && entry.effortControl.levels.includes(pinned.effort);
      if (supported) return { outcome: 'exact', basis: 'matching-worker', selection: pinned, ...(source ? { source } : {}) };
      // An unsupported level falls through to translation, where an exact same-model remap or omission rule may bind it.
      if (cap.unresolved || !source) return unavailable('unsupported-effort', `the worker lists ${pinned.model} without the ${pinned.effort} level`);
    }
  }
  if (cap.unresolved || !source || !cap.identity) return unavailable(cap.unresolved?.reason ?? 'unknown-source', cap.unresolved?.detail ?? `${cap.model} has no registered identity`);

  // 4. Translate per route.
  return translate(input, registry, cap, cap.identity, source, worker);
}

/** A candidate binding on one route, with its precedence: an exact rule, then same-author, then a role cell. */
interface Binding {
  rank: number;
  effective: EffectiveProfile;
  ruleId: string;
  effortRuleId?: string;
  loss: TranslationWarning['effortLoss'];
}

const RANK: Record<TargetModel['via'], number> = { rule: 0, 'same-author': 1, 'role-cell': 2 };

const routeOf = (e: { runner: RunnerKind; servingProvider?: string; endpointPolicy?: string }): Route => ({
  runner: e.runner,
  ...(e.servingProvider !== undefined ? { servingProvider: e.servingProvider } : {}),
  ...(e.endpointPolicy !== undefined ? { endpointPolicy: e.endpointPolicy } : {}),
});
const routeKey = (r: Route): string => `${r.runner}|${r.servingProvider ?? ''}|${r.endpointPolicy ?? ''}`;
const routeName = (r: Route): string => (r.runner === 'opencode' ? `opencode via ${r.servingProvider ?? '?'}/${r.endpointPolicy ?? '?'}` : r.runner);

/**
 * The most specific exact rule for this source on this route: runner and effort both set, then effort, then runner,
 * then model only. A rule's source model matches by canonical identity, so an alias and its canonical ID are one source.
 */
export function matchRule(
  rules: readonly EquivalenceRule[],
  cap: CapturedSource,
  identity: IdentifiedSource,
  route: Route,
  registry: AliasRegistry,
): { ok: true; rule?: EquivalenceRule } | { ok: false; ids: string[] } {
  let best: { rules: EquivalenceRule[]; score: number } | undefined;
  for (const r of rules) {
    if (routeKey(routeOf(r.target)) !== routeKey(route)) continue;
    const canonical = identifySource(registry, r.source.model)?.model.canonical;
    if (canonical !== identity.model.canonical && r.source.model !== cap.model) continue;
    if (r.source.runner !== undefined && r.source.runner !== cap.runner) continue;
    if (r.source.effort !== undefined && r.source.effort !== cap.effort) continue;
    const score = (r.source.effort !== undefined ? 2 : 0) + (r.source.runner !== undefined ? 1 : 0);
    if (!best || score > best.score) best = { rules: [r], score };
    else if (score === best.score) best.rules.push(r);
  }
  // Two equally specific rules (for example one naming `sonnet`, one `claude-sonnet-5-5`) are ambiguous, never first-wins.
  if (best && best.rules.length > 1) return { ok: false, ids: best.rules.map((r) => r.id) };
  return { ok: true, ...(best ? { rule: best.rules[0] } : {}) };
}

/** The controls the matrix or policy declares for a target model on a route, before the worker's inventory narrows them. */
function declaredControl(policy: ProfileEquivalencePolicy, route: Route, model: string, cell?: TargetCell): EffortControl | undefined {
  if (cell?.effortControl) return cell.effortControl;
  const selected = policy.targets.find((c) => routeKey(routeOf(c)) === routeKey(route) && c.model === model);
  if (selected?.effortControl) return selected.effortControl;
  if (route.runner !== 'opencode') {
    const row = CODING_V1_REFERENCE_ROWS.find((r) => (route.runner === 'codex' ? r.openai : r.anthropic) === model);
    return row ? referenceTargetCell(row.role, route.runner).effortControl : undefined;
  }
  // Gateway controls belong to the gateway route; a local serving declares its own.
  if (route.servingProvider === 'openrouter') {
    const c = openWeightCandidate(model);
    if (c && c.selector === model) return CODING_V1_EFFORT_CLASSES[c.effortClass].control;
  }
  if (route.servingProvider === 'anthropic' && route.endpointPolicy) {
    const row = CODING_V1_REFERENCE_ROWS.find((r) => r.opencodeAnthropic === model);
    return row ? opencodeAnthropicTargetCell(row.role, route.endpointPolicy).effortControl : undefined;
  }
  return undefined;
}

/** Declared controls intersected with the worker's: common levels, else the more restrictive non-level control. */
export function intersectControl(declared: EffortControl | undefined, worker: EffortControl): EffortControl {
  if (!declared) return worker;
  if (declared.kind === 'levels' && worker.kind === 'levels') return { kind: 'levels', levels: declared.levels.filter((l) => worker.levels.includes(l)) };
  if (declared.kind === 'unadjustable' || worker.kind === 'unadjustable') return { kind: 'unadjustable' };
  return declared.kind === 'levels' ? worker : declared;
}

/** Candidate cells as alternatives for preview: the source effort where the cell declares it, else none. */
function alternativesOf(cells: readonly TargetCell[] | undefined, effort: Effort): EffectiveProfile[] {
  return (cells ?? []).map((c) => {
    const levels = c.effortControl?.kind === 'levels' ? c.effortControl.levels : [];
    const unadjustable = c.effortControl?.kind === 'unadjustable';
    return {
      runner: c.runner,
      author: c.author,
      model: c.model,
      ...(c.servingProvider !== undefined ? { servingProvider: c.servingProvider } : {}),
      ...(c.endpointPolicy !== undefined ? { endpointPolicy: c.endpointPolicy } : {}),
      effort: levels.includes(effort) ? effort : null,
      effortControl: unadjustable ? 'unadjustable' : 'controlled',
      effortAction: unadjustable ? 'omit' : 'preserve',
    };
  });
}

type RouteOutcome =
  | { ok: true; binding: Binding }
  | { ok: false; reason: UnavailableReason; detail: string; alternatives: EffectiveProfile[]; /** A local-only route chose a target and could not bind it. */ localOnlyTarget?: true };

/**
 * A route's outcome. Once a local-only route has chosen a target, any failure to bind it is marked so `translate`
 * never substitutes a cloud route for it (specs/model-selection "Self-hosted model identity").
 */
function resolveRoute(input: ProfileResolutionInput, registry: AliasRegistry, cap: CapturedSource, identity: IdentifiedSource, worker: ExecutionProfile, route: Route, entries: readonly InventoryEntry[]): RouteOutcome {
  const o = resolveRouteTarget(input, registry, cap, identity, worker, route, entries);
  if (o.ok || !o.targeted) return o.ok ? o : { ok: false, reason: o.reason, detail: o.detail, alternatives: o.alternatives };
  const localOnly = route.endpointPolicy !== undefined && input.policy.endpointPolicies.some((p) => p.id === route.endpointPolicy && p.localOnly);
  return { ok: false, reason: o.reason, detail: localOnly ? `${o.detail} (local-only target; no cloud route is substituted)` : o.detail, alternatives: o.alternatives, ...(localOnly ? { localOnlyTarget: true as const } : {}) };
}

function resolveRouteTarget(
  input: ProfileResolutionInput,
  registry: AliasRegistry,
  cap: CapturedSource,
  identity: IdentifiedSource,
  worker: ExecutionProfile,
  route: Route,
  entries: readonly InventoryEntry[],
): { ok: true; binding: Binding } | { ok: false; reason: UnavailableReason; detail: string; alternatives: EffectiveProfile[]; targeted?: true } {
  const { policy } = input;
  const where = routeName(route);
  const allowedAuthors = new Set(policy.allowedTargets.filter((t) => routeKey(routeOf(t)) === routeKey(route)).map((t) => t.provider));
  if (allowedAuthors.size === 0) return { ok: false, reason: 'disallowed-target', detail: `${where} is not an allowed target of this run`, alternatives: [] };
  // A gateway serving several authors authorizes only the allowed ones; the others are not executable here.
  const inventoryModels = entries.filter((e) => allowedAuthors.has(e.author)).map((e) => e.model);
  const ruled = matchRule(policy.rules, cap, identity, route, registry);
  if (!ruled.ok) return { ok: false, reason: 'ambiguous-cell', detail: `${where}: rules ${ruled.ids.join(', ')} match this source equally specifically`, alternatives: [] };
  const rule = ruled.rule;
  const matched: MatchedRule | undefined = rule && { id: rule.id, target: rule.target };
  const tm = targetModel(identity, route, policy.targets, { ...(matched ? { rule: matched } : {}), inventoryModels });
  if (!tm.ok) return { ok: false, reason: tm.reason, detail: `${where}: ${tm.detail}`, alternatives: alternativesOf(tm.candidates, cap.effort) };
  const t = tm.value;
  if (!allowedAuthors.has(t.author)) return { ok: false, reason: 'disallowed-target', detail: `${where}: ${t.author} is not an allowed author on this route`, alternatives: [], targeted: true };
  const entry = entries.find((e) => e.model === t.model);
  if (!entry) return { ok: false, reason: 'missing-target-metadata', detail: `${where}: the worker does not list ${t.model} and its variants`, alternatives: alternativesOf(t.cell ? [t.cell] : [], cap.effort), targeted: true };
  if (entry.author !== t.author) return { ok: false, reason: 'incompatible-execution', detail: `${where}: the worker lists ${t.model} as ${entry.author}'s, not ${t.author}'s`, alternatives: [], targeted: true };
  // The route's endpoint policy: pinned digest, adapter enforcement, required controls, and the reviewed deployment (task 2.5).
  const reviewed = t.cell?.deployment ?? (t.via === 'rule' ? rule?.target.deployment : undefined) ?? policy.targets.find((c) => routeKey(routeOf(c)) === routeKey(route) && c.model === t.model)?.deployment;
  const routeCheck = (effortOmitted: boolean) => checkRouteEligibility(entry, policy.endpointPolicies, { ...(reviewed ? { deployment: reviewed } : {}), effortOmitted });
  const pre = routeCheck(false);
  if (!pre.ok) return { ok: false, reason: 'route-policy', detail: `${where}: ${pre.detail}`, alternatives: [], targeted: true };
  const control = intersectControl(declaredControl(policy, route, t.model, t.cell), entry.effortControl);
  const em = mapEffort(cap.effort, { runner: route.runner, author: t.author, model: t.model, effortControl: control }, {
    allowLossyEffort: policy.allowLossyEffort,
    ...(rule ? { rule: { id: rule.id, ...(rule.target.effort !== undefined ? { effort: rule.target.effort } : {}), effortAction: rule.target.effortAction } } : {}),
    omissionSupported: worker.features.effortOmission,
  });
  if (!em.ok) return { ok: false, reason: em.reason, detail: `${where}: ${em.detail}`, alternatives: [], targeted: true };
  if (em.action === 'omit') {
    const post = routeCheck(true);
    if (!post.ok) return { ok: false, reason: 'route-policy', detail: `${where}: ${post.detail}`, alternatives: [], targeted: true };
  }
  const ruleId = t.via === 'rule' ? (t.ruleId as string) : t.via === 'role-cell' ? (t.cell as TargetCell).id : `${policy.matrix}.same-author`;
  const effective: EffectiveProfile = {
    runner: route.runner,
    author: t.author,
    model: t.model,
    ...(route.servingProvider !== undefined ? { servingProvider: route.servingProvider } : {}),
    ...(route.endpointPolicy !== undefined ? { endpointPolicy: route.endpointPolicy } : {}),
    ...(entry.endpointPolicyDigest !== undefined ? { endpointPolicyDigest: entry.endpointPolicyDigest } : {}),
    ...(entry.deployment !== undefined ? { deployment: entry.deployment } : {}),
    effort: em.effective,
    effortControl: em.action === 'omit' ? 'unadjustable' : 'controlled',
    effortAction: em.action,
    ...(entry.adapterDigest !== undefined ? { adapterDigest: entry.adapterDigest } : {}),
  };
  return { ok: true, binding: { rank: RANK[t.via], effective, ruleId, ...(em.ruleId !== undefined && em.ruleId !== ruleId ? { effortRuleId: em.ruleId } : {}), loss: em.loss } };
}

function translate(input: ProfileResolutionInput, registry: AliasRegistry, cap: CapturedSource, identity: IdentifiedSource, source: SourceProfile, worker: ExecutionProfile): ResolutionResult {
  const routes = new Map<string, { route: Route; entries: InventoryEntry[] }>();
  for (const e of worker.inventory) {
    const r = routeOf(e);
    const k = routeKey(r);
    const slot = routes.get(k);
    if (slot) slot.entries.push(e);
    else routes.set(k, { route: r, entries: [e] });
  }
  let ok: Binding[] = [];
  const failed: Extract<RouteOutcome, { ok: false }>[] = [];
  for (const { route, entries } of routes.values()) {
    const o = resolveRoute(input, registry, cap, identity, worker, route, entries);
    if (o.ok) ok.push(o.binding);
    else failed.push(o);
  }
  // A local-only target that could not bind is not replaced by a cloud route, even one serving the same weights.
  const localBlock = failed.find((f) => f.localOnlyTarget);
  if (localBlock) {
    const local = new Set(input.policy.endpointPolicies.filter((p) => p.route === 'local').map((p) => p.id));
    ok = ok.filter((b) => b.effective.endpointPolicy !== undefined && local.has(b.effective.endpointPolicy));
    if (ok.length === 0) return unavailable(localBlock.reason, localBlock.detail, localBlock.alternatives);
  }
  if (ok.length === 0) {
    const first = failed[0];
    if (!first) return unavailable('incompatible-execution', 'the worker lists no executable route');
    return unavailable(first.reason, failed.map((f) => f.detail).join('; '), failed.flatMap((f) => f.alternatives));
  }
  const best = Math.min(...ok.map((b) => b.rank));
  const top = ok.filter((b) => b.rank === best);
  const distinct = new Set(top.map((b) => contentDigest(b.effective)));
  if (distinct.size > 1)
    return unavailable(
      'ambiguous-cell',
      `the worker offers ${distinct.size} equally preferred routes (${top.map((b) => `${routeName(routeOf(b.effective))}: ${b.effective.model}`).join(', ')}); select one with an exact rule or narrow its inventory`,
      top.map((b) => b.effective),
    );
  const b = top[0] as Binding;
  return translated(input, source, b, worker);
}

function effortText(e: Effort | null): string {
  return e === null ? 'no effort (unadjustable)' : e;
}

/** The warning text: both profiles, the rule, and any effort loss, stated as it will run. */
function warningMessage(source: SourceProfile, effective: EffectiveProfile, matrix: string, ruleId: string, b: Binding): string {
  const from = `${source.runner}/${source.model}/${source.effort}`;
  const to = `${effective.runner}/${effective.model}/${effortText(effective.effort)}`;
  let loss = '';
  if (b.loss?.direction === 'omitted') loss = `; requested ${b.loss.requested}; target has no adjustable effort`;
  else if (b.loss) loss = `; effort ${b.loss.requested} remapped ${b.loss.direction} to ${b.loss.effective} (rule ${b.effortRuleId ?? ruleId})${b.loss.direction === 'up' ? ', which may change cost or latency' : ''}`;
  return `profile translated from ${from} to ${to} under ${matrix} rule ${ruleId}${loss}; roles are routing policy, not measured equivalence`;
}

function translated(input: ProfileResolutionInput, source: SourceProfile, b: Binding, worker: ExecutionProfile): ResolutionResult {
  const { policy, policyDigest, matrixDigest } = input;
  const id = `pw-${contentDigest({ bindingKey: input.bindingKey ?? null, source, effective: b.effective, ruleId: b.ruleId, policyDigest, matrixDigest, executionProfile: worker.digest }).slice('sha256:'.length, 'sha256:'.length + 16)}`;
  const warning: TranslationWarning = {
    id,
    requested: source,
    effective: b.effective,
    matrix: policy.matrix,
    policyDigest,
    matrixDigest,
    ruleId: b.ruleId,
    ...(b.effortRuleId !== undefined ? { effortRuleId: b.effortRuleId } : {}),
    effortLoss: b.loss,
    message: warningMessage(source, b.effective, policy.matrix, b.ruleId, b),
  };
  return {
    outcome: 'translated',
    source,
    effective: b.effective,
    ruleId: b.ruleId,
    ...(b.effortRuleId !== undefined ? { effortRuleId: b.effortRuleId } : {}),
    matrix: policy.matrix,
    policyDigest,
    matrixDigest,
    warning,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Spawn alternatives (task 2.4)

/**
 * A concrete profile an operator may choose for a spawn task whose requested runner is known to be unavailable. It is a
 * proposal only: nothing applies it. `selectors` are the task selectors that would request it (relabel the issue, or
 * edit the graph payload), the explicit operator change specs/model-selection "Spawn and mixed preserve requested
 * profiles" requires.
 */
export interface SpawnAlternative {
  runner: RunnerKind;
  author: string;
  model: string;
  servingProvider?: string;
  endpointPolicy?: string;
  effort: Effort | null;
  /** How the target model was chosen: an exact policy rule, same-author preservation, or the role cell. */
  via: TargetModel['via'];
  /** The exact rule id, the cell id, or `<matrix>.same-author`. */
  ruleId: string;
  effortRuleId?: string;
  /** Set when the effort differs from the requested one; choosing the alternative accepts that loss explicitly. */
  effortLoss: TranslationWarning['effortLoss'];
  matrix: string;
  selectors: { runner: RunnerKind; model: string; effort?: Effort };
}

/** A candidate runner (or OpenCode route) with no alternative, and why. */
export interface SpawnUnmapped {
  runner: RunnerKind;
  route?: string;
  reason: UnavailableReason;
  detail: string;
}

export interface SpawnAlternativesInput {
  /** The run's policy: its matrix name, aliases, rules and selected cells. Its mode and allowedTargets govern pull workers, not proposals. */
  policy: ProfileEquivalencePolicy;
  task: TaskSelectors;
  runKind: RunnerKind;
  defaults: Readonly<Record<RunnerKind, KindDefault>>;
  /** Runner kinds the caller knows to be usable, in the order to propose them; the requested runner is skipped. */
  candidates: readonly RunnerKind[];
}

export interface SpawnAlternativesResult {
  /** The exact spawn selection, unchanged. */
  requested: Selection;
  alternatives: SpawnAlternative[];
  unmapped: SpawnUnmapped[];
}

/**
 * Concrete alternatives for a spawn task from the same matrix the pull resolver uses: per candidate runner, an exact
 * rule, else same-author preservation, else the role cell; effort mapped against the target's declared control. A
 * lossy mapping (the bundled ultra → max, or a rule's remap) is proposed, with its loss named, only under the policy's
 * `allowLossyEffort`; otherwise it is `unmapped` as `lossy-effort-disallowed` naming the rule. An effort the target does
 * not declare yields no alternative (never a silently lowered level); omission is never proposed. OpenCode is proposed only on a route the policy selected a cell or rule for. Pure: nothing is written, and
 * the policy's mode is not consulted (proposals exist with equivalence off).
 */
export function spawnAlternatives(input: SpawnAlternativesInput): SpawnAlternativesResult {
  const { policy, task, runKind, defaults } = input;
  const requested = exactSelection(task, runKind, defaults).selection;
  const others = input.candidates.filter((k, i) => k !== requested.runner && input.candidates.indexOf(k) === i);
  const none = (reason: UnavailableReason, detail: string): SpawnAlternativesResult => ({ requested, alternatives: [], unmapped: others.map((runner) => ({ runner, reason, detail })) });
  const reg = buildAliasRegistry(policy.aliases);
  if (!reg.ok) return none('unknown-source', `the policy's aliases do not form a registry: ${reg.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`);
  const registry = reg.value;
  const confirmed = (d: KindDefault): SourceDefault => ({ ...d, modelConfirmed: true, effortConfirmed: true });
  const cap = captureSource(task, runKind, { 'claude-code': confirmed(defaults['claude-code']), codex: confirmed(defaults.codex), opencode: confirmed(defaults.opencode) }, registry);
  if (cap.unresolved || !cap.identity) return none(cap.unresolved?.reason ?? 'unknown-source', cap.unresolved?.detail ?? `${cap.model} has no registered identity`);
  const identity = cap.identity;
  const alternatives: SpawnAlternative[] = [];
  const unmapped: SpawnUnmapped[] = [];
  for (const runner of others) {
    const routes: Route[] =
      runner !== 'opencode'
        ? [{ runner }]
        : uniqueRoutes([...policy.targets.filter((c) => c.runner === 'opencode').map(routeOf), ...policy.rules.filter((r) => r.target.runner === 'opencode').map((r) => routeOf(r.target))]);
    if (routes.length === 0) {
      unmapped.push({ runner, reason: 'missing-cell', detail: 'no opencode route has a selected cell or exact rule in runner.profileEquivalence; OpenCode IDs are never synthesized' });
      continue;
    }
    for (const route of routes) {
      const where = routeName(route);
      const miss = (reason: UnavailableReason, detail: string): void => {
        unmapped.push({ runner, ...(runner === 'opencode' ? { route: where } : {}), reason, detail: `${where}: ${detail}` });
      };
      const ruled = matchRule(policy.rules, cap, identity, route, registry);
      if (!ruled.ok) {
        miss('ambiguous-cell', `rules ${ruled.ids.join(', ')} match this source equally specifically`);
        continue;
      }
      const rule = ruled.rule;
      const tm = targetModel(identity, route, policy.targets, rule ? { rule: { id: rule.id, target: rule.target } } : {});
      if (!tm.ok) {
        miss(tm.reason, tm.detail);
        continue;
      }
      const t = tm.value;
      const control = declaredControl(policy, route, t.model, t.cell);
      if (!control) {
        miss('missing-target-metadata', `${t.model} has no declared effort control in ${policy.matrix} or the policy`);
        continue;
      }
      const em = mapEffort(cap.effort, { runner, author: t.author, model: t.model, effortControl: control }, {
        // The policy's own loss flag: a lossy proposal needs it, as a negotiated binding does. Omission is never proposed:
        // a task selector cannot request an omitted effort.
        allowLossyEffort: policy.allowLossyEffort,
        ...(rule ? { rule: { id: rule.id, ...(rule.target.effort !== undefined ? { effort: rule.target.effort } : {}), effortAction: rule.target.effortAction } } : {}),
        omissionSupported: false,
      });
      if (!em.ok) {
        miss(em.reason, em.detail);
        continue;
      }
      const ruleId = t.via === 'rule' ? (t.ruleId ?? 'rule') : t.via === 'role-cell' ? (t.cell?.id ?? `${policy.matrix}.role-cell`) : `${policy.matrix}.same-author`;
      alternatives.push({
        runner,
        author: t.author,
        model: t.model,
        ...(route.servingProvider !== undefined ? { servingProvider: route.servingProvider } : {}),
        ...(route.endpointPolicy !== undefined ? { endpointPolicy: route.endpointPolicy } : {}),
        effort: em.effective,
        via: t.via,
        ruleId,
        ...(em.ruleId !== undefined && em.ruleId !== ruleId ? { effortRuleId: em.ruleId } : {}),
        effortLoss: em.loss,
        matrix: policy.matrix,
        selectors: { runner, model: t.model, ...(em.effective !== null ? { effort: em.effective } : {}) },
      });
    }
  }
  return { requested, alternatives, unmapped };
}

function uniqueRoutes(routes: readonly Route[]): Route[] {
  const seen = new Set<string>();
  const out: Route[] = [];
  for (const r of routes) {
    if (seen.has(routeKey(r))) continue;
    seen.add(routeKey(r));
    out.push(r);
  }
  return out;
}

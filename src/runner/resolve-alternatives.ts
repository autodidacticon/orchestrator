/**
 * Proposed spawn alternatives for tasks whose requested runner is unavailable.
 * Re-exported by `src/runner/resolve-profile.ts`. See specs/model-selection "Spawn and mixed preserve requested profiles".
 */
import { buildAliasRegistry, mapEffort, type Route, type TargetModel, targetModel } from './coding-v1.js';
import type { ProfileEquivalencePolicy, TranslationWarning, UnavailableReason } from './equivalence.js';
import {
  declaredControl,
  exactSelection,
  type KindDefault,
  matchRule,
  provisionalSource,
  routeKey,
  routeName,
  routeOf,
  type TaskSelectors,
} from './resolve-profile.js';
import type { Effort, RunnerKind, Selection } from './selection.js';

export interface SpawnAlternative {
  runner: RunnerKind;
  author: string;
  model: string;
  servingProvider?: string;
  endpointPolicy?: string;
  effort: Effort | null;
  via: TargetModel['via'];
  ruleId: string;
  effortRuleId?: string;
  effortLoss: TranslationWarning['effortLoss'];
  matrix: string;
  selectors: { runner: RunnerKind; model: string; effort?: Effort };
}

export interface SpawnUnmapped {
  runner: RunnerKind;
  route?: string;
  reason: UnavailableReason;
  detail: string;
}

export interface SpawnAlternativesInput {
  policy: ProfileEquivalencePolicy;
  task: TaskSelectors;
  runKind: RunnerKind;
  defaults: Readonly<Record<RunnerKind, KindDefault>>;
  candidates: readonly RunnerKind[];
}

export interface SpawnAlternativesResult {
  requested: Selection;
  alternatives: SpawnAlternative[];
  unmapped: SpawnUnmapped[];
}

/**
 * Concrete alternatives for a spawn task from the same matrix the pull resolver uses.
 * Pure: nothing is written, and the policy's mode is not consulted.
 */
export function spawnAlternatives(input: SpawnAlternativesInput): SpawnAlternativesResult {
  const { policy, task, runKind, defaults } = input;
  const requested = exactSelection(task, runKind, defaults).selection;
  const others = input.candidates.filter((k, i) => k !== requested.runner && input.candidates.indexOf(k) === i);
  const none = (reason: UnavailableReason, detail: string): SpawnAlternativesResult => ({
    requested,
    alternatives: [],
    unmapped: others.map((runner) => ({ runner, reason, detail })),
  });
  const reg = buildAliasRegistry(policy.aliases);
  if (!reg.ok) return none('unknown-source', `the policy's aliases do not form a registry: ${reg.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`);
  const registry = reg.value;
  const cap = provisionalSource(task, runKind, defaults, registry);
  if (cap.unresolved || !cap.identity) return none(cap.unresolved?.reason ?? 'unknown-source', cap.unresolved?.detail ?? `${cap.model} has no registered identity`);
  const identity = cap.identity;
  const alternatives: SpawnAlternative[] = [];
  const unmapped: SpawnUnmapped[] = [];
  for (const runner of others) {
    const routes: Route[] =
      runner !== 'opencode'
        ? [{ runner }]
        : uniqueRoutes([
            ...policy.targets.filter((c) => c.runner === 'opencode').map(routeOf),
            ...policy.rules.filter((r) => r.target.runner === 'opencode').map((r) => routeOf(r.target)),
          ]);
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
      const control = declaredControl(policy, registry, route, t.model, t.cell);
      if (!control) {
        miss('missing-target-metadata', `${t.model} has no declared effort control in ${policy.matrix} or the policy`);
        continue;
      }
      const em = mapEffort(
        cap.effort,
        { runner, author: t.author, model: t.model, effortControl: control },
        {
          allowLossyEffort: policy.allowLossyEffort,
          ...(rule ? { rule: { id: rule.id, ...(rule.target.effort !== undefined ? { effort: rule.target.effort } : {}), effortAction: rule.target.effortAction } } : {}),
          omissionSupported: false,
        },
      );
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

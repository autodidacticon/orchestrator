/**
 * Override document merging, flat-key namespace binding, `--set` flag parsing, and store persistence.
 * Re-exported by `src/runs/resolve.ts`. See specs/toolchain-discovery and specs/operator-control.
 */
import { RUNNER_DESCRIPTORS, RUNNER_NAMESPACES, type RunnerNamespace } from '../runner/registry.js';
import { isRunnerKind, type RunnerKind } from '../runner/selection.js';
import {
  type HealthLeaves,
  OVERRIDABLE_KEYS,
  type Overrides,
  overridesSchema,
  type ResolveInputs,
  resolveLayers,
} from './resolve.js';

/** The override namespace of each runner kind, derived from `RUNNER_DESCRIPTORS`. */
export const NAMESPACE_OF = Object.freeze(
  Object.fromEntries(RUNNER_DESCRIPTORS.map((d) => [d.kind, d.namespace])) as {
    readonly [D in (typeof RUNNER_DESCRIPTORS)[number] as D['kind']]: D['namespace'];
  },
);

const NAMESPACE_LEAVES: Readonly<Record<RunnerNamespace, readonly string[]>> = Object.freeze(
  Object.fromEntries(RUNNER_DESCRIPTORS.map((d) => [d.namespace, d.overrideLeaves])) as Record<RunnerNamespace, readonly string[]>,
);

const BOOLEAN_DOTTED: ReadonlySet<string> = new Set(
  RUNNER_DESCRIPTORS.flatMap((d) => d.booleanSetLeaves.map((leafKey) => `${d.namespace}.${leafKey}`)),
);

type LimitBlock = 'budgets' | 'health';
const LIMIT_BLOCKS: readonly LimitBlock[] = ['budgets', 'health'];
const LIMIT_LEAVES: Record<LimitBlock, readonly string[]> = {
  budgets: ['maxLaunchMs'],
  health: ['stuckAfterMs', 'stuckFailAfterMs'],
};

/** Every nested override block: the runner-kind namespaces and the limit blocks. */
export const OVERRIDE_BLOCKS: readonly string[] = Object.freeze([...RUNNER_NAMESPACES, ...LIMIT_BLOCKS]);
const BLOCK_LEAVES: Record<string, readonly string[]> = { ...NAMESPACE_LEAVES, ...LIMIT_LEAVES };
const LIMIT_DOTTED = LIMIT_BLOCKS.flatMap((b) => LIMIT_LEAVES[b].map((l) => `${b}.${l}`));
const DOTTED_KEYS = OVERRIDE_BLOCKS.flatMap((b) => (BLOCK_LEAVES[b] ?? []).map((l) => `${b}.${l}`));

const isBlock = (k: unknown): boolean => OVERRIDE_BLOCKS.includes(k as string);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Merge a patch into an override document: a null clears the key; inside a nested block a null clears one leaf. */
export function mergeOverrides(current: Overrides, patch: Overrides): Overrides {
  const out: Record<string, unknown> = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else if (v === undefined) continue;
    else if (isBlock(k) && isObject(v)) {
      const ns: Record<string, unknown> = isObject(out[k]) ? { ...(out[k] as Record<string, unknown>) } : {};
      for (const [leaf, lv] of Object.entries(v)) {
        if (lv === null) delete ns[leaf];
        else if (lv !== undefined) ns[leaf] = lv;
      }
      if (Object.keys(ns).length) out[k] = ns;
      else delete out[k];
    } else out[k] = v;
  }
  return out as Overrides;
}

/** Move a patch's flat `model` and `effort` under the namespace of `kind`; an explicit namespaced leaf wins. */
export function bindFlat(patch: Record<string, unknown>, kind: RunnerKind): { doc: Record<string, unknown>; bound: Set<string> } {
  const ns = NAMESPACE_OF[kind];
  const bound = new Set<string>();
  if (patch[ns] === null || (patch[ns] !== undefined && !isObject(patch[ns]))) return { doc: patch, bound };
  const doc: Record<string, unknown> = { ...patch };
  const nested: Record<string, unknown> = isObject(patch[ns]) ? { ...(patch[ns] as Record<string, unknown>) } : {};
  for (const key of ['model', 'effort']) {
    if (doc[key] === undefined) continue;
    if (nested[key] === undefined) nested[key] = doc[key];
    delete doc[key];
    bound.add(key);
  }
  if (bound.size) doc[ns] = nested;
  return { doc, bound };
}

export type PatchResult = { ok: true; patch: Overrides } | { ok: false; key: string; error: string };

/**
 * Validate an override patch. With a kind (the patch's own `runnerKind` first),
 * the flat `model` and `effort` are bound to that kind's namespace and `effort`
 * is checked against the kind's set; without one they stay flat.
 */
export function parseOverridePatch(patch: unknown, kind?: RunnerKind): PatchResult {
  let doc = patch ?? {};
  let bound = new Set<string>();
  let ns: RunnerNamespace | undefined;
  if (isObject(doc)) {
    const k = isRunnerKind(doc['runnerKind']) ? doc['runnerKind'] : kind;
    if (k) {
      ns = NAMESPACE_OF[k];
      ({ doc, bound } = bindFlat(doc, k));
      const d = doc as Record<string, unknown>;
      if (d[ns] === null && (d['model'] !== undefined || d['effort'] !== undefined)) {
        return { ok: false, key: ns, error: `a null ${ns} clears its model and effort and cannot be combined with a flat model or effort` };
      }
    }
  }
  const parsed = overridesSchema.safeParse(doc);
  if (parsed.success) return { ok: true, patch: parsed.data };
  const issue = parsed.error.issues[0];
  const path = issue?.code === 'unrecognized_keys' ? [...issue.path, String(issue.keys[0] ?? '')] : (issue?.path ?? []);
  const named = path[0] === 'profileEquivalence' ? path : isBlock(path[0]) ? path.slice(0, 2) : path.slice(0, 1);
  const key = named.length === 2 && named[0] === ns && bound.has(String(named[1])) ? String(named[1]) : named.map(String).join('.');
  return { ok: false, key, error: issue?.message ?? 'invalid value' };
}

/**
 * Operator-surface arguments into an override patch: `sandbox` and `networkAccess` are codex's,
 * `permission` and `dataDir` are opencode's, and `commit` lands under the
 * namespace of the patch's own `runnerKind`, else of `kind` (the kind in force).
 * See specs/operator-control "Configuration route".
 */
export function foldRunnerArgs(args: Record<string, unknown>, kind: RunnerKind): Record<string, unknown> {
  const { sandbox, networkAccess, permission, dataDir, commit, ...out } = args;
  const put = (ns: RunnerNamespace, leafKey: string, v: unknown) => {
    if (v === undefined) return;
    if (out[ns] === null) throw new Error(`${ns} is cleared and ${ns}.${leafKey} is set in the same call; drop one of them`);
    if (isObject(out[ns]) && out[ns][leafKey] === null) throw new Error(`${ns}.${leafKey} is both cleared and set in the same call; drop one of them`);
    out[ns] = { ...(isObject(out[ns]) ? out[ns] : {}), [leafKey]: v };
  };
  put('codex', 'sandbox', sandbox);
  put('codex', 'networkAccess', networkAccess);
  put('opencode', 'permission', permission);
  put('opencode', 'dataDir', dataDir);
  put(NAMESPACE_OF[isRunnerKind(out['runnerKind']) ? out['runnerKind'] : kind], 'commit', commit);
  return out;
}

export type ApplyResult = { ok: true; patch: Overrides; next: Overrides } | { ok: false; key: string; error: string };

/**
 * Validate a patch against the document in force and merge it. The flat `model`
 * and `effort` bind to the kind in force once the patch applies: its own
 * `runnerKind`, else the kind the current document resolves to.
 */
export function applyOverridePatch(inputs: ResolveInputs, current: Overrides, patch: unknown): ApplyResult {
  const raw = isObject(patch) ? patch['runnerKind'] : undefined;
  const kind = isRunnerKind(raw) ? raw : resolveLayers(inputs, raw === null ? { ...current, runnerKind: undefined } : current).kind.value;
  const parsed = parseOverridePatch(patch, kind);
  if (!parsed.ok) return parsed;
  const next = mergeOverrides(current, parsed.patch);
  const h = parsed.patch.health;
  if (h === null || (h !== undefined && (h.stuckAfterMs !== undefined || h.stuckFailAfterMs !== undefined))) {
    const problem = stuckPairProblem(resolveLayers(inputs, next).health);
    if (problem) {
      const key = h === null || h.stuckFailAfterMs !== undefined ? 'health.stuckFailAfterMs' : 'health.stuckAfterMs';
      return { ok: false, key, error: problem };
    }
  }
  return { ok: true, patch: parsed.patch, next };
}

/**
 * The stuck pair rule: with both limits above 0, `health.stuckFailAfterMs` must be above `health.stuckAfterMs`.
 * See specs/toolchain-discovery "Runtime limit overrides".
 */
export function stuckPairProblem(h: HealthLeaves): string | undefined {
  const flag = h.stuckAfterMs;
  const fail = h.stuckFailAfterMs;
  if (!(flag.value > 0 && fail.value > 0 && fail.value <= flag.value)) return undefined;
  return (
    `health.stuckFailAfterMs ${fail.value} (${fail.source}) must be above health.stuckAfterMs ${flag.value} (${flag.source}) when both are above 0, ` +
    'or a silent launch is failed without being flagged stuck first; raise health.stuckFailAfterMs, lower health.stuckAfterMs, or set one of them to 0'
  );
}

/**
 * The override document kept in the store under `config.overrides`; empty when absent or unreadable.
 * A document stored before runner kinds holds a flat `model` and `effort`; they are read as `claude.*`.
 */
export function readOverrides(store: { getKv(key: string): string | undefined }): Overrides {
  const raw = store.getKv('config.overrides');
  if (!raw) return {};
  try {
    let doc: unknown = JSON.parse(raw);
    if (isObject(doc) && 'store' in doc) {
      const { store: _ignored, ...rest } = doc;
      doc = rest;
    }
    if (isObject(doc) && (doc['model'] !== undefined || doc['effort'] !== undefined)) doc = bindFlat(doc, 'claude-code').doc;
    const parsed = overridesSchema.safeParse(doc);
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/**
 * `--set key=value` flags into an override document, driven by `RUNNER_DESCRIPTORS`.
 * Throws a usage error on an unknown key or a bad value.
 */
export function parseSetFlags(flags: readonly string[], kind?: RunnerKind): Overrides {
  const out: Record<string, unknown> = {};
  for (const flag of flags) {
    const eq = flag.indexOf('=');
    if (eq <= 0) throw new Error(`--set expects key=value, not ${JSON.stringify(flag)}`);
    const key = flag.slice(0, eq).trim();
    const raw = flag.slice(eq + 1);
    if (LIMIT_DOTTED.includes(key)) {
      const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(n)) {
        throw new Error(`--set ${key} expects milliseconds as decimal digits, an integer from 0 to ${Number.MAX_SAFE_INTEGER} (0 disables the limit), not ${JSON.stringify(raw)}`);
      }
      const [block, leafKey] = key.split('.') as [LimitBlock, string];
      out[block] = { ...(isObject(out[block]) ? out[block] : {}), [leafKey]: n };
      continue;
    }
    if (BOOLEAN_DOTTED.has(key)) {
      if (raw !== 'true' && raw !== 'false') throw new Error(`--set ${key} expects true or false, not ${JSON.stringify(raw)}`);
      const [ns, leafKey] = key.split('.') as [RunnerNamespace, string];
      out[ns] = { ...(isObject(out[ns]) ? out[ns] : {}), [leafKey]: raw === 'true' };
      continue;
    }
    if (key === 'agy.printTimeoutSec') {
      const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(n)) throw new Error(`--set agy.printTimeoutSec expects non-negative seconds as decimal digits, not ${JSON.stringify(raw)}`);
      out['agy'] = { ...(isObject(out['agy']) ? out['agy'] : {}), printTimeoutSec: n };
      continue;
    }
    if (DOTTED_KEYS.includes(key)) {
      const [ns, leafKey] = key.split('.') as [RunnerNamespace, string];
      if (!raw.trim()) throw new Error(`--set ${key} expects a non-empty value`);
      out[ns] = { ...(isObject(out[ns]) ? out[ns] : {}), [leafKey]: raw };
      continue;
    }
    if (key === 'profileEquivalence') {
      if (out[key] !== undefined) throw new Error('--set profileEquivalence is given twice; give the complete policy once');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      if (!isObject(parsed)) throw new Error(`--set profileEquivalence expects the complete policy as a JSON object, not ${JSON.stringify(raw)}`);
      out[key] = parsed;
      continue;
    }
    if (!(OVERRIDABLE_KEYS as readonly string[]).includes(key)) {
      throw new Error(`--set: unknown key ${JSON.stringify(key)}; one of ${[...OVERRIDABLE_KEYS.filter((k) => !isBlock(k)), ...DOTTED_KEYS].join(', ')}`);
    }
    if (isBlock(key)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      if (!isObject(parsed)) throw new Error(`--set ${key} expects a JSON object, or use ${(BLOCK_LEAVES[key] ?? []).map((l) => `${key}.${l}`).join(', ')}`);
      out[key] = { ...(isObject(out[key]) ? out[key] : {}), ...parsed };
    } else if (key === 'capacity') {
      const n = Number(raw);
      if (!raw.trim() || !Number.isInteger(n) || n <= 0) throw new Error(`--set capacity expects a positive integer, not ${JSON.stringify(raw)}`);
      out[key] = n;
    } else if (key === 'allowedTools') {
      let rules: string[];
      if (raw.trim().startsWith('[')) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = undefined;
        }
        if (!Array.isArray(parsed) || !parsed.every((r) => typeof r === 'string')) {
          throw new Error(`--set allowedTools expects a JSON array of rules or one rule, not ${JSON.stringify(raw)}`);
        }
        rules = parsed as string[];
      } else {
        rules = [raw];
      }
      out[key] = [...((out[key] as string[] | undefined) ?? []), ...rules];
    } else {
      if (!raw.trim()) throw new Error(`--set ${key} expects a non-empty value`);
      out[key] = raw;
    }
  }
  const parsed = parseOverridePatch(out, kind);
  if (!parsed.ok) throw new Error(`--set ${parsed.key}: ${parsed.error}`);
  return parsed.patch;
}

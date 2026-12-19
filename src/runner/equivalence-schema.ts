/**
 * Base schemas, constants, and types for provider profile equivalence.
 * Re-exported by `src/runner/equivalence.ts`. See specs/model-selection "Profile equivalence policy".
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { descriptorOf, RUNNER_DESCRIPTORS } from './registry.js';
import { OPENCODE_MODEL_PATTERN, RUNNER_KINDS, effortSchema, type Effort, type RunnerKind, type Selection } from './selection.js';

export const PROFILE_EQUIVALENCE_VERSION = 1 as const;
export const EXECUTION_PROFILE_PROTOCOL = 1 as const;

export const PROFILE_EQUIVALENCE_MODES = ['off', 'pull-equivalent'] as const;
export type ProfileEquivalenceMode = (typeof PROFILE_EQUIVALENCE_MODES)[number];

export const WORKLOAD_ROLES = ['complex', 'general', 'economical'] as const;
export type WorkloadRole = (typeof WORKLOAD_ROLES)[number];

export const RUNNER_AUTHOR: Readonly<Partial<Record<RunnerKind, string>> & { 'claude-code': string; codex: string }> = Object.freeze(
  Object.fromEntries(RUNNER_DESCRIPTORS.filter((d) => d.fixedAuthor !== undefined).map((d) => [d.kind, d.fixedAuthor!])) as Partial<Record<RunnerKind, string>> & {
    'claude-code': string;
    codex: string;
  },
);

export const GATEWAY_PROVIDERS = ['openrouter'] as const;

export const ENDPOINT_ROUTES = ['gateway', 'direct', 'local'] as const;
export type EndpointRoute = (typeof ENDPOINT_ROUTES)[number];

export const REQUIRED_CONTROLS = ['tools', 'reasoning'] as const;
export type RequiredControl = (typeof REQUIRED_CONTROLS)[number];

export const ENDPOINT_FALLBACKS = ['none', 'within-allowlist'] as const;

export const ROUTE_ENFORCEMENTS = ['model-pin', 'provider-only', 'require-parameters', 'fallback-control', 'base-url-pin'] as const;
export type RouteEnforcement = (typeof ROUTE_ENFORCEMENTS)[number];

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

export const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const safeId = z.string().regex(SAFE_ID_PATTERN, { message: 'letters, digits, dots, colons, underscores, and hyphens, starting with a letter or digit' });

export function isRouteModelId(s: unknown): s is string {
  return typeof s === 'string' && OPENCODE_MODEL_PATTERN.test(s);
}

export function servingProviderOf(model: string): string {
  return model.slice(0, model.indexOf('/'));
}

export function gatewayAuthorOf(model: string): string | undefined {
  const parts = model.split('/');
  return parts[0] === 'openrouter' && parts.length >= 3 ? parts[1] : undefined;
}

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

export function isMutableModelId(model: string): boolean {
  const parts = model.split('/');
  const last = parts[parts.length - 1] ?? '';
  return parts.some((p) => p === 'latest' || p.endsWith(':latest')) || last === 'auto' || last.startsWith('auto:');
}

export function isTargetModelFor(runner: RunnerKind, model: string): boolean {
  return descriptorOf(runner).modelPattern.test(model);
}

const runnerSchema = z.enum(RUNNER_KINDS);
const roleSchema = z.enum(WORKLOAD_ROLES);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'a date as YYYY-MM-DD' });
const digestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/, { message: 'a digest as sha256:<64 hex>' });

export const effortControlSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('levels'), levels: z.array(effortSchema).min(1) }).strict(),
  z.object({ kind: z.literal('toggle') }).strict(),
  z.object({ kind: z.literal('budget') }).strict(),
  z.object({ kind: z.literal('unadjustable') }).strict(),
]);
export type EffortControl = z.infer<typeof effortControlSchema>;

export const deploymentSchema = z
  .object({
    checkpointRevision: z.string().min(1),
    quantization: z.string().min(1).optional(),
    runtime: z.string().min(1),
  })
  .strict();
export type DeploymentIdentity = z.infer<typeof deploymentSchema>;

export const endpointPolicySchema = z
  .object({
    id: safeId,
    route: z.enum(ENDPOINT_ROUTES),
    servingProvider: safeId,
    endpoints: z.array(safeId).default([]),
    baseUrl: z.string().url().optional(),
    fallback: z.enum(ENDPOINT_FALLBACKS).default('none'),
    requireParameters: z.boolean().default(true),
    requiredControls: z.array(z.enum(REQUIRED_CONTROLS)).default([]),
    localOnly: z.boolean().default(false),
    constraints: z.array(z.string().min(1)).default([]),
  })
  .strict();
export type EndpointPolicy = z.infer<typeof endpointPolicySchema>;

export const allowedTargetSchema = z
  .object({ runner: runnerSchema, provider: safeId, servingProvider: safeId.optional(), endpointPolicy: safeId.optional() })
  .strict();
export type AllowedTarget = z.infer<typeof allowedTargetSchema>;

export const sourceIdentitySchema = z
  .object({
    alias: z.string().min(1),
    author: safeId,
    model: safeId,
    runner: runnerSchema,
    role: roleSchema.optional(),
    harnessIds: z.object({ 'claude-code': z.string(), codex: z.string(), opencode: z.array(z.string()), agy: z.union([z.string(), z.array(z.string())]) }).partial().strict().default({}),
  })
  .strict();
export type SourceIdentity = z.infer<typeof sourceIdentitySchema>;

const targetIdentityShape = {
  runner: runnerSchema,
  author: safeId,
  servingProvider: safeId.optional(),
  endpointPolicy: safeId.optional(),
  model: z.string().min(1),
  deployment: deploymentSchema.optional(),
};

export const targetCellSchema = z
  .object({ id: safeId, role: roleSchema, ...targetIdentityShape, effortControl: effortControlSchema.optional(), evidenceDate: isoDate.optional() })
  .strict();
export type TargetCell = z.infer<typeof targetCellSchema>;

export const EFFORT_ACTIONS = ['set', 'omit'] as const;
export type EffortAction = (typeof EFFORT_ACTIONS)[number];

export const equivalenceRuleSchema = z
  .object({
    id: safeId,
    source: z.object({ runner: runnerSchema.optional(), model: z.string().min(1), effort: effortSchema.optional() }).strict(),
    target: z.object({ ...targetIdentityShape, effort: effortSchema.optional(), effortAction: z.enum(EFFORT_ACTIONS).default('set') }).strict(),
  })
  .strict();
export type EquivalenceRule = z.infer<typeof equivalenceRuleSchema>;

export const inventoryEntrySchema = z
  .object({
    ...targetIdentityShape,
    endpointPolicyDigest: digestSchema.optional(),
    effortControl: effortControlSchema,
    tools: z.boolean().default(true),
    evidenceDate: isoDate.optional(),
    adapterDigest: digestSchema.optional(),
    routeEnforcement: z.array(z.enum(ROUTE_ENFORCEMENTS)).optional(),
  })
  .strict();
export type InventoryEntry = z.infer<typeof inventoryEntrySchema>;

export interface ExecutionIdentity {
  runner: RunnerKind;
  author: string;
  model: string;
  servingProvider?: string;
  endpointPolicy?: string;
  endpointPolicyDigest?: string;
  deployment?: DeploymentIdentity;
}

export interface SourceProfile extends ExecutionIdentity {
  effort: Effort;
  role?: WorkloadRole;
  requested: { runner?: RunnerKind; model?: string; effort?: Effort };
}

export interface EffectiveProfile extends ExecutionIdentity {
  effort: Effort | null;
  effortControl: 'controlled' | 'unadjustable';
  effortAction: 'preserve' | 'remap' | 'omit';
  adapterDigest?: string;
}

export interface EffortLoss {
  requested: Effort;
  effective: Effort | null;
  direction: 'up' | 'down' | 'omitted';
}

export interface TranslationWarning {
  id: string;
  requested: SourceProfile;
  effective: EffectiveProfile;
  matrix: string;
  policyDigest: string;
  matrixDigest: string;
  ruleId: string;
  effortRuleId?: string;
  effortLoss: EffortLoss | null;
  message: string;
}

export const EXACT_BASES = ['equivalence-off', 'spawn', 'mixed', 'exact-policy', 'legacy-worker', 'matching-worker'] as const;
export type ExactBasis = (typeof EXACT_BASES)[number];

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

export function contentDigest(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')}`;
}

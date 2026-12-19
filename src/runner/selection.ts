/**
 * Runner kinds, the worker model and effort level: defaults, shape rules, and schemas,
 * derived from the descriptor registry (`src/runner/registry.ts`).
 * See specs/model-selection and specs/worker-runners.
 */
import { z } from 'zod';
import {
  CODEX_SANDBOXES,
  type CodexSandbox,
  COMMIT_POLICIES,
  type CommitPolicy,
  defaultCodexCommit,
  descriptorOf,
  EFFORT_LEVELS_ALL,
  type Effort,
  MODEL_PATTERN,
  MODEL_SHAPE,
  OPENCODE_DATA_DIRS,
  type OpenCodeDataDir,
  OPENCODE_MODEL_PATTERN,
  OPENCODE_PERMISSIONS,
  type OpenCodePermission,
  RUNNER_DESCRIPTORS,
  RUNNER_KINDS,
  type RunnerKind,
} from './registry.js';

export {
  CODEX_SANDBOXES,
  COMMIT_POLICIES,
  defaultCodexCommit,
  EFFORT_LEVELS_ALL,
  MODEL_PATTERN,
  OPENCODE_DATA_DIRS,
  OPENCODE_MODEL_PATTERN,
  OPENCODE_PERMISSIONS,
  RUNNER_KINDS,
  type CodexSandbox,
  type CommitPolicy,
  type Effort,
  type OpenCodeDataDir,
  type OpenCodePermission,
  type RunnerKind,
};

/**
 * Whether a Codex launch's commands can reach the network, as the brief states it.
 * See specs/agent-protocol "Codex brief states the network limit".
 */
export function codexNetworkAccess(sandbox: CodexSandbox, networkAccess: boolean | undefined): boolean {
  if (sandbox === 'danger-full-access') return true;
  if (sandbox === 'workspace-write') return networkAccess === true;
  return false;
}

/** The effort levels each kind's CLI accepts, derived from `RUNNER_DESCRIPTORS`. */
export const EFFORT_LEVELS_BY_KIND = Object.fromEntries(
  RUNNER_DESCRIPTORS.map((d) => [d.kind, d.effortLevels]),
) as { readonly [K in RunnerKind]: readonly [Effort, ...Effort[]] };

/** The Claude Code set, kept for callers that predate runner kinds. */
export const EFFORT_LEVELS = EFFORT_LEVELS_BY_KIND['claude-code'];

export const DEFAULT_MODEL_BY_KIND = Object.fromEntries(
  RUNNER_DESCRIPTORS.map((d) => [d.kind, d.defaultModel]),
) as { readonly [K in RunnerKind]: string };

export const DEFAULT_MODEL = DEFAULT_MODEL_BY_KIND['claude-code'];
export const DEFAULT_EFFORT: Effort = descriptorOf('claude-code').defaultEffort;

/** A level a kind lacks, mapped to the one it runs at instead; applied when a launch is prepared. */
export const EFFORT_FALLBACK: Partial<Record<RunnerKind, Partial<Record<Effort, Effort>>>> = Object.fromEntries(
  RUNNER_DESCRIPTORS.filter((d) => Object.keys(d.effortFallback).length > 0).map((d) => [d.kind, d.effortFallback]),
) as Partial<Record<RunnerKind, Partial<Record<Effort, Effort>>>>;

/** What a launch is prepared with. See specs/model-selection. */
export interface Selection {
  runner: RunnerKind;
  model: string;
  effort: Effort;
  effortRequested?: Effort;
}

/** An OpenCode selector split at its first slash: the serving provider and the model ID kept whole. */
export function splitOpencodeModel(model: string): { provider: string; model: string } | undefined {
  if (!OPENCODE_MODEL_PATTERN.test(model)) return undefined;
  const i = model.indexOf('/');
  return { provider: model.slice(0, i), model: model.slice(i + 1) };
}

/** The model shape of each kind, derived from `RUNNER_DESCRIPTORS`. */
export const MODEL_PATTERN_BY_KIND = Object.fromEntries(
  RUNNER_DESCRIPTORS.map((d) => [d.kind, d.modelPattern]),
) as { readonly [K in RunnerKind]: RegExp };

/** A count per runner kind, every kind present at zero. */
export function zeroByKind(): Record<RunnerKind, number> {
  return Object.fromEntries(RUNNER_KINDS.map((k) => [k, 0])) as Record<RunnerKind, number>;
}

export function isRunnerKind(s: unknown): s is RunnerKind {
  return typeof s === 'string' && (RUNNER_KINDS as readonly string[]).includes(s);
}

export function isModelName(s: unknown): s is string {
  return typeof s === 'string' && MODEL_PATTERN.test(s);
}

export function isModelNameFor(kind: RunnerKind, s: unknown): s is string {
  return typeof s === 'string' && MODEL_PATTERN_BY_KIND[kind].test(s);
}

export function isAnyModelName(s: unknown): s is string {
  return RUNNER_KINDS.some((k) => isModelNameFor(k, s));
}

export function isEffort(s: unknown): s is Effort {
  return typeof s === 'string' && (EFFORT_LEVELS_ALL as readonly string[]).includes(s);
}

export function isEffortFor(kind: RunnerKind, s: unknown): s is Effort {
  return typeof s === 'string' && (EFFORT_LEVELS_BY_KIND[kind] as readonly string[]).includes(s);
}

export function effortMessage(kind: RunnerKind, value: unknown): string {
  return `${JSON.stringify(value)} is not an effort level for ${kind}; one of ${EFFORT_LEVELS_BY_KIND[kind].join(', ')}`;
}

export function modelMessage(kind: RunnerKind): string {
  return descriptorOf(kind).modelMessage;
}

export const modelSchema = z.string().regex(MODEL_PATTERN, { message: modelMessage('claude-code') });

const MODEL_SCHEMA_BY_KIND = Object.fromEntries(
  RUNNER_DESCRIPTORS.map((d) => [d.kind, z.string().regex(d.modelPattern, { message: d.modelMessage })]),
) as Record<RunnerKind, z.ZodString>;

export function modelSchemaFor(kind: RunnerKind): z.ZodString {
  return MODEL_SCHEMA_BY_KIND[kind];
}

export const anyModelSchema = z.string().refine(isAnyModelName, {
  message: `a model is ${MODEL_SHAPE}, or provider/model (more slash-separated model segments allowed) of those for opencode`,
});
export const effortSchema = z.enum(EFFORT_LEVELS_ALL);

export function effortSchemaFor(kind: RunnerKind): z.ZodType<Effort, z.ZodTypeDef, unknown> {
  return z.custom<Effort>((v) => isEffortFor(kind, v), (v) => ({ message: effortMessage(kind, v) }));
}

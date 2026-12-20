/**
 * Neutral `harness` claim block and backward-compatible per-kind claim blocks (`codex`, `opencode`, `claudeCode`).
 * See specs/pull-runner "Claim" and specs/worker-runners "Runner descriptor registry and harness adapter".
 */
import type { Config } from '../config.js';
import { DEFAULT_AGY_COMMAND, DEFAULT_CODEX_COMMAND, DEFAULT_OPENCODE_COMMAND } from '../runner/command.js';
import { openCodePermission } from '../runner/opencode.js';
import { descriptorOf, RUNNER_DESCRIPTORS } from '../runner/registry.js';
import type { Effort, RunnerKind } from '../runner/selection.js';
import type { Launch } from '../state/store.js';

export interface ClaimHarnessInput {
  launch: Launch;
  kind: RunnerKind;
  runnerConfig: Config['runner'];
  maxWaitMs: number;
  retryWindowMs: number;
  env: Record<string, string>;
  derivedAllowedTools: () => string[];
  checkCommand: string | undefined;
}

function dropOmittedEffort<S extends { effort?: unknown }>(settings: S, omit: boolean): S {
  if (!omit || !('effort' in settings)) return settings;
  const out = { ...settings };
  delete out.effort;
  return out;
}

/** Build the neutral `harness` claim block alongside legacy `codex`, `opencode`, and `claudeCode` keys. */
export function claimRunnerBlocks(input: ClaimHarnessInput): Record<string, unknown> {
  const { launch, kind, runnerConfig, maxWaitMs, retryWindowMs, env } = input;
  const d = descriptorOf(kind);
  const b = launch.binding;
  const omit = b?.target.effortAction === 'omit';
  const profile = b
    ? {
        profile: {
          model: b.target.model,
          effort: b.target.effort,
          effortAction: b.target.effortAction,
          effortControl: b.target.effortControl,
          ...(b.target.servingProvider !== undefined ? { servingProvider: b.target.servingProvider } : {}),
          ...(b.target.endpointPolicy !== undefined ? { endpointPolicy: b.target.endpointPolicy } : {}),
          ...(b.target.endpointPolicyDigest !== undefined ? { endpointPolicyDigest: b.target.endpointPolicyDigest } : {}),
          ...(b.target.adapterDigest !== undefined ? { adapterDigest: b.target.adapterDigest } : {}),
          credentialRef: { runner: b.target.runner, provider: b.target.servingProvider ?? b.target.author, source: 'worker' },
        },
      }
    : {};
  const rawSettings = runnerConfig[d.namespace] as Record<string, unknown>;
  const settings = dropOmittedEffort(rawSettings, omit);
  const allowedTools = d.needsDerivedTools ? input.derivedAllowedTools() : undefined;
  const nativeOpenCodeRules =
    kind === 'opencode' && launch.worker?.native
      ? { permissionRules: openCodePermission(runnerConfig.opencode.permission, allowedTools ?? [], input.checkCommand) }
      : {};
  const harness = {
    kind,
    settings,
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...nativeOpenCodeRules,
    maxWaitMs,
    retryWindowMs,
    env,
    ...profile,
  };
  return {
    harness,
    ...(kind === 'codex' ? { codex: { settings: runnerConfig.codex, maxWaitMs, retryWindowMs, env, ...profile } } : {}),
    ...(kind === 'opencode'
      ? {
          opencode: {
            settings: dropOmittedEffort(runnerConfig.opencode, omit),
            allowedTools: allowedTools ?? [],
            ...nativeOpenCodeRules,
            maxWaitMs,
            retryWindowMs,
            env,
            ...profile,
          },
        }
      : {}),
    ...(kind === 'claude-code' && b ? { claudeCode: profile } : {}),
  };
}

/** Per-kind `{ model, effort }` defaults from a resolved `Config`. */
export function kindDefaultsOf(cfg: Pick<Config, 'runner'>): Record<RunnerKind, { model: string; effort: Effort }> {
  const out = {} as Record<RunnerKind, { model: string; effort: Effort }>;
  for (const d of RUNNER_DESCRIPTORS) {
    const block = cfg.runner[d.namespace] as { model: string; effort: Effort };
    out[d.kind] = { model: block.model, effort: block.effort };
  }
  return out;
}

/** Per-kind `SourceDefault` map derived through `leafFn(kind, { model, effort })`. */
export function sourceDefaultsOf<T>(
  cfg: Pick<Config, 'runner'>,
  leafFn: (kind: RunnerKind, d: { model: string; effort: Effort }) => T,
): Record<RunnerKind, T> {
  const out = {} as Record<RunnerKind, T>;
  for (const d of RUNNER_DESCRIPTORS) {
    const block = cfg.runner[d.namespace] as { model: string; effort: Effort };
    out[d.kind] = leafFn(d.kind, block);
  }
  return out;
}

/** Per-kind command template in force for spawn-runner availability probes. */
export function runnerTemplatesOf(cfg: Pick<Config, 'runnerCommand' | 'runner'>): Record<RunnerKind, string> {
  return {
    'claude-code': cfg.runnerCommand,
    codex: cfg.runner.codex.command ?? DEFAULT_CODEX_COMMAND,
    opencode: cfg.runner.opencode.command ?? DEFAULT_OPENCODE_COMMAND,
    agy: cfg.runner.agy.command ?? DEFAULT_AGY_COMMAND,
  };
}

/** Settings block included in a negotiated binding's artifact digest (no environment or token). */
export function claimSettingsOf(
  launch: Launch,
  kind: RunnerKind,
  runnerConfig: Config['runner'],
  derivedAllowedTools: () => string[],
): unknown {
  if (kind === 'codex') return { codex: runnerConfig.codex };
  const b = launch.binding ?? launch.pendingBinding;
  const omit = b?.target.effortAction === 'omit';
  if (kind === 'opencode') return { opencode: dropOmittedEffort(runnerConfig.opencode, omit), allowedTools: derivedAllowedTools() };
  if (kind === 'claude-code') return {};
  const d = descriptorOf(kind);
  return {
    [d.namespace]: dropOmittedEffort(runnerConfig[d.namespace] as Record<string, unknown>, omit),
    ...(d.needsDerivedTools ? { allowedTools: derivedAllowedTools() } : {}),
  };
}

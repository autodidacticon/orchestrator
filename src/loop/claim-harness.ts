/**
 * Neutral `harness` claim block and backward-compatible per-kind claim blocks (`codex`, `opencode`, `claudeCode`).
 * See specs/pull-runner "Claim" and specs/worker-runners "Runner descriptor registry and harness adapter".
 */
import type { Config } from '../config.js';
import { openCodePermission } from '../runner/opencode.js';
import { descriptorOf } from '../runner/registry.js';
import type { RunnerKind } from '../runner/selection.js';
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

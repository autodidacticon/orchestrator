/**
 * Unified harness adapter contract, `AdapterRunner`, and registry-driven `MultiRunner` builder.
 * See specs/worker-runners "Runner descriptor registry and harness adapter".
 */
import path from 'node:path';
import { checkCommandForTask, type Config } from '../config.js';
import type { Resolved } from '../runs/resolve.js';
import { composeAllowedTools } from '../toolchain/tools.js';
import { AdapterRunner, type HarnessAdapter, type HarnessSpawnPreparation } from './adapter-runner.js';
import { AgyRunner, classifyAgyFailure, parseAgyUsage } from './agy.js';
import { classifyClaudeFailure, ClaudeCodeRunner, parseUsage } from './claude-code.js';
import { classifyCodexFailure, CodexRunner, parseCodexUsage } from './codex.js';
import { DEFAULT_AGY_COMMAND, DEFAULT_CODEX_COMMAND, DEFAULT_OPENCODE_COMMAND } from './command.js';
import { defaultProfileEquivalence, parseExecutionProfile } from './equivalence.js';
import { MultiRunner } from './multi.js';
import { classifyOpenCodeFailure, OpenCodeRunner, parseOpenCodeUsage } from './opencode.js';
import { RUNNER_DESCRIPTORS, type RunnerKind } from './registry.js';
import { spawnAlternatives } from './resolve-profile.js';
import type { AgentRunner, RunnerFailure, Usage } from './runner.js';
import type { ShimSpec } from './shim-command.js';

export {
  AdapterRunner,
  defaultProfileEquivalence,
  type HarnessAdapter,
  type HarnessSpawnPreparation,
  parseExecutionProfile,
  spawnAlternatives,
};

export interface MultiRunnerContext {
  effective(): Resolved;
  config: Pick<Config, 'dataDir' | 'maxWaitMs' | 'retryWindowMs'>;
  logDir?: string;
  graceMs?: number;
  extraEnv?: Record<string, string>;
  shim?: ShimSpec;
}

/** Derive effective Bash allow rules across any active runner kind. */
export function derivedAllowedToolsOf(eff: Resolved): string[] {
  if (eff.allowedTools.value.length) return eff.allowedTools.value;
  const claude = eff.config.runner.claude;
  return composeAllowedTools({
    record: eff.toolchain,
    deriveTools: claude.deriveTools,
    fileRules: claude.allowedTools,
    argumentRules: eff.overrides.allowedTools ?? [],
  }).value;
}

function buildRunnerForKind(kind: RunnerKind, ctx: MultiRunnerContext): AgentRunner {
  const logDir = ctx.logDir ?? path.join(ctx.config.dataDir, 'logs');
  const common = {
    logDir,
    retryWindowMs: ctx.config.retryWindowMs,
    ...(ctx.graceMs !== undefined ? { graceMs: ctx.graceMs } : {}),
    ...(ctx.extraEnv ? { extraEnv: ctx.extraEnv } : {}),
    ...(ctx.shim ? { shim: ctx.shim } : {}),
  };
  switch (kind) {
    case 'claude-code':
      return new ClaudeCodeRunner({
        ...common,
        command: () => ctx.effective().config.runnerCommand,
        allowedTools: () => ctx.effective().allowedTools.value,
      });
    case 'codex':
      return new CodexRunner({
        ...common,
        command: () => ctx.effective().config.runner.codex.command ?? DEFAULT_CODEX_COMMAND,
        settings: () => ctx.effective().config.runner.codex,
        maxWaitMs: ctx.config.maxWaitMs,
      });
    case 'opencode':
      return new OpenCodeRunner({
        ...common,
        command: () => ctx.effective().config.runner.opencode.command ?? DEFAULT_OPENCODE_COMMAND,
        settings: () => ctx.effective().config.runner.opencode,
        allowedTools: () => derivedAllowedToolsOf(ctx.effective()),
        maxWaitMs: ctx.config.maxWaitMs,
      });
    case 'agy':
      return new AgyRunner({
        ...common,
        command: () => ctx.effective().config.runner.agy.command ?? DEFAULT_AGY_COMMAND,
        settings: () => ctx.effective().config.runner.agy,
        allowedTools: () => derivedAllowedToolsOf(ctx.effective()),
        checkCommand: (launch) => checkCommandForTask(ctx.effective().config, launch.taskId),
        maxWaitMs: ctx.config.maxWaitMs,
      });
  }
}

/**
 * Construct a `MultiRunner` registering one runner per descriptor in `RUNNER_DESCRIPTORS`.
 */
export function buildMultiRunner(ctx: MultiRunnerContext): MultiRunner {
  const runners: Partial<Record<RunnerKind, AgentRunner>> = {};
  for (const desc of RUNNER_DESCRIPTORS) {
    runners[desc.kind] = buildRunnerForKind(desc.kind, ctx);
  }
  return new MultiRunner(runners);
}

/** Parse usage from combined stdout/stderr text using `kind`'s parser, with Claude JSON fallback for custom scripts. */
export function parseUsageByKind(kind: string | undefined, text: string): Usage | undefined {
  if (!text) return undefined;
  if (kind === 'codex') return parseCodexUsage(text) ?? parseUsage(text);
  if (kind === 'opencode') return parseOpenCodeUsage(text) ?? parseUsage(text);
  if (kind === 'agy') return parseAgyUsage(text) ?? parseUsage(text);
  return parseUsage(text);
}

/** Classify a log failure from combined stdout/stderr text using `kind`'s classifier. */
export function classifyFailureByKind(kind: string | undefined, text: string, exitCode?: number | null): RunnerFailure | undefined {
  if (!text.trim() && exitCode !== 2 && exitCode !== 3) return undefined;
  if (kind === 'codex') return text.trim() ? classifyCodexFailure(text) : undefined;
  if (kind === 'opencode') return text.trim() ? classifyOpenCodeFailure(text) : undefined;
  if (kind === 'agy') return classifyAgyFailure(text, exitCode);
  return text.trim() ? classifyClaudeFailure(text) : undefined;
}

/**
 * Unified harness adapter contract, `AdapterRunner`, and registry-driven `MultiRunner` builder.
 * See specs/worker-runners "Runner descriptor registry and harness adapter".
 */
import path from 'node:path';
import type { Config } from '../config.js';
import type { Resolved } from '../runs/resolve.js';
import type { Launch } from '../state/store.js';
import { composeAllowedTools } from '../toolchain/tools.js';
import { classifyClaudeFailure, ClaudeCodeRunner, parseUsage } from './claude-code.js';
import { classifyCodexFailure, CodexRunner, parseCodexUsage } from './codex.js';
import { DEFAULT_CODEX_COMMAND, DEFAULT_OPENCODE_COMMAND } from './command.js';
import { MultiRunner } from './multi.js';
import { classifyOpenCodeFailure, OpenCodeRunner, parseOpenCodeUsage } from './opencode.js';
import { RUNNER_DESCRIPTORS, type RunnerKind } from './registry.js';
import type { AgentRunner, RunnerFailure, SpawnResult, Usage } from './runner.js';
import type { ShimSpec } from './shim-command.js';
import { SubprocessRunner, type SubprocessRunnerOptions } from './subprocess.js';

export interface HarnessSpawnPreparation {
  env: Record<string, string>;
  shimAnnounces?: boolean;
}

export interface HarnessAdapter {
  readonly kind: RunnerKind;
  prepare(launch: Launch, env: Record<string, string>): Promise<HarnessSpawnPreparation>;
  compose?(launch: Launch): string;
  readUsage?(launch: Launch): Promise<Usage | undefined>;
  readFailure?(launch: Launch): Promise<RunnerFailure | undefined>;
  cleanup?(launch: Launch): Promise<void>;
}

/**
 * Generic `SubprocessRunner` driven by a `HarnessAdapter`.
 */
export class AdapterRunner extends SubprocessRunner {
  constructor(
    readonly adapter: HarnessAdapter,
    opts: Omit<SubprocessRunnerOptions, 'compose' | 'command'> & { command?: string | (() => string) },
  ) {
    super({
      ...opts,
      command: opts.command ?? '',
      ...(adapter.compose ? { compose: (launch) => adapter.compose!(launch) } : {}),
    });
  }

  async spawn(launch: Launch, env: Record<string, string>): Promise<SpawnResult> {
    const prep = await this.adapter.prepare(launch, env);
    try {
      const res = await super.spawn(launch, prep.env);
      return { ...res, ...(prep.shimAnnounces !== undefined ? { shimAnnounces: prep.shimAnnounces } : {}) };
    } catch (err) {
      await this.adapter.cleanup?.(launch);
      throw err;
    }
  }

  override async reap(launch: Launch): Promise<void> {
    try {
      await super.reap(launch);
    } finally {
      await this.adapter.cleanup?.(launch);
    }
  }

  async readUsage(launch: Launch): Promise<Usage | undefined> {
    return this.adapter.readUsage?.(launch);
  }

  async readFailure(launch: Launch): Promise<RunnerFailure | undefined> {
    return this.adapter.readFailure?.(launch);
  }
}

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
  return parseUsage(text);
}

/** Classify a log failure from combined stdout/stderr text using `kind`'s classifier. */
export function classifyFailureByKind(kind: string | undefined, text: string): RunnerFailure | undefined {
  if (!text.trim()) return undefined;
  if (kind === 'codex') return classifyCodexFailure(text);
  if (kind === 'opencode') return classifyOpenCodeFailure(text);
  return classifyClaudeFailure(text);
}

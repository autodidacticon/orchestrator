/**
 * Claude Code runner: headless `claude -p` in the launch worktree with the brief
 * on stdin and a per-launch MCP config pointing at the shim, which carries the
 * launch token in its environment.
 */
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Launch } from '../state/store.js';
import { logPath, SubprocessRunner, type SubprocessRunnerOptions } from './subprocess.js';
import { LIMIT, type LimitFailure, providerLimitOf } from '../limits/index.js';
import type { RunnerFailure, SpawnResult, TokenUsage, Usage } from './runner.js';
import { isAnnouncingShim, shimCommand, shimEnv, type ShimSpec } from './shim-command.js';

export { DEFAULT_CLAUDE_COMMAND } from './command.js';
export { shimCommand } from './shim-command.js';

export interface ClaudeCodeRunnerOptions extends SubprocessRunnerOptions {
  retryWindowMs: number;
  shim?: ShimSpec;
}

export class ClaudeCodeRunner extends SubprocessRunner {
  constructor(private readonly ccOpts: ClaudeCodeRunnerOptions) {
    super(ccOpts);
  }

  async spawn(launch: Launch, env: Record<string, string>, admit?: () => boolean): Promise<SpawnResult> {
    const orchDir = path.join(launch.worktree, '.orchestrator');
    await mkdir(orchDir, { recursive: true });
    const shim = this.ccOpts.shim ?? shimCommand();
    const mcp = {
      mcpServers: {
        orchestrator: {
          command: shim.command,
          args: shim.args,
          env: shimEnv(launch, env, this.ccOpts.retryWindowMs),
        },
      },
    };
    // The file carries the launch token; mode applies only on create, so chmod covers a rewrite. See specs/agent-protocol "Launch token scoping".
    const mcpPath = path.join(orchDir, 'mcp.json');
    await writeFile(mcpPath, JSON.stringify(mcp, null, 2), { encoding: 'utf8', mode: 0o600 });
    await chmod(mcpPath, 0o600);
    // Do not inherit a parent Claude Code session's marker; the agent is its own session.
    const res = await super.spawn(launch, { ...env, CLAUDECODE: '', CLAUDE_CODE_ENTRYPOINT: '' }, admit);
    return { ...res, shimAnnounces: isAnnouncingShim(shim) };
  }

  /** `claude -p --output-format json` prints one JSON object at the end of its output. See specs/health-monitoring "Usage accounting". */
  async readUsage(launch: Launch): Promise<Usage | undefined> {
    const text = await readFile(logPath(this.ccOpts.logDir, launch.launchId), 'utf8').catch(() => '');
    return parseUsage(text);
  }

  /** Why the launch ended without a report, when Claude's output names an auth, model, flag, or MCP error. */
  async readFailure(launch: Launch): Promise<RunnerFailure | undefined> {
    const text = await readFile(logPath(this.ccOpts.logDir, launch.launchId), 'utf8').catch(() => undefined);
    return text === undefined ? undefined : classifyClaudeFailure(text);
  }
}

export type ClaudeFailureReason = 'unknownModel' | 'authFailed' | 'unknownFlag' | 'mcpStartupFailed' | 'permissionDenied';

const CLAUDE_UNKNOWN_FLAG = /\bunknown (option|flag)\b|\bunrecognized (option|flag)\b|\bunexpected argument\s+'-[^']*'\s+found\b/i;
const CLAUDE_UNKNOWN_MODEL = /model\b.*\b(does not exist|not found|is not supported|unknown)|unknown model|model_not_found|invalid_model/i;
const CLAUDE_AUTH_FAILED = /\b401\b|unauthori[sz]ed|not logged in|claude login|invalid api key|api key\b.*\b(missing|invalid|not set)|authentication (failed|error|required)/i;
const CLAUDE_MCP_STARTUP = /mcp server\b.*\b(failed to start|failed to connect|failed to initiali[sz]e)/i;
const CLAUDE_PERMISSION_DENIED = /\bpermission denied\b|tool\b.*\bis not allowed\b/i;

/** The provider error a final output line carries: only the CLI's JSON error result, never a plain line another process could have printed. */
function terminalErrorOf(line: string): string | undefined {
  if (!line.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed['is_error'] === true && typeof parsed['result'] === 'string') return parsed['result'];
    return typeof parsed['error'] === 'string' ? parsed['error'] : undefined;
  } catch {
    return undefined;
  }
}

export function classifyClaudeFailure(text: string): { reason: ClaudeFailureReason; detail?: string } | LimitFailure | undefined {
  const tail = text.length > 256 * 1024 ? text.slice(text.length - 256 * 1024) : text;
  const lines = tail
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const candidates: string[] = [];
  for (const line of lines) {
    if (line.startsWith('{')) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed['is_error'] === true && typeof parsed['result'] === 'string') candidates.push(parsed['result']);
        else if (typeof parsed['error'] === 'string') candidates.push(parsed['error']);
      } catch {
        candidates.push(line);
      }
    } else {
      candidates.push(line);
    }
  }
  for (const [reason, re] of [
    ['mcpStartupFailed', CLAUDE_MCP_STARTUP],
    ['unknownFlag', CLAUDE_UNKNOWN_FLAG],
    ['authFailed', CLAUDE_AUTH_FAILED],
    ['unknownModel', CLAUDE_UNKNOWN_MODEL],
    ['permissionDenied', CLAUDE_PERMISSION_DENIED],
  ] as const) {
    const hit = candidates.find((c) => re.test(c));
    if (hit) return { reason, detail: hit.split('\n')[0]?.trim() ?? hit };
  }
  // INVARIANT: only a final JSON error result is a provider limit; a plain line shares the log with tool and agent output and stays an ordinary failure.
  const lastLine = lines[lines.length - 1];
  const terminal = lastLine === undefined ? undefined : terminalErrorOf(lastLine);
  return terminal && LIMIT.test(terminal) ? providerLimitOf(terminal.split('\n').find((l) => LIMIT.test(l)) ?? terminal) : undefined;
}

/**
 * The last JSON object in a log that carries cost or turn counts; undefined when there is none.
 * Candidates are tried in two passes, each from the end and each at most PARSE_TRIES times: first every `{`
 * that starts a line (so a one-line result object is found at once, whatever it holds), then every `{`.
 * See specs/health-monitoring "Usage accounting".
 */
export function parseUsage(text: string): Usage | undefined {
  const tail = text.length > 256 * 1024 ? text.slice(text.length - 256 * 1024) : text;
  const lineStart = (i: number) => i === 0 || tail[i - 1] === '\n';
  for (const pass of [lineStart, () => true]) {
    let attempts = 0;
    for (let i = tail.lastIndexOf('{'); i >= 0 && attempts < PARSE_TRIES; i = i > 0 ? tail.lastIndexOf('{', i - 1) : -1) {
      if (!pass(i)) continue;
      attempts++;
      const usage = usageAt(tail, i);
      if (usage) return usage;
    }
  }
  return undefined;
}

const PARSE_TRIES = 200;

function usageAt(tail: string, i: number): Usage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(tail.slice(i).trim());
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const o = parsed as Record<string, unknown>;
  const num = (k: string) => (typeof o[k] === 'number' && Number.isFinite(o[k]) ? (o[k] as number) : undefined);
  const costUsd = num('total_cost_usd');
  const durationMs = num('duration_ms');
  const turns = num('num_turns');
  if (costUsd === undefined && durationMs === undefined && turns === undefined) return undefined;
  return { costUsd, turns, durationMs, tokens: parseTokens(o['usage']), source: 'claude-code' };
}

/**
 * Claude's `usage` object as runner-neutral tokens. Claude's `input_tokens` excludes cache reads and
 * cache writes, so cache reads are added to `input` (the pricing formula treats `cachedInput` as part
 * of `input`) and cache writes stay apart. See specs/health-monitoring "Run cost budget".
 */
function parseTokens(v: unknown): TokenUsage | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const u = v as Record<string, unknown>;
  const num = (k: string) => (typeof u[k] === 'number' && Number.isFinite(u[k]) && (u[k] as number) >= 0 ? (u[k] as number) : undefined);
  const input = num('input_tokens');
  const output = num('output_tokens');
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = num('cache_read_input_tokens');
  const cacheWrite = num('cache_creation_input_tokens');
  const tokens: TokenUsage = { input: input + (cacheRead ?? 0), output };
  if (cacheRead !== undefined) tokens.cachedInput = cacheRead;
  if (cacheWrite !== undefined) tokens.cacheWriteInput = cacheWrite;
  return tokens;
}

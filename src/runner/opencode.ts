/**
 * OpenCode runner: `opencode run --format json` in the launch worktree with the
 * brief on stdin as the whole message. The orchestrator shim, the permission
 * ruleset, and snapshots off are passed per launch through OPENCODE_CONFIG_CONTENT,
 * which outranks a repository's own opencode.json. The MCP child inherits the
 * agent environment, so the launch token is neither on argv nor in a config. See
 * specs/worker-runners "OpenCode runner command composition" and "OpenCode usage parsing".
 */
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Launch } from '../state/store.js';
import type { OpenCodeDataDir, OpenCodePermission } from './selection.js';
import { DEFAULT_OPENCODE_COMMAND } from './command.js';
import { fixedSlots, logPath, SubprocessRunner, substitute, type SubprocessRunnerOptions } from './subprocess.js';
import type { RunnerFailure, SpawnResult, Usage } from './runner.js';
import { isAnnouncingShim, shimCommand, shimEnv, type ShimSpec } from './shim-command.js';
import { allowedEnv } from '../runs/childEnv.js';
import {
  classifyOpenCodeFailure,
  OPENCODE_MCP_ID,
  OPENCODE_USAGE_LINE_CAP,
  parseOpenCodeUsage,
  readOpenCodeUsage,
  type OpenCodeFailureReason,
} from './opencode-parse.js';
import {
  claimedOpenCodeRoute,
  claimNeedsOpenCodeRoute,
  openCodeTemplateProgram,
  readResolvedOpenCodeConfig,
  resolvedConfigProblems,
  routeCommandProblem,
  type OpenCodeClaimFacts,
  type OpenCodeRoute,
  type OpenCodeRouteMaterial,
  type RouteInventoryEntry,
} from './opencode-policy.js';

export {
  classifyOpenCodeFailure,
  DEFAULT_OPENCODE_COMMAND,
  OPENCODE_MCP_ID,
  OPENCODE_USAGE_LINE_CAP,
  parseOpenCodeUsage,
  readOpenCodeUsage,
  type OpenCodeFailureReason,
};
export {
  OPENCODE_ADAPTER_REVISION,
  OPENCODE_ROUTE_MATERIAL_PROTOCOL,
  capturedRequestProblems,
  claimedOpenCodeRoute,
  claimNeedsOpenCodeRoute,
  openCodeRoute,
  openCodeRouteForClaim,
  openCodeRouteMaterialFromText,
  openCodeTemplateProgram,
  parseOpenCodeRouteMaterial,
  readResolvedOpenCodeConfig,
  resolvedConfigProblems,
  routeCommandProblem,
  type ClaimedOpenCodeProfile,
  type OpenCodeClaimFacts,
  type OpenCodeRoute,
  type OpenCodeRouteInput,
  type OpenCodeRouteMaterial,
  type RouteInventoryEntry,
} from './opencode-policy.js';

/** A bound OpenCode launch the worker refuses to start: nothing of the agent has run. `detail` says why. */
export class OpenCodeRouteRefused extends Error {
  constructor(readonly detail: string) {
    super(`the worker cannot enforce the bound OpenCode route: ${detail}`);
    this.name = 'OpenCodeRouteRefused';
  }
}

type ResolveConfig = (cwd: string, env: Record<string, string | undefined>) => Promise<Record<string, unknown>>;

/** What `enforceClaimedOpenCodeRoute` needs: the claim's facts, the worker's own material, and the launch it would run. */
export interface ClaimedRouteLaunch {
  claim: OpenCodeClaimFacts;
  worker: { material?: OpenCodeRouteMaterial; inventory?: readonly RouteInventoryEntry[] };
  launch: Pick<Launch, 'worktree' | 'launchId' | 'taskId' | 'model' | 'effort'> & { checkCommand?: string };
  settings: OpenCodeSettings;
  allowedTools: readonly string[];
  maxWaitMs: number;
  /** The command template; unset is DEFAULT_OPENCODE_COMMAND. */
  template?: string;
  /** The stdin file for {brief}; unset is `.orchestrator/brief.md`. */
  brief?: string;
  shim?: ShimSpec;
  /** The exact environment the agent will get, given the launch's additions (OPENCODE_CONFIG_CONTENT and the data dirs). */
  childEnv: (extra: Record<string, string>) => Record<string, string | undefined>;
  /** The verifier (a work loop passes the one of the module it loaded); unset is `verifyOpenCodeRoute`. */
  verify?: typeof verifyOpenCodeRoute;
  /** Reads OpenCode's resolved configuration; unset runs the template's own program as `<program> debug config --pure`. */
  resolveConfig?: ResolveConfig;
}

/** A launch whose route has been built and verified (or a legacy launch with no route), ready to spawn. */
export interface EnforcedOpenCodeLaunch {
  route?: OpenCodeRoute;
  /** The launch's additions to the agent environment. */
  extra: Record<string, string>;
  /** The environment the check ran with: spawn the agent with exactly this. */
  env: Record<string, string | undefined>;
  command: string;
}

/**
 * The gate a pull worker passes before it starts a claimed OpenCode launch.
 * See specs/worker-runners "OpenCode runner command composition".
 */
export async function enforceClaimedOpenCodeRoute(o: ClaimedRouteLaunch): Promise<EnforcedOpenCodeLaunch> {
  const template = o.template ?? DEFAULT_OPENCODE_COMMAND;
  const checkCommand = o.launch.checkCommand;
  if (!claimNeedsOpenCodeRoute(o.claim)) {
    const config = openCodeConfig(o.settings, o.allowedTools, o.maxWaitMs, o.shim, checkCommand);
    const extra = await prepareOpenCodeLaunch(o.launch, o.settings, config);
    return { extra, env: o.childEnv(extra), command: composeOpenCodeCommand(o.launch, { template, settings: o.settings, ...(o.brief ? { brief: o.brief } : {}) }) };
  }
  const r = claimedOpenCodeRoute(o.claim, o.worker);
  if (!r.ok) throw new OpenCodeRouteRefused(r.detail);
  const route = r.route!;
  if (!o.settings.pure) throw new OpenCodeRouteRefused(`opencode route ${route.model}: a bound route runs only under runner.opencode.pure`);
  const prog = openCodeTemplateProgram(template);
  if (!prog.ok) throw new OpenCodeRouteRefused(prog.detail);
  let command: string;
  try {
    command = composeOpenCodeCommand(o.launch, { template, settings: o.settings, route, ...(o.brief ? { brief: o.brief } : {}) });
  } catch (e) {
    throw new OpenCodeRouteRefused((e as Error).message);
  }
  const config = openCodeConfig(o.settings, o.allowedTools, o.maxWaitMs, o.shim, checkCommand, route);
  const extra = await prepareOpenCodeLaunch(o.launch, o.settings, config);
  const env = o.childEnv(extra);
  const resolveConfig = o.resolveConfig ?? ((cwd: string, e: Record<string, string | undefined>) => readResolvedOpenCodeConfig(cwd, e, { command: prog.program }));
  try {
    await (o.verify ?? verifyOpenCodeRoute)({ worktree: o.launch.worktree, env, settings: o.settings, route, resolveConfig });
  } catch (e) {
    throw new OpenCodeRouteRefused((e as Error).message);
  }
  return { route, extra, env, command };
}

/**
 * Verify that `runner.opencode.pure` is enabled and OpenCode's resolved configuration matches `route`.
 */
export async function verifyOpenCodeRoute(o: {
  worktree: string;
  env: Record<string, string | undefined>;
  settings: Pick<OpenCodeSettings, 'pure'>;
  route: OpenCodeRoute;
  resolveConfig?: (cwd: string, env: Record<string, string | undefined>) => Promise<Record<string, unknown>>;
}): Promise<void> {
  const { route } = o;
  if (!o.settings.pure) throw new Error(`opencode route ${route.model}: a bound route runs only under runner.opencode.pure`);
  let resolved: Record<string, unknown>;
  try {
    resolved = await (o.resolveConfig ?? readResolvedOpenCodeConfig)(o.worktree, o.env);
  } catch (e) {
    throw new Error(`opencode route ${route.model}: the resolved configuration could not be read (${(e as Error).message})`);
  }
  const problems = resolvedConfigProblems(resolved, route);
  if (problems.length) throw new Error(`opencode route ${route.model}: ${problems.join('; ')}`);
}

/** The `runner.opencode` keys this runner reads at every spawn. */
export interface OpenCodeSettings {
  permission: OpenCodePermission;
  dataDir: OpenCodeDataDir;
  ignoreUserConfig: boolean;
  pure: boolean;
  snapshots: boolean;
  /** The MCP call timeout; unset is a minute above maxWaitMs. */
  toolTimeoutMs?: number;
}

export interface OpenCodeRunnerOptions extends SubprocessRunnerOptions {
  /** Read at every spawn, so a change to `runner.opencode` reaches the next launch. */
  settings: () => OpenCodeSettings;
  /** The daemon's long-poll ceiling for `block`; the MCP call timeout is sized above it. */
  maxWaitMs: number;
  retryWindowMs: number;
  shim?: ShimSpec;
  route?: (launch: Launch) => OpenCodeRoute | undefined;
  resolveConfig?: (cwd: string, env: Record<string, string | undefined>) => Promise<Record<string, unknown>>;
}

/** The value OPENCODE_CONFIG_CONTENT carries; the same JSON is written to `.orchestrator/opencode.json`. */
export interface OpenCodeConfig {
  $schema: string;
  mcp: Record<string, { type: 'local'; command: string[]; enabled: true; timeout: number }>;
  snapshots?: false;
  share: 'disabled';
  permission: Record<string, unknown>;
  provider?: Record<string, Record<string, unknown>>;
  small_model?: string;
  agent?: Record<string, Record<string, unknown>>;
}

/**
 * The MCP call timeout in ms: the configured one, else a minute above the long-poll ceiling.
 */
export function openCodeToolTimeoutMs(settings: Pick<OpenCodeSettings, 'toolTimeoutMs'>, maxWaitMs: number): number {
  return settings.toolTimeoutMs ?? maxWaitMs + 60_000;
}

/**
 * OpenCode bash patterns for the derived allow rules: `Bash(x:*)` is `x *`, `Bash(x)` is `x`.
 */
export function bashPatterns(allowedTools: readonly string[]): string[] {
  const out: string[] = [];
  for (const rule of allowedTools) {
    const m = /^Bash\((.+)\)$/.exec(rule);
    if (!m) continue;
    const body = (m[1] as string).trim();
    out.push(body.endsWith(':*') ? `${body.slice(0, -2)} *` : body);
  }
  return out;
}

/**
 * The bash patterns that let a check command run: one per simple command node.
 */
export function checkCommandPatterns(checkCommand: string | undefined): string[] {
  if (!checkCommand) return [];
  const out: string[] = [];
  for (const p of splitCommands(checkCommand)) if (!isGlobOnly(p) && !out.includes(p)) out.push(p);
  return out;
}

function isGlobOnly(pattern: string): boolean {
  return /^[\s*?]*$/.test(pattern);
}

function substitutionEnd(s: string, i: number): number {
  let depth = 1;
  let quote: string | undefined;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && quote !== "'") i++;
    else if (quote) {
      if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i + 1;
  }
  return s.length;
}

function backtickEnd(s: string, i: number): number {
  for (; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '`') return i + 1;
  }
  return s.length;
}

function heredocsEnd(s: string, i: number, docs: readonly { word: string; strip: boolean }[]): number {
  for (const doc of docs) {
    while (i < s.length) {
      const nl = s.indexOf('\n', i);
      const end = nl < 0 ? s.length : nl;
      const line = s.slice(i, end);
      i = end + 1;
      if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.word) break;
    }
  }
  return Math.min(i, s.length);
}

function splitCommands(s: string): string[] {
  const out: string[] = [];
  let inner: string[] = [];
  let cur = '';
  let quote: string | undefined;
  let heredocs: { word: string; strip: boolean }[] = [];
  const flush = () => {
    let seg = cur.trim();
    if (/^\{(\s|$)/.test(seg)) seg = seg.slice(1).trim();
    if (seg && !/^\}(\s|$)/.test(seg)) out.push(seg);
    out.push(...inner);
    inner = [];
    cur = '';
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    const next = s[i + 1];
    if (c === '\\' && quote !== "'") {
      cur += c + (next ?? '');
      i++;
    } else if (quote === "'") {
      if (c === quote) quote = undefined;
      cur += c;
    } else if (c === '$' && next === '(' && s[i + 2] === '(') {
      const end = substitutionEnd(s, i + 2);
      cur += s.slice(i, end);
      i = end - 1;
    } else if ((c === '$' && next === '(') || (!quote && (c === '<' || c === '>') && next === '(')) {
      const end = substitutionEnd(s, i + 2);
      inner.push(...splitCommands(s.slice(i + 2, end - 1)));
      cur += s.slice(i, end);
      i = end - 1;
    } else if (c === '`') {
      const end = backtickEnd(s, i + 1);
      inner.push(...splitCommands(s.slice(i + 1, end - 1)));
      cur += s.slice(i, end);
      i = end - 1;
    } else if (quote) {
      if (c === quote) quote = undefined;
      cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === '#' && (cur === '' || /\s$/.test(cur))) {
      while (i + 1 < s.length && s[i + 1] !== '\n') i++;
    } else if (c === '<' && next === '<' && s[i + 2] === '<') {
      cur += '<<<';
      i += 2;
    } else if (c === '<' && next === '<') {
      let j = i + 2;
      const strip = s[j] === '-';
      if (strip) j++;
      while (s[j] === ' ' || s[j] === '\t') j++;
      let word = '';
      while (j < s.length && !/[\s;&|<>()]/.test(s[j] as string)) {
        const w = s[j] as string;
        if (w === "'" || w === '"') {
          const close = s.indexOf(w, j + 1);
          const stop = close < 0 ? s.length : close;
          word += s.slice(j + 1, stop);
          j = stop + 1;
        } else if (w === '\\') {
          word += s[j + 1] ?? '';
          j += 2;
        } else {
          word += w;
          j++;
        }
      }
      if (word) heredocs.push({ word, strip });
      cur += s.slice(i, j);
      i = j - 1;
    } else if (c === '\n' && heredocs.length) {
      flush();
      i = heredocsEnd(s, i + 1, heredocs) - 1;
      heredocs = [];
    } else if (c === '&' && next === '&') {
      flush();
      i++;
    } else if (c === '&' && (next === '>' || /[<>]$/.test(cur))) {
      cur += c;
    } else if (c === '|' && cur.endsWith('>')) {
      cur += c;
    } else if (c === '|') {
      flush();
      if (next === '|' || next === '&') i++;
    } else if (c === '&' || c === ';' || c === '\n' || c === '(' || c === ')') {
      flush();
    } else {
      cur += c;
    }
  }
  flush();
  return out;
}

/**
 * The OpenCode permission ruleset for `derived` or `allow`.
 */
export function openCodePermission(permission: OpenCodePermission, allowedTools: readonly string[], checkCommand?: string): Record<string, unknown> {
  if (permission === 'allow') return { '*': 'allow' };
  const bash: Record<string, string> = { '*': 'deny', 'git *': 'allow' };
  for (const p of [...bashPatterns(allowedTools), ...checkCommandPatterns(checkCommand)]) if (!isGlobOnly(p)) bash[p] = 'allow';
  return {
    '*': 'deny',
    read: 'allow',
    glob: 'allow',
    grep: 'allow',
    list: 'allow',
    edit: 'allow',
    write: 'allow',
    bash,
    [`${OPENCODE_MCP_ID}_*`]: 'allow',
  };
}

/**
 * The per-launch OpenCode config passed through `OPENCODE_CONFIG_CONTENT`.
 */
export function openCodeConfig(
  settings: OpenCodeSettings,
  allowedTools: readonly string[],
  maxWaitMs: number,
  shim: ShimSpec = shimCommand(),
  checkCommand?: string,
  route?: OpenCodeRoute,
): OpenCodeConfig {
  return {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      [OPENCODE_MCP_ID]: { type: 'local', command: [shim.command, ...shim.args], enabled: true, timeout: openCodeToolTimeoutMs(settings, maxWaitMs) },
    },
    ...(settings.snapshots ? {} : { snapshots: false as const }),
    share: 'disabled',
    permission: openCodePermission(settings.permission, allowedTools, checkCommand),
    ...(route ? { provider: { [route.servingProvider]: route.providerBlock }, small_model: route.smallModel, agent: route.agentBlock } : {}),
  };
}

export function openCodeConfigPath(worktree: string): string {
  return path.join(worktree, '.orchestrator', 'opencode.json');
}

/**
 * Write `.orchestrator/opencode.json` (0600) and return the launch's environment additions.
 */
export async function prepareOpenCodeLaunch(launch: Pick<Launch, 'worktree'>, settings: OpenCodeSettings, config: OpenCodeConfig): Promise<Record<string, string>> {
  const orchDir = path.join(launch.worktree, '.orchestrator');
  await mkdir(orchDir, { recursive: true });
  const json = JSON.stringify(config);
  const file = openCodeConfigPath(launch.worktree);
  await writeFile(file, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  await chmod(file, 0o600);
  const env: Record<string, string> = { OPENCODE_CONFIG_CONTENT: json };
  if (settings.dataDir === 'launch') {
    const dir = path.join(orchDir, 'opencode-data');
    await mkdir(dir, { recursive: true });
    env['XDG_DATA_HOME'] = dir;
  }
  if (settings.ignoreUserConfig) {
    const dir = path.join(orchDir, 'opencode-config');
    await mkdir(dir, { recursive: true });
    env['XDG_CONFIG_HOME'] = dir;
  }
  return env;
}

/** The slots the OpenCode template carries beyond the subprocess runner's fixed set. */
export function openCodeSlots(launch: Pick<Launch, 'effort'>, settings: Pick<OpenCodeSettings, 'pure'>): Record<string, string> {
  return {
    pure: settings.pure ? '--pure' : '',
    variant: launch.effort ? `--variant ${launch.effort}` : '',
  };
}

/** What `composeOpenCodeCommand` needs beyond the launch. */
export interface OpenCodeCommandPolicy {
  template?: string;
  settings: Pick<OpenCodeSettings, 'pure'>;
  brief?: string;
  route?: OpenCodeRoute;
}

/**
 * The `opencode run` shell command for a launch. See specs/worker-runners "OpenCode runner command composition".
 */
export function composeOpenCodeCommand(launch: Pick<Launch, 'worktree' | 'launchId' | 'taskId' | 'model' | 'effort'>, policy: OpenCodeCommandPolicy): string {
  const template = policy.template ?? DEFAULT_OPENCODE_COMMAND;
  if (policy.route) {
    const problem = routeCommandProblem(policy.route, launch, template, policy.settings.pure);
    if (problem) throw new Error(`opencode route ${policy.route.model}: ${problem}`);
  }
  return substitute(template, {
    ...fixedSlots(launch),
    ...(policy.brief ? { brief: policy.brief } : {}),
    allowedTools: '',
    ...openCodeSlots(launch, policy.settings),
  });
}

/** The check command the launch's brief.json names, if any; the derived ruleset allows it. */
export async function briefCheckCommand(worktree: string): Promise<string | undefined> {
  try {
    const v = (JSON.parse(await readFile(path.join(worktree, '.orchestrator', 'brief.json'), 'utf8')) as { checkCommand?: unknown }).checkCommand;
    return typeof v === 'string' && v.trim() ? v : undefined;
  } catch {
    return undefined;
  }
}

export class OpenCodeRunner extends SubprocessRunner {
  constructor(private readonly ocOpts: OpenCodeRunnerOptions) {
    super({
      ...ocOpts,
      compose: (launch) => {
        const template = typeof ocOpts.command === 'function' ? ocOpts.command() : ocOpts.command;
        const route = ocOpts.route?.(launch);
        return composeOpenCodeCommand(launch, { template, settings: ocOpts.settings(), ...(route ? { route } : {}) });
      },
    });
  }

  async spawn(launch: Launch, env: Record<string, string>): Promise<SpawnResult> {
    const settings = this.ocOpts.settings();
    const route = this.ocOpts.route?.(launch);
    if (route && !settings.pure) throw new Error(`opencode route ${route.model}: a bound route runs only under runner.opencode.pure`);
    const config = openCodeConfig(settings, this.ocOpts.allowedTools?.() ?? [], this.ocOpts.maxWaitMs, this.ocOpts.shim, await briefCheckCommand(launch.worktree), route);
    const extra = await prepareOpenCodeLaunch(launch, settings, config);
    const childEnv = { ...env, ...shimEnv(launch, env, this.ocOpts.retryWindowMs), ...extra };
    if (route) {
      const merged: Record<string, string | undefined> = { ...allowedEnv('runner'), ...this.ocOpts.extraEnv, ...childEnv };
      for (const k of Object.keys(merged)) if (merged[k] === '') delete merged[k];
      await verifyOpenCodeRoute({ worktree: launch.worktree, env: merged, settings, route, ...(this.ocOpts.resolveConfig ? { resolveConfig: this.ocOpts.resolveConfig } : {}) });
    }
    const res = await super.spawn(launch, childEnv);
    return { ...res, shimAnnounces: isAnnouncingShim(this.ocOpts.shim) };
  }

  async readUsage(launch: Launch): Promise<Usage | undefined> {
    return readOpenCodeUsage(logPath(this.ocOpts.logDir, launch.launchId)).catch(() => undefined);
  }

  async readFailure(launch: Launch): Promise<RunnerFailure | undefined> {
    const text = await readFile(logPath(this.ocOpts.logDir, launch.launchId), 'utf8').catch(() => undefined);
    return text === undefined ? undefined : classifyOpenCodeFailure(text);
  }
}

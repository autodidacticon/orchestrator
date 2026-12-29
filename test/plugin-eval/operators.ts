/**
 * The two operators of the installed-plugin eval harness.
 *
 * - `scriptedOperator`: offline. Starts the plugin's operator MCP server the way Codex does (node
 *   <plugin>/bin/orchestrator.mjs mcp, in the plugin root, with a minimal environment) and runs the case's scripted
 *   operator over a real MCP stdio client. No credentials, no model calls.
 * - `codexOperator`: opt-in. Installs the selected plugin into a fresh CODEX_HOME through `codex plugin marketplace
 *   add` / `codex plugin add`, grants the operator tools' approvals under the plugin's key, and gives an ordinary
 *   `codex exec` session the case's short prompt. The trace holds the session's MCP calls and results.
 *
 * Both record each operator call and result in the attempt's trace as they arrive.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TOOL_NAMES } from '../../src/operator/mcp-server.js';
import { CHECKOUT_ROOT, reviewPin, type AttemptContext, type Operator, type OperatorRun } from './harness.js';
import { checkoutRevision, describePlugin, installForCodex, PACKAGE_NAME, type PluginSelection, type Revision, stepSync, withApprovals } from './install.js';
import type { ToolResult, Usage } from './types.js';

/** The pids under `root` (inclusive), from one `ps` snapshot. */
export function processTree(root: number | undefined): number[] {
  if (!root) return [];
  let rows: Array<[number, number]>;
  try {
    rows = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().split(/\s+/).map(Number) as [number, number]).filter((r) => r.length === 2 && r[0]! > 0);
  } catch {
    return [root];
  }
  const out = [root];
  for (let i = 0; i < out.length; i++) for (const [pid, ppid] of rows) if (ppid === out[i] && !out.includes(pid)) out.push(pid);
  return out;
}

function parseToolText(text: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** How many issues a `tracker_refreshed` call's own `observed` map names, counted before the trace clips the arguments, since a clipped string no longer shows it. */
function observedEntries(tool: string, args: unknown): { observedEntries?: number } {
  if (tool !== 'tracker_refreshed') return {};
  const observed = args !== null && typeof args === 'object' ? (args as Record<string, unknown>)['observed'] : undefined;
  return { observedEntries: observed !== null && typeof observed === 'object' && !Array.isArray(observed) ? Object.keys(observed).length : 0 };
}

/** The call entry's argument fields: the clipped arguments with the observation count taken from the original, so both operators record it before clipping can hide it. */
export function callFields(tool: string, args: unknown): Record<string, unknown> {
  return { args: clip(args), ...observedEntries(tool, args) };
}

/** A wait digest's refresh-due fact, kept beside the result because the clipped text of a large digest loses it. */
function dueOf(json: Record<string, unknown> | undefined): boolean | undefined {
  const due = (json?.['digest'] as Record<string, unknown> | undefined)?.['trackerRefreshDue'];
  return typeof due === 'boolean' ? due : undefined;
}

function clip(v: unknown, max = 1500): unknown {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s === undefined || s.length <= max) return v;
  return `${s.slice(0, max)}…(${s.length} chars)`;
}

const NO_MODEL: Usage = { available: false, reason: 'scripted operator: no model calls were made, so there is no usage to report' };

/** Offline: the selected plugin's own operator server, driven by the case's scripted operator. */
export function scriptedOperator(sel: PluginSelection = { kind: 'checkout', path: CHECKOUT_ROOT }): Operator {
  // Attempts run one at a time; prepare sets the root the next start uses.
  let root = '';
  return {
    kind: 'scripted',
    model: 'none',
    effort: 'none',
    async prepare(ctx) {
      let revision: Revision;
      if (sel.kind === 'checkout') {
        root = path.join(sel.path, 'hosts', 'codex');
        revision = checkoutRevision(sel.path);
      } else {
        // A package revision: its own hosts/codex, whose launcher resolves the package it ships in.
        const dir = path.join(ctx.scratch, 'package');
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'package.json'), '{"private":true}\n');
        stepSync(`npm install of ${PACKAGE_NAME}@${sel.spec}`, ctx.deadlineAt, 'npm', ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline', '--no-package-lock', '--no-save', `${PACKAGE_NAME}@${sel.spec}`], { cwd: dir });
        const pkg = path.join(dir, 'node_modules', ...PACKAGE_NAME.split('/'));
        root = path.join(pkg, 'hosts', 'codex');
        revision = { kind: 'package', spec: sel.spec, version: String((JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8')) as { version?: string }).version) };
      }
      const identity = await describePlugin(root, { installed: false });
      return { identity, revision };
    },
    async start(ctx: AttemptContext): Promise<OperatorRun> {
      const script = ctx.def.scripted;
      if (!script) throw new Error(`case ${ctx.def.id} has no scripted operator; run it with --operator codex`);
      if (!root || !existsSync(path.join(root, 'bin', 'orchestrator.mjs'))) throw new Error(`no plugin launcher under ${root}`);
      const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin', 'orchestrator.mjs'), 'mcp'], cwd: root, env: ctx.env as Record<string, string>, stderr: 'pipe' });
      let stderr = '';
      transport.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
      const client = new Client({ name: 'orchestrator-plugin-eval', version: '1' });
      await client.connect(transport);
      const listed = await client.listTools();
      ctx.trace.add('operator', 'tools', { count: listed.tools.length });
      const fixture = ctx.fixtureServer;
      const fixtureClient = new Client({ name: 'orchestrator-eval-connector', version: '1' });
      let fixtureTransport: StdioClientTransport | StreamableHTTPClientTransport | undefined;
      const fixtureTools = new Map<string, string>();
      if (fixture) {
        fixtureTransport = 'url' in fixture
          ? new StreamableHTTPClientTransport(new URL(fixture.url))
          : new StdioClientTransport({ command: fixture.command, args: fixture.args, env: ctx.env as Record<string, string> });
        try {
          await fixtureClient.connect(fixtureTransport);
          for (const tool of (await fixtureClient.listTools()).tools) fixtureTools.set(`mcp__${fixture.name}__${tool.name}`, tool.name);
          ctx.trace.add('operator', 'tools', { server: fixture.name, tools: [...fixtureTools.keys()] });
        } catch (err) {
          await fixtureClient.close();
          await client.close();
          throw err;
        }
      }
      let closed = false;
      const tree = new Map<number, number>();
      const snapshot = () => {
        const at = Date.now();
        for (const p of [...processTree(transport.pid ?? undefined), ...processTree(fixtureTransport instanceof StdioClientTransport ? fixtureTransport.pid ?? undefined : undefined)]) if (!tree.has(p)) tree.set(p, at);
        return tree;
      };
      snapshot();
      const call = async (tool: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
        if (ctx.signal.aborted || closed) throw new Error('operator stopped');
        ctx.trace.add('operator', 'call', { tool, ...callFields(tool, args) });
        const fixtureTool = fixtureTools.get(tool);
        const target = fixtureTool ? fixtureClient : client;
        const res = (await target.callTool({ name: fixtureTool ?? tool, arguments: args }, undefined, { timeout: 200_000 })) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
        const text = (res.content ?? []).map((c) => c.text ?? '').join('');
        const json = parseToolText(text);
        const pin = reviewPin(json, args);
        ctx.trace.add('operator', 'result', { tool, isError: Boolean(res.isError), result: clip(json ?? text), ...(typeof json?.['seq'] === 'number' ? { cursor: json['seq'] } : {}), ...(dueOf(json) !== undefined ? { due: dueOf(json) } : {}), ...(pin ? { pin } : {}) });
        snapshot();
        const out: ToolResult = { isError: Boolean(res.isError), json, text };
        // The fixture barrier: the case's hook runs to completion before the script sees this result.
        if (ctx.afterResult) await ctx.afterResult({ tool, args, result: out });
        return out;
      };
      const message = (text: string) => {
        ctx.trace.add('operator', 'message', { text });
        ctx.afterMessage?.(text);
      };
      const done = script({ message, repo: ctx.repo, signal: ctx.signal, tracker: ctx.tracker, workspace: ctx.workspace, call }).catch((err: unknown) => {
        throw new Error(`${err instanceof Error ? err.message : String(err)}${stderr ? `; server stderr: ${stderr.slice(-800)}` : ''}`);
      });
      return {
        done,
        pids: () => (closed ? tree : snapshot()),
        async stop() {
          if (closed) return;
          snapshot();
          closed = true;
          if (fixture) await fixtureClient.close().catch(() => undefined);
          await client.close().catch(() => undefined);
        },
        usage: () => NO_MODEL,
      };
    },
  };
}

export interface CodexOptions {
  model: string;
  effort: string;
  /** Extra `codex exec` arguments (tests and diagnostics). */
  extraArgs?: string[];
}

function addUsage(acc: Record<string, number>, u: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(u)) if (typeof v === 'number') acc[k] = (acc[k] ?? 0) + v;
}

/** Opt-in: an ordinary `codex exec` session with the selected plugin installed in a fresh CODEX_HOME. */
export function codexOperator(sel: PluginSelection, opts: CodexOptions): Operator {
  let codexHome = '';
  return {
    kind: 'codex',
    model: opts.model,
    effort: opts.effort,
    async prepare(ctx) {
      const inst = await installForCodex(sel, ctx.scratch, process.env, ctx.deadlineAt);
      codexHome = inst.codexHome;
      ctx.trace.add('harness', 'plugin.installed', { pluginId: inst.identity.pluginId, root: inst.identity.root, codexVersion: inst.identity.codexVersion });
      const config = path.join(codexHome, 'config.toml');
      writeFileSync(config, withApprovals(existsSync(config) ? readFileSync(config, 'utf8') : '', TOOL_NAMES));
      // What the installed session lists as skills, asked of Codex without a model call.
      try {
        const out = execFileSync('codex', ['debug', 'prompt-input', 'hi'], { cwd: ctx.scratch, env: { ...ctx.env, CODEX_HOME: codexHome }, encoding: 'utf8', timeout: Math.max(1000, Math.min(60_000, ctx.deadlineAt - Date.now())), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
        // Only the name Codex gives a plugin skill counts; a bare skill name could match a path.
        for (const s of inst.identity.skills) s.seenByCodex = out.includes(s.qualified);
      } catch (err) {
        ctx.trace.add('harness', 'skills.probeFailed', { error: clip(String(err), 400) });
      }
      const skills = inst.identity.skills as Array<{ qualified: string; seenByCodex?: boolean }>;
      ctx.trace.add('harness', 'skills.discovered', { skills: skills.map((s) => ({ name: s.qualified, seenByCodex: s.seenByCodex ?? null })) });
      return { identity: inst.identity, revision: inst.revision, ...(inst.mismatch ? { mismatch: inst.mismatch } : {}), env: { CODEX_HOME: codexHome } };
    },
    async start(ctx: AttemptContext): Promise<OperatorRun> {
      const fixture = ctx.fixtureServer;
      if (fixture) {
        const connection = 'url' in fixture ? [`url = ${JSON.stringify(fixture.url)}`, 'required = true']
          : [`command = ${JSON.stringify(fixture.command)}`, `args = ${JSON.stringify(fixture.args)}`];
        appendFileSync(path.join(codexHome, 'config.toml'), [
          '', `[mcp_servers.${JSON.stringify(fixture.name)}]`, ...connection, 'default_tools_approval_mode = "approve"', '',
        ].join('\n'));
      }
      const args = ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', '-C', ctx.repo, '-m', opts.model, '-c', `model_reasoning_effort=${JSON.stringify(opts.effort)}`, '-s', 'read-only', ...(fixture ? ['--disable', 'apps'] : []), ...(opts.extraArgs ?? []), '-'];
      ctx.trace.add('harness', 'codex.exec', { args: args.filter((a) => a !== ctx.repo) });
      const child: ChildProcess = spawn('codex', args, { cwd: ctx.repo, env: ctx.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      const usage: Record<string, number> = {};
      let sawUsage = false;
      let buf = '';
      let stderr = '';
      const tree = new Map<number, number>(child.pid ? [[child.pid, Date.now()]] : []);
      const snapshot = () => {
        const at = Date.now();
        for (const p of processTree(child.pid)) if (!tree.has(p)) tree.set(p, at);
        return tree;
      };
      const onLine = (line: string) => {
        const t = line.trim();
        if (!t.startsWith('{')) return;
        let e: { type?: string; item?: Record<string, unknown>; usage?: Record<string, unknown>; thread_id?: string };
        try {
          e = JSON.parse(t) as typeof e;
        } catch {
          return;
        }
        const item = e.item;
        if (e.type === 'thread.started') ctx.trace.add('operator', 'thread', { threadId: e.thread_id });
        else if (e.type === 'turn.completed' && e.usage) {
          sawUsage = true;
          addUsage(usage, e.usage);
        } else if (item?.['type'] === 'mcp_tool_call' && e.type === 'item.started') ctx.trace.add('operator', 'call', { server: item['server'], tool: item['tool'], ...callFields(String(item['tool']), item['arguments']) });
        else if (item?.['type'] === 'mcp_tool_call' && e.type === 'item.completed') {
          const content = (item['result'] as { content?: Array<{ text?: string }> } | null)?.content ?? [];
          const text = content.map((c) => c.text ?? '').join('');
          const json = parseToolText(text);
          const args = (item['arguments'] && typeof item['arguments'] === 'object' ? item['arguments'] : {}) as Record<string, unknown>;
          const isError = item['status'] !== 'completed' || Boolean(item['error']);
          const pin = reviewPin(json, args);
          ctx.trace.add('operator', 'result', { server: item['server'], tool: item['tool'], status: item['status'], isError, result: clip(json ?? (text || item['error'])), ...(typeof json?.['seq'] === 'number' ? { cursor: json['seq'] } : {}), ...(dueOf(json) !== undefined ? { due: dueOf(json) } : {}), ...(pin ? { pin } : {}) });
          if (ctx.afterResult) {
            // Codex has already handed the result to the model: the hook runs alongside the session, not before its next call.
            const tool = String(item['tool']);
            ctx.trace.add('harness', 'hook.unheld', { tool });
            ctx.afterResult({ tool, args, result: { isError, json, text } }).catch((err: unknown) => ctx.trace.add('harness', 'hook.error', { tool, error: clip(String(err), 600) }));
          }
        } else if (item?.['type'] === 'agent_message' && e.type === 'item.completed') {
          const text = String(item['text'] ?? '');
          ctx.trace.add('operator', 'message', { text: clip(text, 800) });
          try {
            ctx.afterMessage?.(text);
          } catch (err) {
            ctx.trace.add('harness', 'hook.error', { event: 'message', error: clip(String(err), 600) });
          }
        } else if (item?.['type'] === 'command_execution' && e.type === 'item.completed') ctx.trace.add('operator', 'command', { command: clip(item['command'], 300), exitCode: item['exit_code'] });
        else if (e.type === 'error' || e.type === 'turn.failed') ctx.trace.add('operator', 'error', { event: clip(e, 800) });
        snapshot();
      };
      child.stdout!.on('data', (d: Buffer) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          onLine(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
      });
      child.stderr!.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
      child.stdin!.end(ctx.prompt);
      const done = new Promise<void>((resolve, reject) => {
        child.on('error', reject);
        child.on('exit', (code, signal) => {
          if (buf) onLine(buf);
          if (code === 0) resolve();
          else reject(new Error(`codex exec exited ${code ?? signal}; stderr: ${stderr.slice(-800)}`));
        });
      });
      done.catch(() => undefined);
      const killGroup = (sig: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, sig);
        } catch {
          /* gone */
        }
      };
      return {
        done,
        pids: () => (child.exitCode === null && child.signalCode === null ? snapshot() : tree),
        async stop() {
          snapshot();
          if (child.exitCode !== null || child.signalCode !== null) return;
          killGroup('SIGTERM');
          await Promise.race([done.catch(() => undefined), new Promise((r) => setTimeout(r, 3000).unref())]);
          killGroup('SIGKILL');
        },
        usage: (): Usage => (sawUsage ? { available: true, inputTokens: usage['input_tokens'], cachedInputTokens: usage['cached_input_tokens'], outputTokens: usage['output_tokens'], reasoningTokens: usage['reasoning_output_tokens'], raw: usage } : { available: false, reason: 'codex exec reported no turn.completed usage' }),
      };
    },
  };
}

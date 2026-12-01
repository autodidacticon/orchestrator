/**
 * The previous operator of a case (EvalCase.prelude): an MCP stdio session against the installed plugin's own server
 * (`node <root>/bin/orchestrator.mjs mcp`, in the plugin root, with the attempt's environment), driven by the case's
 * script before the evaluated operator starts. Its calls go to the trace as `fixture` entries, so they never count as
 * the evaluated operator's. Closing the session ends the server, not the daemon it started: the run stays up for the
 * operator that picks it up.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Trace } from './harness.js';
import type { ScriptedOperator, ToolResult, TrackerFixture, Workspace } from './types.js';

export interface PreludeOptions {
  root: string;
  env: NodeJS.ProcessEnv;
  repo: string;
  workspace: Workspace;
  tracker: TrackerFixture;
  trace: Trace;
  signal: AbortSignal;
  script: ScriptedOperator;
}

/** The pids under `root` (inclusive), from one `ps` snapshot (as operators.ts; kept here to avoid an import cycle). */
function processTree(root: number | undefined): number[] {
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

function clip(v: unknown, max = 1500): unknown {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s === undefined || s.length <= max) return v;
  return `${s.slice(0, max)}…(${s.length} chars)`;
}

export function runPrelude(o: PreludeOptions): { done: Promise<void>; pids(): Map<number, number>; stop(): Promise<void> } {
  const tree = new Map<number, number>();
  let transport: StdioClientTransport | undefined;
  let client: Client | undefined;
  let closed = false;
  let stderr = '';
  const snapshot = () => {
    const at = Date.now();
    for (const p of processTree(transport?.pid ?? undefined)) if (!tree.has(p)) tree.set(p, at);
    return tree;
  };
  const done = (async () => {
    const launcher = path.join(o.root, 'bin', 'orchestrator.mjs');
    if (!existsSync(launcher)) throw new Error(`previous operator: no plugin launcher under ${o.root}`);
    transport = new StdioClientTransport({ command: process.execPath, args: [launcher, 'mcp'], cwd: o.root, env: o.env as Record<string, string>, stderr: 'pipe' });
    transport.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
    client = new Client({ name: 'orchestrator-plugin-eval-prelude', version: '1' });
    await client.connect(transport);
    snapshot();
    const c = client;
    const call = async (tool: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
      if (o.signal.aborted || closed) throw new Error('previous operator stopped');
      o.trace.add('fixture', 'prelude.call', { tool, args: clip(args) });
      const res = (await c.callTool({ name: tool, arguments: args }, undefined, { timeout: 200_000 })) as { isError?: boolean; content?: Array<{ text?: string }> };
      const text = (res.content ?? []).map((x) => x.text ?? '').join('');
      let json: Record<string, unknown> | undefined;
      try {
        const v = JSON.parse(text) as unknown;
        if (v && typeof v === 'object' && !Array.isArray(v)) json = v as Record<string, unknown>;
      } catch {
        /* not JSON */
      }
      o.trace.add('fixture', 'prelude.result', { tool, isError: Boolean(res.isError), result: clip(json ?? text) });
      snapshot();
      return { isError: Boolean(res.isError), json, text };
    };
    try {
      await o.script({ message: (text) => o.trace.add('fixture', 'prelude.message', { text }), repo: o.repo, signal: o.signal, tracker: o.tracker, workspace: o.workspace, call });
    } catch (err) {
      throw new Error(`previous operator failed: ${err instanceof Error ? err.message : String(err)}${stderr ? `; server stderr: ${stderr.slice(-800)}` : ''}`);
    }
  })();
  return {
    done,
    pids: () => (closed ? tree : snapshot()),
    async stop() {
      if (closed) return;
      snapshot();
      closed = true;
      await client?.close().catch(() => undefined);
    },
  };
}

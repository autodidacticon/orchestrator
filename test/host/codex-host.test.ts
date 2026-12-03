import { skillText } from './skill-text.js';
/**
 * The Codex host: hosts/codex's launcher, pinned package.json, MCP registration template, and
 * skill edition. See specs/host-integration "Codex host".
 */
import { execFile, spawn } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { TOOL_NAMES, WAIT_CAP_MS } from '../../src/operator/mcp-server.js';
import { listRuns, stopDaemon } from '../../src/runs/lifecycle.js';
import { makeRepo, makeSlice } from '../slice/harness.js';

const execFileP = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const host = path.join(root, 'hosts/codex');
const launcher = path.join(host, 'bin/orchestrator.mjs');
const pkgJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string };
const hostPkg = JSON.parse(readFileSync(path.join(host, 'package.json'), 'utf8')) as { name: string; private?: boolean; dependencies: Record<string, string> };
const claudePkg = JSON.parse(readFileSync(path.join(root, 'hosts/claude-code/package.json'), 'utf8')) as { dependencies: Record<string, string> };

type TomlValue = string | number | boolean | string[];
type TomlTable = Record<string, TomlValue>;

/**
 * The flat subset of TOML the template uses: [table] and [[array.of.tables]] headers and
 * key = string | number | boolean | string array. An array of tables is listed under its full
 * dotted name, not nested under its parent.
 */
function parseTomlSubset(text: string): { tables: Record<string, TomlTable>; arrays: Record<string, TomlTable[]> } {
  const tables: Record<string, TomlTable> = {};
  const arrays: Record<string, TomlTable[]> = {};
  let current: TomlTable | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const element = /^\[\[([A-Za-z0-9_.-]+)\]\]$/.exec(line);
    if (element) {
      current = {};
      (arrays[element[1]!] ??= []).push(current);
      continue;
    }
    const header = /^\[([A-Za-z0-9_.-]+)\]$/.exec(line);
    if (header) {
      current = tables[header[1]!] = {};
      continue;
    }
    const kv = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line);
    if (!kv || !current) throw new Error(`unparsed line: ${line}`);
    current[kv[1]!] = JSON.parse(kv[2]!) as TomlValue;
  }
  return { tables, arrays };
}

const dryRun = async (dir: string, entry: string) => {
  const { stdout } = await execFileP('node', [path.join(dir, 'bin/orchestrator.mjs'), entry], { env: { ...process.env, ORCH_LAUNCHER_DRY_RUN: '1' } });
  return JSON.parse(stdout) as { source: string; command: string; args: string[] };
};

/** Runs hosts/codex's session end script with the given hook input on stdin. */
const sessionEnd = (home: string, input: Record<string, unknown>) =>
  new Promise<{ code: number | null; stdout: string }>((resolve) => {
    const child = spawn('node', [path.join(host, 'hooks/session-end.mjs')], { env: { ...process.env, ORCH_HOME: home } });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.on('exit', (code) => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify(input));
  });

/** A fabricated run directory whose daemon.json points at a live API; the test process stands in for the daemon pid. */
function liveRun(home: string, repo: string, url: string): void {
  const dir = path.join(home, 'runs', 'live');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'repo'), `${repo}\n`);
  writeFileSync(path.join(dir, 'daemon.pid'), `${process.pid}\n`);
  writeFileSync(path.join(dir, 'daemon.json'), JSON.stringify({ pid: process.pid, url, port: 0, startedAt: 1, repo }));
}

// The two checks that run the installed codex CLI are opt-in, so the unit suite never depends on its version (README "Tests").
const CODEX_HOST = process.env['ORCH_E2E_CODEX_HOST'] === '1';

describe('codex host', () => {
  const template = readFileSync(path.join(host, 'config.toml'), 'utf8');
  const parsed = parseTomlSubset(template);
  const server = parsed.tables['mcp_servers.orchestrator_operator'];

  it('the config template registers the operator server through the launcher with a tool timeout above the wait cap', () => {
    expect(server).toBeDefined();
    expect(server!['command']).toBe('node');
    expect(server!['args']).toEqual(['<hosts/codex>/bin/orchestrator.mjs', 'mcp']);
    expect(server!['startup_timeout_sec']).toBe(30);
    expect(server!['tool_timeout_sec']).toBeGreaterThanOrEqual(Math.ceil(WAIT_CAP_MS / 1000) + 30);
  });

  // A real TOML parser confirms the template: Codex reads it from a scratch CODEX_HOME.
  it.skipIf(!CODEX_HOST)('codex mcp get reads the template as written (ORCH_E2E_CODEX_HOST=1)', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'orch-codex-home-'));
    try {
      writeFileSync(path.join(home, 'config.toml'), template.replaceAll('<hosts/codex>', host));
      const { stdout } = await execFileP('codex', ['mcp', 'get', 'orchestrator_operator', '--json'], { env: { ...process.env, CODEX_HOME: home } });
      const got = JSON.parse(stdout) as { enabled: boolean; transport: { type: string; command: string; args: string[] }; tool_timeout_sec: number; startup_timeout_sec: number };
      expect(got).toMatchObject({ enabled: true, transport: { type: 'stdio', command: 'node', args: [launcher, 'mcp'] } });
      expect(got.tool_timeout_sec).toBe(server!['tool_timeout_sec']);
      expect(got.startup_timeout_sec).toBe(30);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      console.warn('codex CLI not installed; template check through codex skipped');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // See specs/host-integration "Codex plugin".
  it('the Codex plugin: manifest at the package version, .mcp.json run from the plugin root, hooks through PLUGIN_ROOT, and the root marketplace file', () => {
    const readJson = (file: string) => JSON.parse(readFileSync(path.join(root, file), 'utf8')) as Record<string, unknown>;
    const manifest = readJson('hosts/codex/.codex-plugin/plugin.json');
    expect(manifest).toMatchObject({ name: 'orchestrator-codex', skills: './skills/', mcpServers: './.mcp.json', hooks: './hooks/hooks.json' });
    // A release that bumps package.json without the plugin manifest fails here.
    expect(manifest['version']).toBe(pkgJson.version);

    const mcp = readJson('hosts/codex/.mcp.json') as { mcpServers: Record<string, Record<string, unknown>> };
    expect(Object.keys(mcp.mcpServers)).toEqual(['orchestrator_operator']);
    const op = mcp.mcpServers['orchestrator_operator']!;
    expect(op).toMatchObject({ command: 'node', args: ['./bin/orchestrator.mjs', 'mcp'], cwd: '.', startup_timeout_sec: 60 });
    // Codex expands no variable in args: they are relative to cwd ".", the installed plugin root.
    for (const arg of op['args'] as string[]) {
      expect(path.isAbsolute(arg), arg).toBe(false);
      expect(arg).not.toContain('${');
    }
    expect(existsSync(path.join(host, 'bin/orchestrator.mjs'))).toBe(true);
    expect(op['tool_timeout_sec']).toBeGreaterThan(WAIT_CAP_MS / 1000 + 30);
    // Codex gives a plugin's server only these and its own baseline (test/fixtures/codex/plugin-probe). The daemon the
    // server starts inherits them: ORCH_URL names a remote daemon (ORCH_REMOTE marks a port-forwarded one, ORCH_OPERATOR_TOKEN authenticates to it),
    // CODEX_HOME and CODEX_API_KEY are what its codex workers authenticate with.
    expect(op['env_vars']).toEqual(['PATH', 'HOME', 'ORCH_HOME', 'ORCH_WAIT_CAP_MS', 'ORCH_REPO', 'ORCH_URL', 'ORCH_REMOTE', 'ORCH_OPERATOR_TOKEN', 'ORCH_WORKER_TOKEN', 'CODEX_HOME', 'CODEX_THREAD_ID', 'CODEX_API_KEY']);
    expect(server!['env_vars']).toEqual(op['env_vars']);

    // The shape the plugin probe saw Codex run: ${PLUGIN_ROOT} substituted, SessionEnd capped at 3 seconds (1 when undeclared).
    const hooks = readJson('hosts/codex/hooks/hooks.json') as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>> };
    expect(Object.keys(hooks.hooks).sort()).toEqual(['SessionEnd', 'SessionStart']);
    expect(hooks.hooks['SessionStart']).toEqual([{ matcher: 'startup|resume|clear', hooks: [{ type: 'command', command: 'node "${PLUGIN_ROOT}/hooks/session-start.mjs"', timeout: 10 }] }]);
    expect(hooks.hooks['SessionEnd']).toEqual([{ hooks: [{ type: 'command', command: 'node "${PLUGIN_ROOT}/hooks/session-end.mjs"', timeout: 3 }] }]);

    const market = readJson('.agents/plugins/marketplace.json') as { name: string; plugins: Array<Record<string, unknown>> };
    expect(market.name).toBe('orchestrator');
    expect(market.plugins).toEqual([{ name: 'orchestrator-codex', source: { source: 'local', path: './hosts/codex' }, policy: { installation: 'AVAILABLE' }, category: 'Developer Tools' }]);
    // Claude Code keeps reading its own marketplace file.
    expect((readJson('.claude-plugin/marketplace.json') as { plugins: Array<{ name: string; source: string }> }).plugins).toEqual([expect.objectContaining({ name: 'orchestrator', source: './hosts/claude-code' })]);

    const readme = readFileSync(path.join(host, 'README.md'), 'utf8');
    for (const word of ['codex plugin marketplace add autodidacticon/orchestrator', 'codex plugin add orchestrator-codex@orchestrator', 'codex plugin remove orchestrator@orchestrator', '[plugins."orchestrator-codex@orchestrator".mcp_servers.orchestrator_operator]', '`repo`', 'Manual install']) expect(readme, word).toContain(word);
    expect(readme.indexOf('codex plugin add orchestrator-codex@orchestrator')).toBeLessThan(readme.indexOf('[mcp_servers.orchestrator_operator]'));
    expect(readme).not.toContain('no established plugin manifest');
  });

  // See specs/host-integration "Codex host": a plugin-installed server cannot see the session's project.
  it('the skills tell the model to pass repo, the session\'s working directory, on every operator call', () => {
    for (const name of ['import', 'run', 'review']) {
      const text = readFileSync(path.join(host, 'skills', name, 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
      expect(text, name).toContain("Pass `repo`, set to the absolute path of this session's working directory, on every operator tool call.");
    }
  });

  // The plugin from this checkout, installed by the installed codex into a scratch CODEX_HOME. The exec step uses a model.
  it.skipIf(!CODEX_HOST)('codex installs the plugin from the marketplace file, runs its SessionStart hook with trust bypassed, and calls its start tool with repo (ORCH_E2E_CODEX_HOST=1)', async () => {
    const codexHome = mkdtempSync(path.join(tmpdir(), 'orch-codex-home-'));
    const home = mkdtempSync(path.join(tmpdir(), 'orch-codex-plugin-orch-home-'));
    const base = mkdtempSync(path.join(tmpdir(), 'orch-codex-plugin-repo-'));
    const { ORCH_REPO: _unset, ...parentEnv } = process.env;
    const env = { ...parentEnv, CODEX_HOME: codexHome, ORCH_HOME: home };
    const codex = async (...args: string[]) => (await execFileP('codex', args, { env, timeout: 60_000 })).stdout;
    let repo: string | undefined;
    try {
      await codex('plugin', 'marketplace', 'add', root);
      // Only the Codex marketplace file is read: the Claude Code plugin is not offered.
      const listed = (await codex('plugin', 'list')).split('\n').filter((l) => l.includes('@orchestrator')).map((l) => l.trim().split(/\s+/)[0]);
      expect(listed).toEqual(['orchestrator-codex@orchestrator']);
      const added = await codex('plugin', 'add', 'orchestrator-codex@orchestrator');
      const pluginRoot = /Installed plugin root: (.+)/.exec(added)?.[1]?.trim();
      expect(pluginRoot, added).toBeDefined();
      expect(pluginRoot).toContain(path.join('plugins', 'cache', 'orchestrator', 'orchestrator-codex', pkgJson.version));
      const got = JSON.parse(await codex('mcp', 'get', 'orchestrator_operator', '--json')) as { enabled: boolean; transport: { command: string; args: string[]; cwd: string }; startup_timeout_sec: number; tool_timeout_sec: number };
      expect(got).toMatchObject({ enabled: true, transport: { command: 'node', args: ['./bin/orchestrator.mjs', 'mcp'] }, startup_timeout_sec: 60, tool_timeout_sec: 180 });
      expect(realpathSync(got.transport.cwd)).toBe(realpathSync(pluginRoot!));

      // The installed copy would run the published package through npx; point it at this checkout's build instead.
      expect(existsSync(path.join(root, 'dist/src/operator/mcp.js')), 'npm run build first').toBe(true);
      const link = path.join(pluginRoot!, 'node_modules', ...pkgJson.name.split('/'));
      mkdirSync(path.dirname(link), { recursive: true });
      symlinkSync(root, link);
      expect((await dryRun(pluginRoot!, 'mcp')).source).toBe('plugin');
      // codex exec cannot answer approval prompts; a plugin's server takes them under the plugin's key.
      const key = 'plugins."orchestrator-codex@orchestrator".mcp_servers.orchestrator_operator';
      appendFileSync(path.join(codexHome, 'config.toml'), ['', 'approval_policy = "never"', `[${key}]`, 'default_tools_approval_mode = "approve"', ...TOOL_NAMES.flatMap((t) => [`[${key}.tools.${t}]`, 'approval_mode = "approve"']), ''].join('\n'));
      const auth = path.join(process.env['CODEX_HOME'] ?? path.join(homedir(), '.codex'), 'auth.json');
      if (existsSync(auth)) cpSync(auth, path.join(codexHome, 'auth.json'));

      repo = realpathSync(makeRepo(base));
      writeFileSync(path.join(repo, 'orchestrator.yaml'), ['checkCommand: "true"', 'runner: { mode: pull }'].join('\n'));
      // A run needing attention for the plugin's SessionStart hook: its daemon is dead and exited with two launches parked.
      const parked = path.join(home, 'runs', 'parked');
      mkdirSync(parked, { recursive: true });
      writeFileSync(path.join(parked, 'repo'), '/elsewhere/parked-repo\n');
      writeFileSync(path.join(parked, 'daemon.pid'), '999999\n');
      writeFileSync(path.join(parked, 'daemon.json'), JSON.stringify({ pid: 999_999, url: 'http://127.0.0.1:1', port: 1, startedAt: 1, exit: { reason: 'idle', at: Date.now(), digest: { claimable: ['L1', 'L2'] } } }));
      const prompt = `Call the orchestrator_operator start tool exactly once, with repo set to ${repo} and no other arguments. Then reply with only the value of the "repo" field of its result.`;
      // Started from outside the repository, so only the repo argument names it; stdin closed, or codex waits for more input.
      // Not --ephemeral: the session's rollout records what the hooks added to the context. The plugin's hooks are not trusted
      // in this CODEX_HOME, so they run only with trust bypassed.
      const log = await new Promise<string>((resolve, reject) => {
        const child = spawn('codex', ['exec', '--dangerously-bypass-hook-trust', '--json', '--skip-git-repo-check', '-C', repo!, '-m', 'gpt-6-astra', '-c', 'model_reasoning_effort="low"', '-s', 'read-only', prompt], { cwd: tmpdir(), env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', (d: Buffer) => (out += d.toString()));
        child.stderr.on('data', (d: Buffer) => (out += d.toString()));
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`codex exec exited ${code}: ${out.slice(-4000)}`))));
      });
      type Item = { type: string; server?: string; tool?: string; arguments?: Record<string, unknown>; result?: { content?: Array<{ text?: string }> } };
      const items = log.split('\n').flatMap((l) => {
        try {
          const e = JSON.parse(l) as { type?: string; item?: Item };
          return e.type === 'item.completed' && e.item?.type === 'mcp_tool_call' ? [e.item] : [];
        } catch {
          return [];
        }
      });
      const start = items.find((i) => i.server === 'orchestrator_operator' && i.tool === 'start');
      expect(start, log.slice(-4000)).toBeDefined();
      expect(start!.arguments).toMatchObject({ repo });
      const result = JSON.parse(start!.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>;
      expect(result, log.slice(-4000)).toMatchObject({ status: 200, repo });

      // The SessionStart line, from ${PLUGIN_ROOT}/hooks/session-start.mjs, reached the context as a hook's additional context.
      const rollout: string[] = [];
      const walk = (dir: string) => {
        for (const e of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
          if (e.isDirectory()) walk(path.join(dir, e.name));
          else rollout.push(...readFileSync(path.join(dir, e.name), 'utf8').split('\n'));
        }
      };
      walk(path.join(codexHome, 'sessions'));
      type Message = { type?: string; payload?: { type?: string; role?: string; content?: Array<{ text?: string }>; internal_chat_message_metadata_passthrough?: { content_item_kinds?: string[] } } };
      const hookContext = rollout.flatMap((l) => {
        try {
          const m = JSON.parse(l) as Message;
          return m.type === 'response_item' && m.payload?.role === 'developer' && m.payload.internal_chat_message_metadata_passthrough?.content_item_kinds?.includes('hooks.additional_context') ? (m.payload.content ?? []).map((c) => c.text ?? '') : [];
        } catch {
          return [];
        }
      });
      expect(hookContext, rollout.join('\n').slice(-4000)).toEqual([
        expect.stringMatching(new RegExp(`^orchestrator: 1 run under ${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} need attention: /elsewhere/parked-repo \\(daemon exited idle \\d+ min ago: 2 launches parked\\)\\. Use the run skill in that repository to continue\\.`)),
      ]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      console.warn('codex CLI not installed; Codex plugin check skipped');
    } finally {
      for (const r of await listRuns(env)) if (r.alive && r.repo) await stopDaemon({ repo: r.repo, env, reap: true });
      for (const d of [codexHome, home, base]) rmSync(d, { recursive: true, force: true });
    }
  }, 300_000);

  // See specs/host-integration "Session start hook" and "Session end hook".
  it('the config template declares the session hooks running the two scripts with node, gated by features.hooks', () => {
    expect(parsed.tables['features']).toEqual({ hooks: true });
    expect(template).toContain('features.hooks = true');
    expect(parsed.arrays['hooks.SessionStart']).toEqual([{ matcher: 'startup|resume|clear' }]);
    expect(parsed.arrays['hooks.SessionStart.hooks']).toEqual([{ type: 'command', command: 'node "<hosts/codex>/hooks/session-start.mjs"', timeout: 10 }]);
    expect(parsed.arrays['hooks.SessionEnd']).toEqual([{}]);
    expect(parsed.arrays['hooks.SessionEnd.hooks']).toEqual([{ type: 'command', command: 'node "<hosts/codex>/hooks/session-end.mjs"' }]);
    const readme = readFileSync(path.join(host, 'README.md'), 'utf8');
    for (const word of ['features.hooks', '--dangerously-bypass-hook-trust', '"other"', '.agents/skills', 'skills.config']) expect(readme, word).toContain(word);
  });

  it('the start hook is shared; Codex end uses thread identity instead of process ancestry', () => {
    for (const name of ['session-start.mjs']) {
      expect(readFileSync(path.join(host, 'hooks', name)).equals(readFileSync(path.join(root, 'hosts/claude-code/hooks', name))), name).toBe(true);
    }
  });

  it('missing session identity leaves even a matching legacy attachment live', async () => {
    const h = await makeSlice({ graph: 'nodes: []' });
    const home = mkdtempSync(path.join(tmpdir(), 'orch-hook-home-'));
    try {
      liveRun(home, h.repo, h.orch.apiBaseUrl);
      h.orch.attach({ id: 'legacy', pids: [process.pid] });
      await sessionEnd(home, { reason: 'other' });
      expect(h.orch.isLiveAttachment('legacy')).toBe(true);
      expect(h.store.listEvents({ kind: 'operator.attachmentEnd' })).toHaveLength(0);
    } finally { rmSync(home, { recursive: true, force: true }); await h.cleanup(); }
  });

  it('the session end script exits 0 within one second when no daemon is alive', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'orch-hook-home-'));
    try {
      // A run whose daemon is dead: nothing to post to.
      const dir = path.join(home, 'runs', 'dead');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'daemon.pid'), '999999\n');
      writeFileSync(path.join(dir, 'daemon.json'), JSON.stringify({ pid: 999_999, url: 'http://127.0.0.1:1', port: 1, startedAt: 1 }));
      const t0 = Date.now();
      const end = await sessionEnd(home, { reason: 'x' });
      expect(Date.now() - t0).toBeLessThan(1000);
      expect(end).toEqual({ code: 0, stdout: '' });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('the session end script, given Codex\'s hook input, ends only the attachment with its thread identity and releases its launch with keep', async () => {
    const h = await makeSlice({ graph: 'nodes:\n  - { id: T1, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }', config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000 } } });
    const home = mkdtempSync(path.join(tmpdir(), 'orch-hook-home-'));
    // Stands in for the operator server; the test process stands in for the codex process, the parent of both the server and the hook.
    const server = spawn('node', ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      await h.orch.tick();
      liveRun(home, h.repo, h.orch.apiBaseUrl);
      const post = (route: string, body: Record<string, unknown>) => fetch(`${h.orch.apiBaseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<Record<string, unknown>>);
      await post('/v1/attachments', { id: 'codex', pids: [server.pid!, process.pid], session: { host: 'codex', id: 's1' } });
      const claim = await post('/v1/claims', { workerId: 'w1', taskId: 'T1', attachment: 'codex' });
      expect(claim['launchId']).toBeDefined();
      // Codex's session-end.command.input: its reason is always "other".
      const end = await sessionEnd(home, { session_id: 's1', transcript_path: null, cwd: h.repo, hook_event_name: 'SessionEnd', reason: 'other' });
      expect(end).toEqual({ code: 0, stdout: '' });
      expect(h.orch.isLiveAttachment('codex')).toBe(false);
      await h.orch.tick();
      expect(h.store.listEvents({ kind: 'attachment.ended' }).map((e) => e.payload)).toEqual([expect.objectContaining({ id: 'codex', reason: 'other' })]);
      expect(h.store.getLaunch(String(claim['launchId']))).toMatchObject({ status: 'ended', endReason: 'released' });
      expect(h.store.listEvents({ kind: 'launch.released' }).map((e) => e.payload)).toEqual([expect.objectContaining({ keep: true, reason: 'session ended (other)' })]);
      expect(h.orch.entry('T1')).toMatchObject({ attempts: 0 });
      expect(h.store.listLaunches({ taskId: 'T1', status: 'claimable' })).toHaveLength(1);
    } finally {
      server.kill();
      rmSync(home, { recursive: true, force: true });
      await h.cleanup();
    }
  });

  // Codex itself runs the template's SessionEnd hook: its stdin and its ancestry (codex is the hook's parent) reach the daemon.
  it.skipIf(!CODEX_HOST)('codex runs the template\'s SessionEnd hook, which forwards identity and spares unrelated attachments (ORCH_E2E_CODEX_HOST=1)', async () => {
    const h = await makeSlice({ graph: 'nodes:\n  - { id: T1, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }', config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000 } } });
    const home = mkdtempSync(path.join(tmpdir(), 'orch-hook-home-'));
    const codexHome = mkdtempSync(path.join(tmpdir(), 'orch-codex-home-'));
    const server = spawn('node', ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      await h.orch.tick();
      liveRun(home, h.repo, h.orch.apiBaseUrl);
      // The hooks only: the operator server is not needed to watch the hook.
      writeFileSync(path.join(codexHome, 'config.toml'), template.slice(template.indexOf('\n[features]\n')).replaceAll('<hosts/codex>', host));
      await fetch(`${h.orch.apiBaseUrl}/v1/attachments`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'codex', pids: [server.pid!, process.pid], session: { host: 'codex', id: 's1' } }) });
      await execFileP('codex', ['--dangerously-bypass-hook-trust', 'debug', 'prompt-input', 'hi'], { cwd: h.repo, env: { ...process.env, CODEX_HOME: codexHome, ORCH_HOME: home }, timeout: 60_000 });
      expect(h.orch.isLiveAttachment('codex')).toBe(true);
      const events = h.store.listEvents({ kind: 'operator.attachmentEnd' });
      expect(events.at(-1)?.payload).toMatchObject({ session: { host: 'codex', id: expect.any(String) }, reason: 'other' });
      await h.orch.tick();
      expect(h.store.listEvents({ kind: 'attachment.ended' })).toHaveLength(0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      console.warn('codex CLI not installed; SessionEnd hook check through codex skipped');
    } finally {
      server.kill();
      rmSync(home, { recursive: true, force: true });
      rmSync(codexHome, { recursive: true, force: true });
      await h.cleanup();
    }
  }, 90_000);

  it('package.json pins the published package at the Claude Code plugin\'s version, and the launcher reads it', async () => {
    expect(hostPkg.private).toBe(true);
    expect(hostPkg.name).not.toBe(pkgJson.name);
    expect(Object.keys(hostPkg.dependencies)).toEqual([pkgJson.name]);
    expect(hostPkg.dependencies[pkgJson.name]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(hostPkg.dependencies[pkgJson.name]).toBe(claudePkg.dependencies[pkgJson.name]);
    expect(hostPkg.dependencies[pkgJson.name]).toBe(pkgJson.version);
    expect(/PACKAGE_NAME = '([^']+)'/.exec(readFileSync(launcher, 'utf8'))?.[1]).toBe(pkgJson.name);
    expect(existsSync(path.join(host, '.claude-plugin'))).toBe(false);
    expect(readFileSync(path.join(root, '.gitignore'), 'utf8')).toContain('hosts/codex/node_modules/');

    const fromCheckout = await dryRun(host, 'mcp');
    expect(fromCheckout.source).toBe('checkout');
    expect(fromCheckout.args.at(-1)).toMatch(/src\/operator\/mcp\.(js|ts)$/);
    const copy = mkdtempSync(path.join(tmpdir(), 'orch-codex-copy-'));
    try {
      cpSync(host, path.join(copy, 'codex'), { recursive: true });
      const npx = await dryRun(path.join(copy, 'codex'), 'mcp');
      expect(npx.source).toBe('npx');
      expect(npx.args).toEqual(['--yes', `--package=${pkgJson.name}@${hostPkg.dependencies[pkgJson.name]}`, 'orchestrator-mcp']);
      const local = path.join(copy, 'codex', 'node_modules', ...pkgJson.name.split('/'));
      mkdirSync(path.join(local, 'dist/src/operator'), { recursive: true });
      writeFileSync(path.join(local, 'package.json'), JSON.stringify({ name: pkgJson.name, engines: { node: '>=22.13.0' } }));
      writeFileSync(path.join(local, 'dist/src/operator/mcp.js'), '');
      const fromLocal = await dryRun(path.join(copy, 'codex'), 'mcp');
      expect(fromLocal.source).toBe('plugin');
      expect(fromLocal.args[0]).toBe(path.join(realpathSync(local), 'dist/src/operator/mcp.js'));
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it('the launcher is the Claude Code launcher but for its version source', () => {
    const strip = (text: string) => text.split('\n').filter((l) => !l.trimStart().startsWith('//')).join('\n');
    const codex = strip(readFileSync(launcher, 'utf8'));
    const claude = strip(readFileSync(path.join(root, 'hosts/claude-code/bin/orchestrator.mjs'), 'utf8'));
    const differing = (a: string, b: string) => a.split('\n').filter((l) => !b.split('\n').includes(l));
    expect(differing(codex, claude)).toEqual([expect.stringContaining("readJson(path.join(pluginDir, 'package.json'))?.dependencies?.[PACKAGE_NAME]")]);
    expect(differing(claude, codex).join('\n')).toContain('.claude-plugin');
  });

  // See specs/host-integration "Codex host" and "Skills report the toolchain".
  it('the skill edition is Codex-specific: no plugin root, no Claude workflow, native work, no Claude model names, AGENTS.md first', () => {
    const skills = readdirSync(path.join(host, 'skills')).sort();
    expect(skills).toEqual(['import', 'review', 'run', 'work']);
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules') continue;
        if (e.isDirectory()) walk(path.join(dir, e.name));
        else files.push(path.join(dir, e.name));
      }
    };
    walk(host);
    // `grep -r CLAUDE.md hosts/codex` finds it only as the fallback beside AGENTS.md.
    for (const file of files) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (line.includes('CLAUDE.md')) expect(line, path.relative(root, file)).toContain('AGENTS.md');
      }
    }
    for (const name of skills) {
      const text = readFileSync(path.join(host, 'skills', name, 'SKILL.md'), 'utf8');
      expect(text, name).toMatch(new RegExp(`^---\\nname: orchestrator-${name}\\ndescription: .+\\n---\\n`));
      expect(text, name).not.toContain('${CLAUDE_PLUGIN_ROOT}');
      expect(text, name).not.toMatch(/Workflow|work\.js|claimModel/);
      expect(text, name).not.toMatch(/^#+ .*Workflow/im);
      expect(text, name).not.toMatch(/claude-(opus|sonnet|haiku)-/);
      expect(text, name).not.toMatch(/\bwith Bash\b/);
      expect(text, name).toContain('mcp__orchestrator_operator__');
    }
    const run = skillText(path.join(host, 'skills/run/SKILL.md'));
    // The raise offer, cut out and read alone. See specs/host-integration "Run skill offers a raised limit".
    const more = run.slice(run.indexOf('- **a launch needs more time**'), run.indexOf('\n- **', run.indexOf('- **a launch needs more time**') + 1));
    expect(more.startsWith('- **a launch needs more time**')).toBe(true);
    for (const word of ['configure', 'health.stuckFailAfterMs', 'budgets.maxLaunchMs', 'elapsedMs', 'applied', 'null']) expect(more, word).toContain(word);
    for (const word of ['health: { stuckFailAfterMs', 'budgets.maxLaunchMs', 'budgets: { maxLaunchMs', 'orchestrator-work']) expect(more, word).toContain(word);
    // See specs/host-integration "Run skill confirms a lowering with the user".
    for (const word of ['endLive', 'wouldEnd', 'only\n  when the user says so']) expect(more, word).toContain(word);
    expect(more).not.toContain("this session's workers");
    // See specs/host-integration "Run skill: workers are told of a limit change".
    for (const word of ['inbox', '--max-silence-ms', 'follows the new stuck limit']) expect(more, word).toContain(word);
    for (const word of ['Tell the worker the new limit', 'took when it claimed']) expect(more, word).not.toContain(word);
    const codexLine = 'workers codex gpt-6-astra at medium (file); sandbox workspace-write, daemon commits';
    for (const word of ['mode: "spawn"', 'modeNote', 'needsConfig', 'configure', 'AGENTS.md', 'needsAccess', 'detected: npm test on main', 'start-only', codexLine, 'omit the allow-list part', 'runner.kind', 'runner.codex.*', 'budgets.prices', 'config.runnerKind', 'claimableByKind', 'tool_timeout_sec', 'codex exec', 'default_tools_approval_mode', 'interactive']) expect(run, word).toContain(word);
    for (const word of ['/project/', "never change the project's state", 'applied: false', 'reason', 'status update', 'statusUpdateId', 'Milestone accepted:', 'Milestone rejected:']) expect(run.replace(/\s+/g, ' '), word).toContain(word);
    const imp = readFileSync(path.join(host, 'skills/import/SKILL.md'), 'utf8');
    expect(imp.replace(/\s+/g, ' ')).toContain("the root record's `url` is the project's URL");
    for (const word of ['mcp__linear__', 'mcp__atlassian__', 'gh auth status', 'needsConfig', 'configure', 'AGENTS.md', 'runner:<kind>', 'model:<name>', 'effort:<level>', 'ignoredLabels', 'mode: "spawn"', codexLine]) expect(imp, word).toContain(word);
    const review = readFileSync(path.join(host, 'skills/review/SKILL.md'), 'utf8');
    for (const word of ['accept', 'reject', 'integrationSha', 'reviewVersion']) expect(review, word).toContain(word);
    for (const word of ['view', 'index', 'omitted', 'task', 'full', 'acceptanceCriteria', 'daemonUrl', 'curl', 'previous.sha', 'previous.tasksSince', 'tasksSinceUnavailable', 'previous.unavailable']) expect(review, word).toContain(word);
    expect(review).not.toContain('completion summaries');
    const readme = readFileSync(path.join(host, 'README.md'), 'utf8');
    for (const word of ['[mcp_servers.orchestrator_operator]', 'tool_timeout_sec', 'codex mcp add orchestrator_operator --env ORCH_WAIT_CAP_MS=', 'codex mcp get orchestrator_operator', '~/.codex/skills', 'approval_policy = "never"']) expect(readme, word).toContain(word);
  });

  // See specs/host-integration "Run skill: where a Codex worker's session is" and hosts/codex/README.md "Workers in a Codex session".
  it('the run skill states what the README found about subagents and tells the user how to keep and find a worker session', () => {
    const run = skillText(path.join(host, 'skills/run/SKILL.md'));
    const flat = run.replace(/\s+/g, ' ');
    expect(flat).not.toMatch(/(has|have) no subagents/);
    expect(flat).toContain('visible native workers through the `orchestrator-work` skill');
    expect(flat).toContain('fresh child');
    const blocks = run.split(/\n\s*\n/).map((b) => b.replace(/\s+/g, ' ').trim());
    const keep = blocks.filter((b) => b.includes('runner.codex.ephemeral: false'));
    expect(keep).toHaveLength(1);
    // It is in the pull-mode part of section 1, after the work loop paragraph.
    expect(run.indexOf('runner.codex.ephemeral: false')).toBeGreaterThan(run.indexOf('node <hosts/codex>/bin/work.mjs'));
    expect(run.indexOf('runner.codex.ephemeral: false')).toBeLessThan(run.indexOf('## 1b.'));
    for (const word of [
      'keeps each worker\'s session',
      'codex resume --include-non-interactive',
      'codex agents',
      'plain `codex resume` lists no `codex exec` session',
      '`configure` has no key for it',
      'config.codex.ephemeral',
      'The default stays `true`',
      "in the launch's worktree",
      '<run directory>/worktrees/<launchId>',
      '`--all`',
      'codex session <thread_id>',
      'codex exec resume <thread_id>',
      'A session has no name to search by',
    ]) expect(keep[0], word).toContain(word);
    const readme = readFileSync(path.join(host, 'README.md'), 'utf8');
    const section = readme.slice(readme.indexOf('## Workers in a Codex session'), readme.indexOf('## Approvals'));
    expect(section.startsWith('## Workers in a Codex session')).toBe(true);
    for (const word of ['codex-cli 0.170.0', 'codex resume --include-non-interactive', 'codex agents', 'thread_spawn_edges', 'spawn_agent', 'agents.enabled=false', 'multi_agent_v2', 'codex plugin add pingplug@probe-market', 'Started `/root/pingworker`', 'codex exec resume <thread_id>']) expect(section, word).toContain(word);
  });

  // See specs/host-integration "Run skill asks for a held profile" and "Import skill reports held tasks".
  it('the run and import skills ask the user for a held worker profile', () => {
    const run = skillText(path.join(host, 'skills/run/SKILL.md'));
    const imp = readFileSync(path.join(host, 'skills/import/SKILL.md'), 'utf8');
    expectProfileBlocks(run, imp);
  });

  // See specs/host-integration "Run skill names the Codex network access override".
  it('the run skill configure paragraph names networkAccess, what it widens, and that the user decides', () => {
    const blocks = skillText(path.join(host, 'skills/run/SKILL.md')).split(/\n\s*\n/).map((b) => b.replace(/\s+/g, ' ').trim());
    const configure = blocks.filter((b) => b.includes('`configure` also takes'));
    expect(configure).toHaveLength(1);
    for (const word of ['networkAccess', 'widens what a Codex worker can reach', 'only when the user says so']) expect(configure[0], word).toContain(word);
  });
});

/** A block cut out of a skill: from its opening words to the next blank line, or to the next list item for a bullet. Exactly one block opens with the words. */
function cutBlock(text: string, opening: string): string {
  const lines = text.split('\n');
  const starts = lines.flatMap((l, i) => (l.startsWith(opening) ? [i] : []));
  expect(starts, opening).toHaveLength(1);
  const out = [lines[starts[0]!]!];
  for (const line of lines.slice(starts[0]! + 1)) {
    if (line === '' || line.startsWith('- ') || line.startsWith('#')) break;
    out.push(line);
  }
  return out.join(' ').replace(/\s+/g, ' ');
}

/** The profile-hold blocks of a run skill and an import skill, each read alone. */
function expectProfileBlocks(run: string, imp: string): void {
  const paragraph = cutBlock(run, '**Worker profile.**');
  for (const word of ['confirmProfile', 'status.profiles', 'held', 'missing', 'modelSource', 'configure', 'runner.confirmProfile', 'orchestrator.yaml', 'model of this session']) expect(paragraph, word).toContain(word);
  expect(cutBlock(run, '- **profileHeld**')).toContain('Worker profile');
  const bullet = cutBlock(imp, '- **Worker profile.**');
  for (const word of ['confirmProfile', 'default', 'configure']) expect(bullet, word).toContain(word);
  const held = cutBlock(imp, '**Held tasks.**');
  for (const word of ['status.profiles', 'held', 'missing', 'configure', 'model of this session']) expect(held, word).toContain(word);
}

describe('Codex native work skill contract', () => {
  it('receives selected session batches and bootstraps each fresh child', () => {
    const skill = readFileSync(path.join(host, 'skills/work/SKILL.md'), 'utf8');
    for (const term of ['codex_ready_batch', 'codex_bootstrap', 'fork_turns: "none"', 'explicitly resumed']) expect(skill).toContain(term);
    expect(skill).not.toMatch(/launch_bind_child|launch_usage/);
  });
  it('forwards a self-contained first dispatch call before the fresh child prompt', async () => {
    const skill = readFileSync(path.join(host, 'skills/work/SKILL.md'), 'utf8');
    const section = /^## Direct batch invocation\n([\s\S]+?)^## Fresh child prompt$/m.exec(skill)?.[1];
    expect(section).toBeDefined();
    for (const term of ['first dispatch action', 'without rereading the skill or enumerating tools', 'direct MCP client',
      'JSON-escaped absolute path', 'free native child slots', 'executionProfile', 'waitMs', 'Stop on denial',
      'empty batch', 'ambiguous spawn', 'full Fresh child prompt']) expect(section).toContain(term);
    const source = /```js\n([\s\S]+?)\n```/.exec(section!)![1]!;
    const calls: unknown[] = [];
    const content = [{ type: 'text', text: '{"status":200,"batch":[]}' }];
    const tools = { mcp__orchestrator_operator__codex_ready_batch: async (args: unknown) => {
      calls.push(args);
      return { content };
    } };
    const repo = '/selected/project "A"';
    const displayed: unknown[] = [];
    const example = source.replace('"<repo>"', JSON.stringify(repo)).replace('capacity: 1', 'capacity: 4');
    const run = new Function('tools', 'text', 'return (async () => {' + example + '})()');
    await run(tools, (value: unknown) => displayed.push(value));
    expect(calls).toEqual([{ repo, capacity: 4 }]);
    expect(displayed).toEqual([content]);
  });
  it('gives the child a callable bootstrap and the common lifecycle arguments', async () => {
    const skill = readFileSync(path.join(host, 'skills/work/SKILL.md'), 'utf8');
    const prompt = skill.split('## Fresh child prompt')[1]!;
    const source = prompt.split('\n').filter(line => line.startsWith('>     ')).map(line => line.slice(6)).join('\n');
    const calls: unknown[] = [];
    const content = [{ type: 'text', text: '{"status":200}' }];
    const tools = { mcp__orchestrator_operator__codex_bootstrap: async (args: unknown) => {
      calls.push(args);
      return { content };
    } };
    const displayed: unknown[] = [];
    const run = new Function('tools', 'text', 'return (async () => {' + source + '})()');
    await run(tools, (value: unknown) => displayed.push(value));
    expect(calls).toEqual([{ repo: '<repo>', launchId: '<launchId>', bootstrap: '<bootstrap>' }]);
    expect(displayed).toEqual([content]);
    for (const term of ['launch_heartbeat', 'launch_inbox', 'launch_report', 'launch_block', 'tests: ["command and result"]', 'criterion: "1"', 'evidence:', 'pending', 'denial', 'revocation']) expect(prompt).toContain(term);
  });
  it('preserves the legacy workflow for runs without a selected destination', () => {
    const work = readFileSync(path.join(host, 'skills/work/references/legacy-pull.md'), 'utf8');
    const flat = work.replace(/^> ?/gm, '').replace(/\s+/g, ' ');
    for (const field of ['attach_session', 'CODEX_THREAD_ID', 'nativeWorkers: 1', 'runner: "codex"', 'access: "local"', 'native: true', 'fork_turns: "none"', 'model: claim.model', 'reasoning_effort: claim.effort', 'launch_bind_child', 'launch_usage', 'keep: true', 'workByKind.codex.verdict', 'launch_report', 'launch_block', 'launch_inbox', 'seq 1', 'seq 2', 'daemon commits', 'openQuestions', 'awaitingReview', 'orchestrator-review']) expect(flat, field).toContain(field);
    expect(flat).toContain('exactly one fresh native child');
    expect(flat).toContain('must never call `claim`');
    expect(flat).toContain('currently free native collaboration slots');
    expect(flat).toContain('return only a task handle from spawn');
    expect(flat).toContain('reporting its own `CODEX_THREAD_ID`');
    expect(flat).toContain('wait for this acknowledgement before edits or submission');
    expect(flat).toContain('does not start a new turn');
    expect(flat).toContain('create then remove a uniquely named empty probe file');
    expect(flat).toContain('Do not widen permissions');
    expect(flat).toContain('A final message is not a submission');
    expect(flat).toContain('Do not promise unattended operation');
    expect(flat).not.toContain('danger-full-access');
  });
});

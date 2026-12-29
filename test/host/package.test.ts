import { execFile, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import * as core from '../../src/index.js';
import { makeSlice, tsxLoader } from '../slice/harness.js';

const execFileP = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { bin: Record<string, string>; exports: Record<string, { types?: string; default?: string } | string> };

describe('package entrypoints', () => {
  it('declares seven executables and the subpath exports', () => {
    expect(Object.keys(pkg.bin).sort()).toEqual(['orchestrator', 'orchestrator-ctl', 'orchestrator-mcp', 'orchestrator-mcp-shim', 'orchestrator-verifier', 'orchestrator-work', 'orchestrator-worker']);
    // The remote worker loop is built from src. See specs/worker-pool "Worker loop".
    expect(pkg.bin['orchestrator-worker']).toBe('dist/src/worker/loop.js');
    // The verifier loop is built from src. See specs/verifier-pool "Verifier loop".
    expect(pkg.bin['orchestrator-verifier']).toBe('dist/src/verifier/loop.js');
    // The Codex work loop ships as a host script, not from dist. See specs/host-integration "Codex work loop".
    expect(pkg.bin['orchestrator-work']).toBe('hosts/codex/bin/work.mjs');
    expect(existsSync(path.join(root, pkg.bin['orchestrator-work'] as string))).toBe(true);
    expect(Object.keys(pkg.exports)).toEqual(expect.arrayContaining(['.', './daemon', './operator-mcp', './agent-shim']));
    for (const [k, v] of Object.entries(pkg.exports)) {
      if (typeof v === 'string') continue;
      expect(existsSync(path.join(root, v.types as string)), `${k} types ${v.types}`).toBe(true);
    }
  });

  it('core library exports the orchestrator and its parts', () => {
    expect(typeof core.Orchestrator).toBe('function');
    expect(typeof core.SqliteStore).toBe('function');
    expect(typeof core.parseGraph).toBe('function');
    expect(typeof core.GitVerifierBackend).toBe('function');
    expect(core.CRASH_POINTS.length).toBeGreaterThan(10);
  });

  it('packs every exported TypeScript entry point', async () => {
    const { stdout } = await execFileP('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], { cwd: root });
    const [archive] = JSON.parse(stdout) as [{ files: { path: string }[] }];
    const paths = new Set(archive.files.map((f) => f.path));
    for (const entry of Object.values(pkg.exports)) {
      if (typeof entry !== 'string' && entry.types) expect(paths).toContain(entry.types.replace(/^\.\//, ''));
    }
  });

  it('ships a marketplace manifest whose plugin version matches the package, and the plugin validates with the work skill and workflow', async () => {
    const marketplace = JSON.parse(readFileSync(path.join(root, '.claude-plugin', 'marketplace.json'), 'utf8')) as { name: string; plugins: Array<{ name: string; source: string }> };
    expect(marketplace.name).toBe('orchestrator');
    expect(marketplace.plugins).toMatchObject([{ name: 'orchestrator', source: './hosts/claude-code' }]);
    const plugin = JSON.parse(readFileSync(path.join(root, 'hosts/claude-code/.claude-plugin/plugin.json'), 'utf8')) as { version: string };
    const version = (JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version;
    expect(plugin.version).toBe(version);
    expect(existsSync(path.join(root, 'hosts/claude-code/skills/work/SKILL.md'))).toBe(true);
    expect(existsSync(path.join(root, 'hosts/claude-code/workflows/work.js'))).toBe(true);
    try {
      const { stdout } = await execFileP('claude', ['plugin', 'validate', '--strict', path.join(root, 'hosts/claude-code')], { cwd: root });
      expect(stdout).toContain('Validation passed');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      console.warn('claude CLI not installed; plugin validation skipped');
    }
  });

  it.each([
    ['orchestrator', 'src/main.ts', 'the daemon'],
    ['orchestrator-ctl', 'src/operator/cli.ts', 'operate a running orchestrator'],
    ['orchestrator-mcp', 'src/operator/mcp.ts', 'operator MCP server'],
    ['orchestrator-mcp-shim', 'src/agent/mcp-shim.ts', 'MCP façade'],
    ['orchestrator-verifier', 'src/verifier/loop.ts', 'the verifier loop'],
  ])('%s --help prints usage', async (name, entry, phrase) => {
    const bin = pkg.bin[name] as string;
    expect(bin.replace(/^(\.\/)?dist\//, '').replace(/\.js$/, '.ts')).toBe(entry);
    const { stdout } = await execFileP('node', ['--import', tsxLoader, path.join(root, entry), '--help'], { cwd: root });
    expect(stdout).toContain(name);
    expect(stdout).toContain(phrase);
  });

  // npm link and global installs put a symlink on PATH; the entrypoint guard must see through it.
  it.each([
    ['orchestrator', 'src/main.ts'],
    ['orchestrator-ctl', 'src/operator/cli.ts'],
    ['orchestrator-mcp', 'src/operator/mcp.ts'],
    ['orchestrator-mcp-shim', 'src/agent/mcp-shim.ts'],
    ['orchestrator-verifier', 'src/verifier/loop.ts'],
  ])('%s runs when invoked through a symlink', async (name, entry) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-bin-'));
    try {
      const link = path.join(dir, name);
      symlinkSync(path.join(root, entry), link);
      const { stdout } = await execFileP('node', ['--import', tsxLoader, link, '--help'], { cwd: dir });
      expect(stdout).toContain(name);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The image and npm link run the bin through a link, so the file itself must name its interpreter.
  it('src/verifier/loop.ts starts with a node shebang', () => {
    expect(readFileSync(path.join(root, 'src/verifier/loop.ts'), 'utf8').split('\n')[0]).toBe('#!/usr/bin/env node');
  });

  it('the production dependency tree has no native module', () => {
    const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8')) as { packages: Record<string, { dev?: boolean; hasInstallScript?: boolean }> };
    const prod = Object.entries(lock.packages).filter(([p, e]) => p !== '' && !e.dev);
    expect(prod.length).toBeGreaterThan(0);
    expect(prod.filter(([, e]) => e.hasInstallScript).map(([p]) => p)).toEqual([]);
    expect(prod.filter(([p]) => existsSync(path.join(root, p, 'binding.gyp'))).map(([p]) => p)).toEqual([]);
    const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string>; engines: { node: string } };
    expect(manifest.dependencies['better-sqlite3']).toBeUndefined();
    expect(manifest.devDependencies['@types/better-sqlite3']).toBeUndefined();
    expect(manifest.engines.node).toBe('>=22.13.0');
  });

  it('orchestrator-ctl against an empty data dir is warning-free', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-empty-'));
    try {
      await execFileP('node', ['--import', tsxLoader, path.join(root, 'src/operator/cli.ts'), '--data-dir', dir, 'status'], { cwd: root });
      expect.unreachable('the command must fail without a daemon');
    } catch (err) {
      const e = err as { code?: number; stderr?: string };
      expect(e.code).toBe(2);
      const lines = (e.stderr ?? '').trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('no daemon url recorded');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Plugin packaging and hooks. See specs/host-integration "Plugin launcher", "Per-host wrappers", "Session start hook", "Session end hook".
  const plugin = path.join(root, 'hosts/claude-code');
  const launcher = path.join(plugin, 'bin/orchestrator.mjs');
  const pluginManifest = JSON.parse(readFileSync(path.join(plugin, '.claude-plugin/plugin.json'), 'utf8')) as { version: string };
  const pluginPkg = JSON.parse(readFileSync(path.join(plugin, 'package.json'), 'utf8')) as { name: string; private?: boolean; dependencies: Record<string, string> };
  const pkgJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string; private?: boolean; publishConfig?: { access?: string }; scripts: Record<string, string> };
  const dryRun = async (dir: string, entry: string, extra: Record<string, string> = {}) => {
    const { stdout } = await execFileP('node', [path.join(dir, 'bin/orchestrator.mjs'), entry], { env: { ...process.env, ORCH_LAUNCHER_DRY_RUN: '1', ...extra } });
    return JSON.parse(stdout) as { source: string; command: string; args: string[] };
  };

  it('the plugin declares its server through the launcher and pins the published package', () => {
    const mcp = JSON.parse(readFileSync(path.join(plugin, '.mcp.json'), 'utf8')) as { mcpServers: Record<string, { command: string; args: string[]; timeout: number }> };
    expect(mcp.mcpServers['operator']).toMatchObject({ command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bin/orchestrator.mjs', 'mcp'] });
    expect(mcp.mcpServers['operator']!.timeout).toBeGreaterThan(90_000);
    const constant = /PACKAGE_NAME = '([^']+)'/.exec(readFileSync(launcher, 'utf8'))?.[1];
    expect(constant).toBe(pkgJson.name);
    expect(pkgJson.name).toBe('@autodidacticon/orchestrator');
    expect(pkgJson.private).toBeUndefined();
    expect(pkgJson.publishConfig).toEqual({ access: 'public' });
    expect(pkgJson.scripts['prepublishOnly']).toBe('npm run build');
    expect(pluginPkg.private).toBe(true);
    expect(Object.keys(pluginPkg.dependencies)).toEqual([pkgJson.name]);
    expect(pluginPkg.dependencies[pkgJson.name]).toBe(pluginManifest.version);
    expect(pluginManifest.version).toBe(pkgJson.version);
    expect(existsSync(path.join(plugin, 'node_modules'))).toBe(false); // git-ignored, never committed
    const ignore = readFileSync(path.join(root, '.gitignore'), 'utf8');
    expect(ignore).toContain('hosts/claude-code/node_modules/');
  });

  // The lockfile is regenerated against the published version at each release (see the README's release order).
  it.skipIf(!existsSync(path.join(plugin, 'package-lock.json')))('the plugin lockfile resolves the pinned package', () => {
    const lock = JSON.parse(readFileSync(path.join(plugin, 'package-lock.json'), 'utf8')) as { lockfileVersion: number; packages: Record<string, { version?: string }> };
    expect([2, 3]).toContain(lock.lockfileVersion);
    expect(lock.packages[`node_modules/${pkgJson.name}`]?.version).toBe(pluginManifest.version);
  });

  it('the launcher resolves a checkout, a plugin-local copy, and npx, checks the Node floor, and runs the checkout', async () => {
    const fromCheckout = await dryRun(plugin, 'mcp');
    expect(fromCheckout.source).toBe('checkout');
    // A fresh clone has no dist until it is built, as CI does. See specs/host-integration "Plugin launcher: checkout source" and "Unbuilt checkout falls back to tsx".
    const checkout = realpathSync(root);
    const built = path.join(checkout, 'dist/src/operator/mcp.js');
    expect(fromCheckout.args).toEqual(existsSync(built) ? [built] : ['--import', path.join(checkout, 'node_modules/tsx/dist/loader.mjs'), path.join(checkout, 'src/operator/mcp.ts')]);
    const { stdout } = await execFileP('node', [launcher, 'mcp', '--help'], { cwd: root });
    expect(stdout).toContain('operator MCP server');
    const copy = mkdtempSync(path.join(tmpdir(), 'orch-plugin-copy-'));
    try {
      cpSync(plugin, path.join(copy, 'plugin'), { recursive: true });
      const npx = await dryRun(path.join(copy, 'plugin'), 'mcp');
      expect(npx.source).toBe('npx');
      expect(npx.args).toEqual(['--yes', `--package=${pkgJson.name}@${pluginManifest.version}`, 'orchestrator-mcp']);
      const local = path.join(copy, 'plugin', 'node_modules', ...pkgJson.name.split('/'));
      mkdirSync(path.join(local, 'dist/src/operator'), { recursive: true });
      writeFileSync(path.join(local, 'package.json'), JSON.stringify({ name: pkgJson.name, engines: { node: '>=22.13.0' } }));
      writeFileSync(path.join(local, 'dist/src/operator/mcp.js'), '');
      const fromPlugin = await dryRun(path.join(copy, 'plugin'), 'mcp');
      expect(fromPlugin.source).toBe('plugin');
      expect(fromPlugin.args[0]).toBe(path.join(realpathSync(local), 'dist/src/operator/mcp.js'));
      rmSync(path.join(local, 'dist'), { recursive: true, force: true });
      expect((await dryRun(path.join(copy, 'plugin'), 'mcp')).source).toBe('npx'); // incomplete tree falls back
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
    try {
      await execFileP('node', [launcher, 'mcp'], { env: { ...process.env, ORCH_LAUNCHER_NODE_VERSION: '22.0.0', ORCH_LAUNCHER_DRY_RUN: '1' } });
      expect.unreachable('must refuse an old Node');
    } catch (err) {
      const e = err as { code?: number; stderr?: string; stdout?: string };
      expect(e.code).toBe(1);
      expect((e.stderr ?? '').trim().split('\n')).toHaveLength(1);
      expect(e.stderr).toContain('22.0.0');
      expect(e.stderr).toContain('22.13.0');
      expect(e.stdout ?? '').toBe('');
    }
  });

  // See specs/host-integration "Skills report the toolchain".
  it('the skills report the toolchain and resolve needsConfig', () => {
    const run = readFileSync(path.join(plugin, 'skills/run/SKILL.md'), 'utf8');
    for (const word of ['configure', 'needsConfig', 'CLAUDE.md', 'needsAccess', 'detected: npm test on main', 'start-only']) expect(run, word).toContain(word);
    expect(run).toContain('omit the allow-list part');
    // The raise offer, cut out and read alone. See specs/host-integration "Run skill offers a raised limit".
    const more = run.slice(run.indexOf('- **a launch needs more time**'), run.indexOf('\n- **', run.indexOf('- **a launch needs more time**') + 1));
    expect(more.startsWith('- **a launch needs more time**')).toBe(true);
    for (const word of ['configure', 'health.stuckFailAfterMs', 'budgets.maxLaunchMs', 'elapsedMs', 'applied', 'null']) expect(more, word).toContain(word);
    for (const word of ['health: { stuckFailAfterMs', 'budgets.maxLaunchMs', 'budgets: { maxLaunchMs', 'leaseTtlMs']) expect(more, word).toContain(word);
    // See specs/host-integration "Run skill confirms a lowering with the user".
    for (const word of ['endLive', 'wouldEnd', 'only\n  when the user says so']) expect(more, word).toContain(word);
    expect(more).not.toContain('orchestrator-work');
    // See specs/host-integration "Run skill: workers are told of a limit change".
    expect(more).toContain('inbox');
    expect(more).not.toContain('Tell the worker the new limit');
    for (const skill of ['import', 'work']) {
      const text = readFileSync(path.join(plugin, `skills/${skill}/SKILL.md`), 'utf8');
      expect(text, skill).toContain('needsConfig');
      expect(text, skill).toContain('configure');
    }
    // See specs/model-selection and specs/host-integration "Work skill and workflow" (worker agent runs with the claimed selection).
    expect(run).toContain('workers claude-opus-5-5 at medium');
    expect(run).toContain('config.model.applied');
    // The toolchain line names the kind-specific default per runner kind; codex omits the allow list. See specs/host-integration "Skills report the toolchain".
    const codexLine = 'workers codex gpt-6-astra at medium (file); sandbox workspace-write, daemon commits';
    for (const word of [codexLine, 'runner.kind', 'runner.codex.*', 'budgets.prices', 'config.runnerKind', 'modeNote', 'Codex launches are worked only in `spawn` or `mixed` mode, because pull-mode workers\nare this session\'s Claude subagents', 'claimableByKind["claude-code"]', 'Do not start it for a codex-default run']) expect(run, word).toContain(word);
    const work = readFileSync(path.join(plugin, 'skills/work/SKILL.md'), 'utf8');
    for (const word of ['claude-opus-5-5', 'gpt-6-astra', codexLine.split(' (file)')[0]!, 'Pull-mode workers are this session\'s Claude subagents', 'worked only in `spawn` or `mixed` mode']) expect(work.replace(/\n\s*/g, ' '), word).toContain(word.replace(/\n\s*/g, ' '));
    const imp = readFileSync(path.join(plugin, 'skills/import/SKILL.md'), 'utf8');
    for (const word of ['runner:<kind>', 'model:<name>', 'effort:<level>', 'ignoredLabels', 'config.runnerKind', 'gpt-6-astra']) expect(imp, word).toContain(word);
    const workflow = readFileSync(path.join(plugin, 'workflows/work.js'), 'utf8');
    expect(workflow).toMatch(/model: c\.model/);
    expect(workflow).toMatch(/effort: c\.effort/);
    expect(workflow).toContain("enum: ['low', 'medium', 'high', 'xhigh', 'max']");
    // The claimer is cheap, polls inside one agent, and both agents of a loop carry the worker id. See specs/host-integration "Work skill and workflow".
    expect(workflow).toContain("(args && args.claimModel) || 'claude-haiku-5-5'");
    expect(workflow).toMatch(/claimEffort\) \? args\.claimEffort : 'low'/);
    expect(workflow).toMatch(/model: claimModel, effort: claimEffort/);
    expect(workflow).toContain('const CLAIM_POLLS = 3');
    expect(workflow).toContain('const CLAIM_WAIT_MS = 90000');
    expect(workflow).toContain('label: `claim ${workerId}`');
    expect(workflow).toContain('label: `work ${workerId} ${c.taskId}`');
    expect(workflow).toMatch(/capacity < requested \? capacity : requested/);
    // Claude Code workers claim only claude-code launches and count only those as claimable. See specs/pull-runner "Claim".
    expect(workflow).toContain('access "local", and runner "claude-code"');
    expect(workflow).toContain('workByKind["claude-code"]');
    expect(workflow).not.toContain('claimableByKind');
    for (const skill of ['run', 'work']) {
      const text = readFileSync(path.join(plugin, `skills/${skill}/SKILL.md`), 'utf8');
      expect(text, skill).toContain('claimModel');
      expect(text, skill).toContain('claude-haiku-5-5');
      expect(text, skill).toContain('capacity:');
      expect(text, skill).toContain('--add-dir ~/.orchestrator');
    }
    // GitHub Issues as a tracker through gh. See specs/host-integration "Import skill records the tracker" and "Run skill mirrors to the tracker".
    const importSkill = readFileSync(path.join(plugin, 'skills/import/SKILL.md'), 'utf8');
    for (const word of ['gh auth status', 'inProgressLabel', 'GH-<number>', 'GH-M<number>', 'stateReason', 'subIssues', 'blockedBy', 'No tracker connector is available']) expect(importSkill, word).toContain(word);
    const runSkill = readFileSync(path.join(plugin, 'skills/run/SKILL.md'), 'utf8');
    for (const word of ['gh issue close', '--reason completed', '"not planned"', 'gh issue reopen', '--add-label', '--remove-label', 'inProgressLabel', 'skipped: true', 'gh issue comment', '--parent', 'addBlockedBy']) expect(runSkill, word).toContain(word);
    // Linear project-milestone root. See specs/host-integration "Run skill handles a Linear project-milestone root".
    const flatRun = runSkill.replace(/\s+/g, ' ');
    for (const word of ['/project/', "never change the project's state", 'applied: false', 'reason', 'status update', 'statusUpdateId', 'Milestone accepted:', 'Milestone rejected:']) expect(flatRun, word).toContain(word);
    expect(importSkill.replace(/\s+/g, ' ')).toContain("the root record's `url` is the project's URL");
  });

  // See specs/host-integration "Run skill asks for a held profile" and "Import skill reports held tasks".
  it('the run, import and work skills ask the user for a held worker profile', () => {
    const run = readFileSync(path.join(plugin, 'skills/run/SKILL.md'), 'utf8');
    const imp = readFileSync(path.join(plugin, 'skills/import/SKILL.md'), 'utf8');
    expectProfileBlocks(run, imp);
    const work = cutBlock(readFileSync(path.join(plugin, 'skills/work/SKILL.md'), 'utf8'), '- **Worker profile.**');
    for (const word of ['status.profiles', 'held: true']) expect(work, word).toContain(word);
  });

  // See specs/host-integration "Run skill names the Codex network access override".
  it('the run skill configure paragraph names networkAccess, what it widens, and that the user decides', () => {
    const blocks = readFileSync(path.join(plugin, 'skills/run/SKILL.md'), 'utf8').split(/\n\s*\n/).map((b) => b.replace(/\s+/g, ' ').trim());
    const configure = blocks.filter((b) => b.includes('`configure` also takes'));
    expect(configure).toHaveLength(1);
    for (const word of ['networkAccess', 'widens what a Codex worker can reach', 'only when the user says so']) expect(configure[0], word).toContain(word);
  });

  it("the review skill reads the index first, keyed on the answer's view field", () => {
    const review = readFileSync(path.join(root, 'hosts/claude-code/skills/review/SKILL.md'), 'utf8');
    for (const word of ['accept', 'reject', 'integrationSha', 'reviewVersion', 'view', 'index', 'omitted', 'task', 'full', 'acceptanceCriteria', 'daemonUrl', 'curl', 'previous.sha', 'previous.tasksSince', 'tasksSinceUnavailable', 'previous.unavailable']) expect(review, word).toContain(word);
    expect(review).not.toContain('completion summaries');
    expect(review).toContain('Each reviewer fetches its own task');
    for (const h of ['codex', 'opencode']) expect(readFileSync(path.join(root, 'hosts', h, 'skills/review/SKILL.md'), 'utf8'), h).not.toContain('fan');
  });

  it('declares the session hooks', () => {
    const hooks = JSON.parse(readFileSync(path.join(plugin, 'hooks/hooks.json'), 'utf8')) as { hooks: { SessionStart: Array<{ matcher: string; hooks: Array<{ command: string; timeout?: number }> }>; SessionEnd: Array<{ hooks: Array<{ command: string }> }> } };
    expect(hooks.hooks.SessionStart[0]).toMatchObject({ matcher: 'startup|resume|clear' });
    expect(hooks.hooks.SessionStart[0]!.hooks[0]!.command).toBe('node "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs"');
    expect(hooks.hooks.SessionStart[0]!.hooks[0]!.timeout).toBe(10);
    expect(hooks.hooks.SessionEnd[0]!.hooks[0]!.command).toBe('node "${CLAUDE_PLUGIN_ROOT}/hooks/session-end.mjs" claude-code');
  });

  it('the session start hook names runs that need attention and stays silent otherwise', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'orch-hook-home-'));
    const run = (name: string, files: Record<string, string>) => {
      const dir = path.join(home, 'runs', name);
      mkdirSync(dir, { recursive: true });
      for (const [f, c] of Object.entries(files)) writeFileSync(path.join(dir, f), c);
    };
    const hook = () => execFileP('node', [path.join(plugin, 'hooks/session-start.mjs')], { env: { ...process.env, ORCH_HOME: home } });
    try {
      expect((await hook()).stdout).toBe('');
      const dead = 999_999;
      run('a', { repo: '/r/parked\n', 'daemon.pid': `${dead}\n`, 'daemon.json': JSON.stringify({ pid: dead, url: 'http://127.0.0.1:1', port: 1, startedAt: 1, repo: '/r/parked', exit: { at: Date.now() - 42 * 60_000, reason: 'idle', reap: false, digest: { claimable: 2, openQuestions: ['T3'], awaitingReview: [], stalled: false } } }) });
      run('b', { repo: '/r/crashed\n', 'daemon.pid': `${dead}\n`, 'daemon.json': JSON.stringify({ pid: dead, url: 'http://127.0.0.1:1', port: 1, startedAt: 1, repo: '/r/crashed' }) });
      run('c', { repo: '/r/finished\n', 'daemon.pid': `${dead}\n`, 'daemon.json': JSON.stringify({ pid: dead, url: 'http://127.0.0.1:1', port: 1, startedAt: 1, repo: '/r/finished', exit: { at: Date.now(), reason: 'idle', reap: false, digest: { finished: true, claimable: 0, openQuestions: [], awaitingReview: [] } } }) });
      const { stdout } = await hook();
      const lines = stdout.trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('/r/parked (daemon exited idle 42 min ago: 2 launches parked, 1 open question)');
      expect(lines[0]).toContain('/r/crashed (daemon not stopped cleanly');
      expect(lines[0]).not.toContain('/r/finished');
      expect(lines[0]).toContain('2 runs');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('the session start hook reports an alive daemon and the session end hook releases this session\'s launches by ancestry', async () => {
    const h = await makeSlice({ graph: 'nodes:\n  - { id: T1, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }\n  - { id: T2, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }', config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000 } } });
    const home = mkdtempSync(path.join(tmpdir(), 'orch-hook-home-'));
    const other = spawn('node', ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      await h.orch.tick();
      // A fabricated run directory whose daemon.json points at the slice's live API; the test process stands in for the daemon pid.
      const dir = path.join(home, 'runs', 'live');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'repo'), `${h.repo}\n`);
      writeFileSync(path.join(dir, 'daemon.pid'), `${process.pid}\n`);
      writeFileSync(path.join(dir, 'daemon.json'), JSON.stringify({ pid: process.pid, url: h.orch.apiBaseUrl, port: 0, startedAt: 1, repo: h.repo }));
      const post = (route: string, body: Record<string, unknown>) => fetch(`${h.orch.apiBaseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<Record<string, unknown>>);
      // This session's attachment: a chain that contains an ancestor of the hook process (the test process).
      await post('/v1/attachments', { id: 'mine', pids: [999_999, 999_998, process.pid] });
      // Another session: an alive process that is no ancestor of the hook.
      await post('/v1/attachments', { id: 'theirs', pids: [other.pid!, 999_996] });
      const mine = await post('/v1/claims', { workerId: 'w1', taskId: 'T1', attachment: 'mine' });
      const theirs = await post('/v1/claims', { workerId: 'w2', taskId: 'T2', attachment: 'theirs' });
      expect(mine['launchId']).toBeDefined();
      expect(theirs['launchId']).toBeDefined();
      const start = await execFileP('node', [path.join(plugin, 'hooks/session-start.mjs')], { env: { ...process.env, ORCH_HOME: home } });
      expect(start.stdout).toContain(`${h.repo} (daemon alive`);
      expect(start.stdout).toContain('running T1, T2');
      expect(start.stdout).toContain('2 sessions attached');
      const sessionId = '01457185-84eb-4674-b551-06d833add0e0';
      for (const host of ['claude-code', 'codex']) {
        await post('/v1/attachments', { id: host, pids: [process.pid], session: { host, id: sessionId } });
      }
      const t0 = Date.now();
      const end = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
        const child = spawn('node', [path.join(plugin, 'hooks/session-end.mjs'), 'claude-code'], { env: { ...process.env, ORCH_HOME: home } });
        let stdout = '';
        child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
        child.on('exit', (code) => resolve({ code, stdout }));
        child.stdin.end(JSON.stringify({ reason: 'prompt_input_exit', session_id: sessionId }));
      });
      expect(Date.now() - t0).toBeLessThan(1000);
      expect(end).toEqual({ code: 0, stdout: '' });
      expect(h.orch.isLiveAttachment('claude-code')).toBe(false);
      expect(h.orch.isLiveAttachment('codex')).toBe(true);
      expect(h.orch.isLiveAttachment('mine')).toBe(false);
      expect(h.orch.isLiveAttachment('theirs')).toBe(true);
      await h.orch.tick();
      expect(h.store.getLaunch(String(mine['launchId']))).toMatchObject({ status: 'ended', endReason: 'released' });
      expect(h.store.getLaunch(String(theirs['launchId']))?.status).toBe('live');
      // Untouched, so no attempt was spent, and the same tick parked a fresh launch for T1.
      expect(h.orch.entry('T1')).toMatchObject({ attempts: 0 });
      expect(h.store.listLaunches({ taskId: 'T1', status: 'claimable' })).toHaveLength(1);
    } finally {
      other.kill();
      rmSync(home, { recursive: true, force: true });
      await h.cleanup();
    }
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

/**
 * Plugin selection, installation and identity for the installed-plugin eval harness.
 *
 * The caller selects a plugin checkout (a repository working tree; its `hosts/codex` is the plugin and its built
 * `dist/` the package) or a package revision (an npm spec of @autodidacticon/orchestrator; its `hosts/codex` is the
 * plugin). The identity recorded for an attempt is read from what is actually installed, never from the selection:
 * the installed plugin.json, a content digest of the installed plugin, the source the installed launcher resolves,
 * the version and a content digest of the package the launcher runs, and the installed skills.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PACKAGE_NAME = '@autodidacticon/orchestrator';
export const PLUGIN_NAME = 'orchestrator-codex';
export const MARKETPLACE = 'orch-eval';
export const PLUGIN_ID = `${PLUGIN_NAME}@${MARKETPLACE}`;

export type PluginSelection = { kind: 'checkout'; path: string } | { kind: 'package'; spec: string };

export type Revision =
  | { kind: 'checkout'; path: string; sha: string; dirty: boolean }
  | { kind: 'package'; spec: string; version: string; resolved?: string; integrity?: string };

export interface PluginIdentity {
  name: string;
  version: string;
  /** The plugin root the session uses: the codex cache dir after an install, else the source dir. */
  root: string;
  installed: boolean;
  pluginId?: string;
  /** sha256 over the plugin's files (node_modules excluded). */
  digest: string;
  /** What the root's bin/orchestrator.mjs resolves for `mcp`: checkout, plugin (host-local install) or npx. */
  launcherSource: string;
  /** The package the launcher runs, when it runs a local one. */
  package?: { version: string; dir: string; distDigest: string };
  /** Skill names as the plugin declares them (SKILL.md frontmatter), and as Codex names them. */
  skills: Array<{ name: string; qualified: string; file: string; seenByCodex?: boolean }>;
  codexVersion?: string;
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Per-file sha256 under dir, by relative path; node_modules and .git skipped. */
export function treeFiles(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (rel: string) => {
    for (const name of readdirSync(path.join(dir, rel)).sort()) {
      if (name === 'node_modules' || name === '.git') continue;
      const r = rel ? `${rel}/${name}` : name;
      const st = statSync(path.join(dir, r));
      if (st.isDirectory()) walk(r);
      else if (st.isFile()) out.set(r, createHash('sha256').update(readFileSync(path.join(dir, r))).digest('hex'));
    }
  };
  walk('');
  return out;
}

/** sha256 over the sorted (path, file hash) list of treeFiles. */
export function treeDigest(dir: string): string {
  const h = createHash('sha256');
  for (const [p, d] of [...treeFiles(dir)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) h.update(`${p}\0${d}\n`);
  return `sha256:${h.digest('hex')}`;
}

/** Paths that differ between two trees (added, removed or changed). */
export function treeDiff(a: string, b: string): string[] {
  const fa = treeFiles(a);
  const fb = treeFiles(b);
  return [...new Set([...fa.keys(), ...fb.keys()])].filter((p) => fa.get(p) !== fb.get(p)).sort();
}

export function checkoutRevision(dir: string): Revision {
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  return { kind: 'checkout', path: dir, sha: git('rev-parse', 'HEAD'), dirty: git('status', '--porcelain').length > 0 };
}

export function discoverSkills(root: string): PluginIdentity['skills'] {
  const dir = path.join(root, 'skills');
  if (!existsSync(dir)) return [];
  const out: PluginIdentity['skills'] = [];
  for (const d of readdirSync(dir).sort()) {
    const file = path.join(dir, d, 'SKILL.md');
    if (!existsSync(file)) continue;
    const m = /^---\n([\s\S]*?)\n---/.exec(readFileSync(file, 'utf8'));
    const name = m ? /^name:\s*(.+)$/m.exec(m[1]!)?.[1]?.trim() : undefined;
    if (name) out.push({ name, qualified: `${PLUGIN_NAME}:${name}`, file });
  }
  return out;
}

/** What the plugin root's launcher would run for the operator server, asked of the launcher itself. */
export async function launcherSource(root: string): Promise<{ source: string; args: string[] }> {
  const mod = (await import(pathToFileURL(path.join(root, 'bin', 'orchestrator.mjs')).href)) as { resolve(entry: string): { source: string; args: string[] } };
  const r = mod.resolve('mcp');
  return { source: r.source, args: r.args };
}

/** The package dir a launcher's resolved args point into (checkout or host-local install). */
function packageDirOf(root: string, source: string): string | undefined {
  if (source === 'checkout') return path.resolve(root, '..', '..');
  if (source === 'plugin') return path.join(root, 'node_modules', ...PACKAGE_NAME.split('/'));
  return undefined;
}

export async function describePlugin(root: string, opts: { installed: boolean; pluginId?: string; codexVersion?: string }): Promise<PluginIdentity> {
  const manifest = readJson(path.join(root, '.codex-plugin', 'plugin.json')) ?? {};
  const launcher = await launcherSource(root);
  const pkgDir = packageDirOf(root, launcher.source);
  let pkg: PluginIdentity['package'];
  if (pkgDir) {
    const pj = readJson(path.join(pkgDir, 'package.json'));
    const dist = path.join(pkgDir, 'dist', 'src');
    pkg = { version: String(pj?.['version'] ?? 'unknown'), dir: pkgDir, distDigest: existsSync(dist) ? treeDigest(dist) : 'none' };
  }
  return {
    name: String(manifest['name'] ?? 'unknown'),
    version: String(manifest['version'] ?? 'unknown'),
    root,
    installed: opts.installed,
    ...(opts.pluginId ? { pluginId: opts.pluginId } : {}),
    digest: treeDigest(root),
    launcherSource: launcher.source,
    ...(pkg ? { package: pkg } : {}),
    skills: discoverSkills(root),
    ...(opts.codexVersion ? { codexVersion: opts.codexVersion } : {}),
  };
}

/**
 * One preparation command, bounded by the attempt's deadline. Running out of it throws an error marked `deadline`
 * (the harness records a timeout); any other failure names the step and the command's stderr.
 */
export function stepSync(step: string, deadlineAt: number, cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const left = deadlineAt - Date.now();
  if (left <= 0) throw Object.assign(new Error(`${step}: no time left before the deadline`), { deadline: true });
  try {
    return execFileSync(cmd, args, { ...opts, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, timeout: left, killSignal: 'SIGKILL' });
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { signal?: string; stderr?: string };
    if (e.code === 'ETIMEDOUT' || (e.signal === 'SIGKILL' && Date.now() >= deadlineAt - 50)) throw Object.assign(new Error(`${step}: ran into the deadline`), { deadline: true });
    throw new Error(`${step} failed (${cmd} ${args.join(' ')}): ${e.code ?? ''} ${String(e.stderr ?? e.message).slice(-800)}`);
  }
}

const npm = (step: string, deadlineAt: number, args: string[], cwd: string) => stepSync(step, deadlineAt, 'npm', args, { cwd });

/** Install the selected package into `dir/node_modules` and return the revision it is. */
function installPackage(sel: PluginSelection, dir: string, scratch: string, deadlineAt: number): { revision: Revision; pkgDir: string } {
  if (!existsSync(path.join(dir, 'package.json'))) writeFileSync(path.join(dir, 'package.json'), '{"private":true}\n');
  const flags = ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline', '--no-package-lock', '--no-save'];
  if (sel.kind === 'checkout') {
    if (!existsSync(path.join(sel.path, 'dist', 'src', 'operator', 'mcp.js'))) throw new Error(`${sel.path} has no built dist/; run npm run build there first`);
    const packs = path.join(scratch, 'packs');
    mkdirSync(packs, { recursive: true });
    const out = JSON.parse(npm('npm pack of the checkout', deadlineAt, ['pack', '--ignore-scripts', '--json', '--pack-destination', packs], sel.path)) as Array<{ filename: string }>;
    npm(`npm install of the packed checkout into ${dir}`, deadlineAt, [...flags, path.join(packs, out[0]!.filename)], dir);
  } else npm(`npm install of ${PACKAGE_NAME}@${sel.spec} into ${dir}`, deadlineAt, [...flags, `${PACKAGE_NAME}@${sel.spec}`], dir);
  const pkgDir = path.join(dir, 'node_modules', ...PACKAGE_NAME.split('/'));
  const pj = readJson(path.join(pkgDir, 'package.json')) ?? {};
  const revision: Revision = sel.kind === 'checkout'
    ? checkoutRevision(sel.path)
    : { kind: 'package', spec: sel.spec, version: String(pj['version'] ?? 'unknown'), ...(pj['_resolved'] ? { resolved: String(pj['_resolved']) } : {}), ...(pj['_integrity'] ? { integrity: String(pj['_integrity']) } : {}) };
  return { revision, pkgDir };
}

export interface CodexInstall {
  codexHome: string;
  identity: PluginIdentity;
  revision: Revision;
  /** Why the installed plugin is not the selected revision; undefined when it is. */
  mismatch?: string;
}

/**
 * Install the selected plugin into a fresh CODEX_HOME through Codex's own marketplace commands, from a staged copy
 * that carries the selected package in its node_modules (Codex's install copy drops symlinks, so the package is a
 * real install). The identity is then read from Codex's cache root.
 */
export async function installForCodex(sel: PluginSelection, scratch: string, env: NodeJS.ProcessEnv, deadlineAt = Date.now() + 15 * 60_000): Promise<CodexInstall> {
  const codexHome = path.join(scratch, 'codex-home');
  const market = path.join(scratch, 'market');
  const staged = path.join(market, 'plugins', PLUGIN_NAME);
  mkdirSync(path.join(market, '.agents', 'plugins'), { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  let source: string;
  let expectDist: string | undefined;
  if (sel.kind === 'checkout') {
    source = path.join(sel.path, 'hosts', 'codex');
    expectDist = path.join(sel.path, 'dist', 'src');
  } else {
    const fetchDir = path.join(scratch, 'fetch');
    mkdirSync(fetchDir, { recursive: true });
    const { pkgDir } = installPackage(sel, fetchDir, scratch, deadlineAt);
    source = path.join(pkgDir, 'hosts', 'codex');
    expectDist = path.join(pkgDir, 'dist', 'src');
  }
  cpSync(source, staged, { recursive: true, filter: (s) => !s.split(path.sep).includes('node_modules') });
  const { revision } = installPackage(sel, staged, scratch, deadlineAt);
  writeFileSync(path.join(market, '.agents', 'plugins', 'marketplace.json'), JSON.stringify({
    name: MARKETPLACE,
    plugins: [{ name: PLUGIN_NAME, source: { source: 'local', path: `./plugins/${PLUGIN_NAME}` }, policy: { installation: 'AVAILABLE' }, category: 'Developer Tools' }],
  }, null, 2));
  const auth = path.join(env['CODEX_HOME'] ?? path.join(homedir(), '.codex'), 'auth.json');
  if (existsSync(auth)) cpSync(auth, path.join(codexHome, 'auth.json'));
  const cenv = { ...env, CODEX_HOME: codexHome };
  const codex = (...a: string[]) => stepSync(`codex ${a.slice(0, 2).join(' ')}`, deadlineAt, 'codex', a, { env: cenv });
  codex('plugin', 'marketplace', 'add', market);
  const added = codex('plugin', 'add', PLUGIN_ID);
  const root = /Installed plugin root:\s*(.+)/.exec(added)?.[1]?.trim();
  if (!root || !existsSync(root)) throw new Error(`codex plugin add printed no plugin root: ${added}`);
  const listed = codex('plugin', 'list');
  if (!new RegExp(`${PLUGIN_ID.replace(/[.@-]/g, '\\$&')}\\s+installed`).test(listed)) throw new Error(`codex plugin list does not show ${PLUGIN_ID} installed:\n${listed}`);
  const codexVersion = codex('--version').trim();
  const identity = await describePlugin(root, { installed: true, pluginId: PLUGIN_ID, codexVersion });
  let mismatch: string | undefined;
  const want = treeDigest(source);
  const pluginFiles = treeDigest(root);
  if (pluginFiles !== want) mismatch = `installed plugin files ${pluginFiles} differ from the selected ${want}: ${treeDiff(source, root).slice(0, 10).join(', ')}`;
  else if (identity.launcherSource !== 'plugin') mismatch = `the installed launcher resolves ${identity.launcherSource}, not the host-local install of the selected package`;
  else if (expectDist && identity.package?.distDigest !== treeDigest(expectDist)) mismatch = `the installed package dist ${identity.package?.distDigest} differs from the selected ${treeDigest(expectDist)}`;
  return { codexHome, identity, revision, ...(mismatch ? { mismatch } : {}) };
}

/**
 * Codex's config for an unattended `codex exec`: `existing` (what `codex plugin add` wrote) with a top-level
 * approval_policy first and approvals for the installed plugin's operator server after it.
 */
export function withApprovals(existing: string, tools: readonly string[], pluginId = PLUGIN_ID): string {
  const key = `plugins."${pluginId}".mcp_servers.orchestrator_operator`;
  return ['approval_policy = "never"', '', existing.trimEnd(), '', `[${key}]`, 'default_tools_approval_mode = "approve"', '',
    ...tools.flatMap((t) => [`[${key}.tools.${t}]`, 'approval_mode = "approve"', '']),
  ].join('\n');
}

#!/usr/bin/env node
// The benchmark fixture runner interface (GH-246): one fixed coding milestone, given identically to an orchestrated
// arm and a single-agent arm, and a separately held acceptance command. See docs/benchmark-fixture.md.
//
//   node scripts/benchmark-fixture.mjs describe
//   node scripts/benchmark-fixture.mjs materialize --dest <empty dir outside this checkout> --arm single|orchestrated
//   node scripts/benchmark-fixture.mjs accept <workspace> [--rev <ref>]
//
// Every command prints one JSON object on stdout. Exit codes: 0 success (accept: the candidate passes), 1 accept ran
// and the candidate fails, 2 usage or harness error. No command contacts the network.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURES_DIR = path.join(ROOT, 'test/fixtures/benchmark');
export const DEFAULT_FIXTURE = 'ledger-roundtrip';
export const ARMS = ['single', 'orchestrated'];

class UsageError extends Error {}

export function fixtureDir(name = DEFAULT_FIXTURE) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new UsageError(`invalid fixture name: ${name}`);
  const dir = path.join(FIXTURES_DIR, name);
  if (!existsSync(path.join(dir, 'fixture.json'))) throw new UsageError(`unknown fixture: ${name}`);
  return dir;
}

export function loadManifest(name = DEFAULT_FIXTURE) {
  const dir = fixtureDir(name);
  return { dir, manifest: JSON.parse(readFileSync(path.join(dir, 'fixture.json'), 'utf8')) };
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Files of a directory, relative, sorted, with forward slashes. */
export function listFiles(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(dir, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

/** The starting tree as { path, mode, sha256 } records. */
export function startFiles(name = DEFAULT_FIXTURE) {
  const { dir, manifest } = loadManifest(name);
  const start = path.join(dir, manifest.start);
  const exec = new Set(manifest.executable ?? []);
  return listFiles(start).map((rel) => ({
    path: rel,
    mode: exec.has(rel) ? '100755' : '100644',
    sha256: sha256(readFileSync(path.join(start, rel))),
  }));
}

export function requirementsText(name = DEFAULT_FIXTURE) {
  const { dir, manifest } = loadManifest(name);
  return readFileSync(path.join(dir, manifest.start, manifest.requirements), 'utf8');
}

/** `## ` sections of the requirements by title, each the verbatim text from its heading to the next. */
export function sections(text) {
  const out = new Map();
  const parts = text.split(/^(?=## )/m);
  for (const part of parts) {
    const m = /^## (.+)\n/.exec(part);
    if (m) out.set(m[1].trim(), part.replace(/\n+$/, '\n'));
  }
  return out;
}

/** The orchestrated arm's task graph: each task description is verbatim sections of the shared requirements. */
export function taskGraph(name = DEFAULT_FIXTURE, grouped = false) {
  const { manifest } = loadManifest(name);
  const reqs = requirementsText(name);
  const secs = sections(reqs);
  const pick = (title) => {
    const s = secs.get(title);
    if (s === undefined) throw new Error(`requirements have no section "${title}"`);
    return s;
  };
  const integrationCriteria = [
    `The section "${manifest.integration.section}" of ${manifest.requirements} holds on the assembled result.`,
    `The full public check (${manifest.publicCheck}) and held acceptance checks pass on the assembled result.`,
  ];
  const components = manifest.tasks.map((t) => ({
    id: t.id,
    title: t.title,
    description: t.sections.map(pick).join('\n'),
    acceptanceCriteria: [
      ...t.sections.filter((s) => s !== 'Overview').map((s) => `The section "${s}" of ${manifest.requirements} holds.`),
      `${t.checkCommand} passes.`,
    ],
    deps: [],
    scope: t.scope,
    integrationCriteria,
  }));
  const nodes = grouped ? [{
    id: 'AB',
    title: components.map((task) => task.title).join(' and '),
    description: [...new Set(manifest.tasks.flatMap((task) => task.sections))].map(pick).join('\n'),
    acceptanceCriteria: components.flatMap((task) => task.acceptanceCriteria),
    deps: [],
    scope: components.flatMap((task) => task.scope),
    integrationCriteria,
  }] : components;
  // Ungated: no human review inside the run; the held acceptance command is the judge.
  nodes.push({
    id: manifest.integration.id,
    kind: 'milestone',
    gated: false,
    title: manifest.integration.title,
    description: pick(manifest.integration.section),
    acceptanceCriteria: integrationCriteria,
    deps: nodes.map((t) => t.id),
  });
  return { nodes };
}

export function describe(name = DEFAULT_FIXTURE) {
  const { manifest } = loadManifest(name);
  const reqs = requirementsText(name);
  return {
    fixture: manifest.name,
    schema: manifest.schema,
    description: manifest.description,
    arms: ARMS,
    pinned: manifest.pinned,
    branch: manifest.git.branch,
    requirementsPath: manifest.requirements,
    requirementsSha256: sha256(reqs),
    publicCheck: manifest.publicCheck,
    files: startFiles(name),
    tasks: manifest.tasks.map((t) => ({ id: t.id, title: t.title, sections: t.sections, scope: t.scope })),
    integration: manifest.integration,
  };
}

/** A clean environment for git: no inherited GIT_* or user/system configuration, fixed identity and dates. */
function baseGitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  return { ...env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
}

export function gitEnv(manifest) {
  return {
    ...baseGitEnv(),
    GIT_AUTHOR_NAME: manifest.git.authorName,
    GIT_AUTHOR_EMAIL: manifest.git.authorEmail,
    GIT_AUTHOR_DATE: manifest.git.date,
    GIT_COMMITTER_NAME: manifest.git.authorName,
    GIT_COMMITTER_EMAIL: manifest.git.authorEmail,
    GIT_COMMITTER_DATE: manifest.git.date,
  };
}

function git(cwd, env, args) {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout.trim();
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Resolve `dest` (which may not exist yet) through its nearest existing ancestor's real path. */
function realDest(dest) {
  let existing = path.resolve(dest);
  const rest = [];
  while (!existsSync(existing)) {
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  return path.join(realpathSync(existing), ...rest);
}

function checkDest(dest) {
  const real = realDest(dest);
  if (isInside(real, realpathSync(ROOT))) {
    throw new UsageError(`--dest ${dest} is inside this checkout (${ROOT}); the held reference and checks would be reachable`);
  }
  if (existsSync(real) && (!statSync(real).isDirectory() || readdirSync(real).length > 0)) {
    throw new UsageError(`--dest ${dest} exists and is not an empty directory`);
  }
  return real;
}

/**
 * Copy `variant` files of the manifest into a tree. Only the fixture test uses this, through an import, to build
 * reference, partial and mismatch workspaces; the CLI offers no way to put held files into a workspace.
 */
export function applyVariant(name, variant, tree) {
  const { dir, manifest } = loadManifest(name);
  const files = manifest.variants?.[variant];
  if (!files) throw new UsageError(`unknown variant: ${variant}`);
  for (const [rel, src] of Object.entries(files)) {
    const to = path.join(tree, rel);
    mkdirSync(path.dirname(to), { recursive: true });
    writeFileSync(to, readFileSync(path.join(dir, src)));
  }
}

/**
 * Create a fresh repository holding exactly the starting tree in one commit on the fixture branch. Nothing is cloned,
 * so the repository holds no other object. The arm only labels the output: both arms get the same tree and the same
 * requirements; the orchestrated arm also gets the task graph built from verbatim sections of those requirements.
 */
export function materialize({ name = DEFAULT_FIXTURE, dest, arm, grouped = false }) {
  if (!dest) throw new UsageError('materialize needs --dest <dir>');
  if (!ARMS.includes(arm)) throw new UsageError(`materialize needs --arm ${ARMS.join('|')}`);
  const real = checkDest(dest);
  const { dir, manifest } = loadManifest(name);
  const start = path.join(dir, manifest.start);
  const files = startFiles(name);
  const created = !existsSync(real);
  mkdirSync(real, { recursive: true });
  let commit;
  let tree;
  try {
    for (const f of files) {
      const to = path.join(real, f.path);
      mkdirSync(path.dirname(to), { recursive: true });
      writeFileSync(to, readFileSync(path.join(start, f.path)));
      chmodSync(to, f.mode === '100755' ? 0o755 : 0o644);
    }
    const env = gitEnv(manifest);
    git(real, env, ['init', '-q', `--initial-branch=${manifest.git.branch}`, '--template=']);
    git(real, env, ['-c', 'core.autocrlf=false', '-c', 'core.fileMode=true', 'add', '-A']);
    git(real, env, ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--no-verify', '-m', manifest.git.message]);
    commit = git(real, env, ['rev-parse', 'HEAD']);
    tree = git(real, env, ['rev-parse', 'HEAD^{tree}']);
    if (manifest.pinned?.tree && (tree !== manifest.pinned.tree || commit !== manifest.pinned.commit)) {
      throw new Error(
        `starting tree drifted from the pin: tree ${tree} commit ${commit}, pinned tree ${manifest.pinned.tree} commit ${manifest.pinned.commit}`,
      );
    }
  } catch (error) {
    // Leave no half-made workspace behind: remove what this call wrote.
    if (created) rmSync(real, { recursive: true, force: true });
    else for (const e of readdirSync(real)) rmSync(path.join(real, e), { recursive: true, force: true });
    throw error;
  }
  const reqs = requirementsText(name);
  return {
    fixture: manifest.name,
    arm,
    dest: real,
    branch: manifest.git.branch,
    commit,
    tree,
    requirementsPath: manifest.requirements,
    requirementsSha256: sha256(reqs),
    requirements: reqs,
    ...(arm === 'orchestrated' ? { graph: taskGraph(name, grouped), taskCheckCommands: grouped ? { AB: manifest.tasks.map((t) => t.checkCommand).join(' && ') } : Object.fromEntries(manifest.tasks.map((t) => [t.id, t.checkCommand])) } : {}),
  };
}

/** Write the files under `rel` at commit `rev` of the repository `ws` into `to/rel`; false when `rel` is absent. */
function exportFromRev(ws, rev, rel, to) {
  const env = baseGitEnv();
  const commit = git(ws, env, ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`]);
  const listing = git(ws, env, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', rel]);
  let any = false;
  for (const record of listing.split('\0').filter(Boolean)) {
    const [meta, file] = record.split('\t');
    const [, type, id] = meta.split(' ');
    if (type !== 'blob') continue;
    const r = spawnSync('git', ['cat-file', 'blob', id], { cwd: ws, env, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git cat-file blob ${id} failed`);
    const out = path.join(to, file);
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, r.stdout);
    any = true;
  }
  return { any, commit };
}

/**
 * Run the held acceptance checks against a workspace: its working tree, or with `rev` the commit `rev` of its
 * repository (for the orchestrated arm, `main`, which publication moves without touching the working tree). Only
 * the candidate paths (the `src/` directory) are taken from the workspace; they are copied into a fresh copy of the
 * pristine starting tree outside the workspace, which is removed afterwards.
 */
export async function accept({ name = DEFAULT_FIXTURE, workspace, rev, evaluationImage }) {
  if (!workspace) throw new UsageError('accept needs <workspace>');
  const ws = path.resolve(workspace);
  if (!existsSync(ws) || !statSync(ws).isDirectory()) throw new UsageError(`workspace ${workspace} is not a directory`);
  const { dir, manifest } = loadManifest(name);
  const start = path.join(dir, manifest.start);
  const tmp = mkdtempSync(path.join(os.tmpdir(), `${manifest.name}-accept-`));
  try {
    const tree = path.join(tmp, 'tree');
    cpSync(start, tree, { recursive: true });
    const missing = [];
    let commit;
    for (const rel of manifest.candidate) {
      rmSync(path.join(tree, rel), { recursive: true, force: true });
      if (rev) {
        const r = exportFromRev(ws, rev, rel, tree);
        commit = r.commit;
        if (!r.any) missing.push(rel);
      } else if (existsSync(path.join(ws, rel))) {
        cpSync(path.join(ws, rel), path.join(tree, rel), { recursive: true, dereference: true });
      } else missing.push(rel);
    }
    const mod = await import(pathToFileURL(path.join(dir, manifest.acceptance)).href);
    const result = evaluationImage ? evaluateInContainer(mod, tree, evaluationImage) : mod.runAcceptance(tree);
    return {
      fixture: manifest.name,
      workspace: ws,
      source: rev ? { rev, commit } : 'workingTree',
      candidate: manifest.candidate,
      missing,
      ...result,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// The held checks remain in the host process. Only the pristine public tree plus the
// candidate's committed source enter this separate, networkless, read-only container.
function evaluateInContainer(mod, tree, image) {
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 15_000 }).trim();
  const id = docker('run', '--detach', '--pull=never', '--rm', '--network=none', '--read-only',
    '--user', `${process.getuid()}:${process.getgid()}`, '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--pids-limit=100', '--tmpfs', '/tmp', '--mount', `type=bind,source=${tree},target=${tree},readonly`,
    '--workdir', tree, '--entrypoint', 'sleep', image, '300');
  try {
    return mod.runAcceptance(tree, (_cwd, args) => {
      const r = spawnSync('docker', ['exec', id, 'node', ...args], { encoding: 'utf8', timeout: 60_000 });
      if (r.error || r.status === null || r.status >= 125) throw new Error(`candidate container execution failed: ${r.error?.message ?? r.stderr}`);
      return r;
    });
  } finally {
    docker('rm', '--force', id);
  }
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`--${key} needs a value`);
      opts[key] = value;
      i += 1;
    } else opts._.push(a);
  }
  return opts;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const opts = parseArgs(rest);
  const name = opts.fixture ?? DEFAULT_FIXTURE;
  if (command === 'describe') return { code: 0, out: describe(name) };
  if (command === 'materialize') return { code: 0, out: materialize({ name, dest: opts.dest, arm: opts.arm }) };
  if (command === 'accept') {
    const out = await accept({ name, workspace: opts._[0] ?? opts.workspace, rev: opts.rev, evaluationImage: opts['evaluation-image'] });
    return { code: out.ok ? 0 : 1, out };
  }
  throw new UsageError(
    'usage: benchmark-fixture.mjs describe | materialize --dest <dir> --arm single|orchestrated | accept <workspace> [--rev <ref>]',
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    ({ code, out }) => {
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      process.exitCode = code;
    },
    (error) => {
      process.stdout.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) + '\n');
      process.exitCode = 2;
    },
  );
}

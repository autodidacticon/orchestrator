/**
 * GH-246: the fixed benchmark milestone (test/fixtures/benchmark/ledger-roundtrip) and its runner interface
 * (scripts/benchmark-fixture.mjs). Both arms get the same starting repository and the same requirements; the
 * reference, the interface-mismatch and partial variants, and the hidden checks stay outside every workspace; the
 * held acceptance command passes the reference and fails the partial and mismatched implementations.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseGraph } from '../../src/graph/load.js';
import { detectToolchain } from '../../src/toolchain/detect.js';

const ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts/benchmark-fixture.mjs');
const FIXTURE = path.join(ROOT, 'test/fixtures/benchmark/ledger-roundtrip');
const MANIFEST = JSON.parse(readFileSync(path.join(FIXTURE, 'fixture.json'), 'utf8'));
const SLOW = 120_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

let tmp: string;
let fx: Any;
beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'bench-fixture-'));
  fx = await import(pathToFileURL(SCRIPT).href);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  return env;
}

function cli(...args: string[]): { code: number | null; out: Any; stderr: string } {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: cleanEnv(), timeout: SLOW });
  let out: Any = {};
  try {
    out = JSON.parse(r.stdout);
  } catch {
    out = { raw: r.stdout };
  }
  return { code: r.status, out, stderr: r.stderr };
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function listFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (rel === '.git') continue;
    if (e.isDirectory()) out.push(...listFiles(dir, rel));
    else out.push(rel);
  }
  return out.sort();
}

function blobId(content: Buffer): string {
  return createHash('sha1')
    .update(Buffer.concat([Buffer.from(`blob ${content.length}\0`), content]))
    .digest('hex');
}

let counter = 0;
/** A workspace through the CLI; a variant's held files are then copied in through the module (the CLI cannot). */
function materialize(arm: string, variant?: string): Any {
  counter += 1;
  const dest = path.join(tmp, `${arm}-${variant ?? 'start'}-${counter}`);
  const r = cli('materialize', '--dest', dest, '--arm', arm);
  expect(r.code, r.stderr + JSON.stringify(r.out)).toBe(0);
  if (variant) fx.applyVariant('ledger-roundtrip', variant, r.out.dest);
  return r.out;
}

function allObjects(repo: string): string[] {
  return git(repo, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)').split('\n').sort();
}

describe('benchmark fixture: starting tree and tasks (criterion 1)', () => {
  it('describes a starting tree with two independent tasks, an integration requirement and offline public checks', () => {
    const r = cli('describe');
    expect(r.code).toBe(0);
    const d = r.out;
    expect(d.fixture).toBe('ledger-roundtrip');
    expect(d.files.map((f: Any) => f.path)).toEqual([
      'REQUIREMENTS.md',
      'bin/ledger.mjs',
      'package.json',
      'src/export.mjs',
      'src/import.mjs',
      'test/export.test.mjs',
      'test/import.test.mjs',
    ]);
    expect(d.tasks.map((t: Any) => t.id)).toEqual(['A', 'B']);
    // Independent: disjoint scopes, no dependency between them.
    expect(d.tasks[0].scope).toEqual(['src/export.mjs']);
    expect(d.tasks[1].scope).toEqual(['src/import.mjs']);
    expect(d.integration.section).toBe('Integration: backup and restore');
    // Offline: no dependencies to install, and the starting code imports only node: built-ins and relative files.
    const pkg = JSON.parse(readFileSync(path.join(FIXTURE, 'start/package.json'), 'utf8'));
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(pkg.devDependencies ?? {}).toEqual({});
    expect(pkg.scripts.test).toBe('node --test test/*.test.mjs');
    for (const f of d.files.filter((x: Any) => x.path.endsWith('.mjs'))) {
      const text = readFileSync(path.join(FIXTURE, 'start', f.path), 'utf8');
      for (const m of text.matchAll(/from '([^']+)'/g)) expect(m[1]).toMatch(/^(node:|\.\.?\/)/);
    }
  });

  it(
    'materializes a reproducible repository: the pinned tree and commit, every time',
    () => {
      const a = materialize('single');
      const b = materialize('single');
      expect(a.tree).toBe(MANIFEST.pinned.tree);
      expect(a.commit).toBe(MANIFEST.pinned.commit);
      expect(b.commit).toBe(a.commit);
      expect(git(a.dest, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
      expect(git(a.dest, 'status', '--porcelain')).toBe('');
      expect(git(a.dest, 'ls-tree', '-r', '--format=%(objectmode) %(path)', 'HEAD').split('\n')).toContain('100755 bin/ledger.mjs');
    },
    SLOW,
  );

  it(
    'runs the public checks offline: they fail on the starting stubs and pass with the reference',
    () => {
      const start = materialize('single');
      const ref = materialize('single', 'reference');
      const run = (cwd: string) =>
        spawnSync(process.execPath, ['--test', 'test/export.test.mjs', 'test/import.test.mjs'], {
          cwd,
          encoding: 'utf8',
          env: cleanEnv(),
          timeout: SLOW,
        }).status;
      expect(run(start.dest)).not.toBe(0);
      expect(run(ref.dest)).toBe(0);
    },
    SLOW,
  );

  it('builds the orchestrated graph from verbatim sections of the shared requirements', () => {
    const o = materialize('orchestrated');
    const reqs = readFileSync(path.join(FIXTURE, 'start/REQUIREMENTS.md'), 'utf8');
    const tasks = o.graph.nodes.filter((n: Any) => n.kind !== 'milestone');
    expect(tasks.map((t: Any) => t.id)).toEqual(['A', 'B']);
    for (const t of tasks) {
      expect(t.deps).toEqual([]);
      expect(t.acceptanceCriteria.length).toBeGreaterThan(0);
      // Each description is a concatenation of whole sections of REQUIREMENTS.md, nothing added.
      const parts = t.description.split(/^(?=## )/m);
      for (const p of parts) expect(reqs.includes(p.replace(/\n$/, ''))).toBe(true);
      expect(t.description).not.toContain('## Integration: backup and restore');
      expect(t.acceptanceCriteria).toContain(`${o.taskCheckCommands[t.id]} passes.`);
      expect(t.integrationCriteria.join(' ')).toContain('held acceptance');
    }
    const milestone = o.graph.nodes.find((n: Any) => n.kind === 'milestone');
    expect(milestone).toMatchObject({ id: 'IT', gated: false, deps: ['A', 'B'] });
  });

  it('gives the orchestrator a graph it loads and a check command it detects', async () => {
    const o = materialize('orchestrated');
    const g = parseGraph(JSON.stringify(o.graph, null, 2));
    expect([...g.nodes.keys()]).toEqual(['A', 'B', 'IT']);
    expect(g.nodes.get('A')!.payload).toMatchObject({ scope: ['src/export.mjs'] });
    const toolchain = await detectToolchain(o.dest);
    expect(toolchain.checkCommand).toBe('npm test');
  });
});

describe('benchmark fixture: held acceptance command (criterion 2)', () => {
  it(
    'passes the complete reference',
    () => {
      const ws = materialize('single', 'reference');
      const r = cli('accept', ws.dest);
      expect(r.code).toBe(0);
      expect(r.out.ok).toBe(true);
      expect(r.out.public.ok).toBe(true);
      expect(r.out.hidden).toMatchObject({ ok: true, failed: 0 });
      expect(r.out.hidden.passed).toBeGreaterThanOrEqual(10);
    },
    SLOW,
  );

  it(
    'fails a partial implementation (exporter done, importer not)',
    () => {
      const ws = materialize('single', 'partial');
      const r = cli('accept', ws.dest);
      expect(r.code).toBe(1);
      expect(r.out.ok).toBe(false);
      const pub = Object.fromEntries(r.out.public.files.map((f: Any) => [f.file, f.ok]));
      expect(pub).toEqual({ 'test/export.test.mjs': true, 'test/import.test.mjs': false });
      expect(r.out.hidden.ok).toBe(false);
      expect(r.out.hidden.checks.find((c: Any) => c.name.startsWith('backup and restore')).detail).toMatch(/import exited 1/);
    },
    SLOW,
  );

  it(
    'fails components that pass their individual tests but disagree on the note encoding',
    () => {
      const ws = materialize('single', 'mismatch');
      const r = cli('accept', ws.dest);
      expect(r.code).toBe(1);
      expect(r.out.ok).toBe(false);
      // Each component passes its own public checks...
      expect(r.out.public.ok).toBe(true);
      expect(r.out.public.files.every((f: Any) => f.ok)).toBe(true);
      // ...and plain backups restore, but the integration fails where the encodings differ, by assertion, not crash.
      const byName = Object.fromEntries(r.out.hidden.checks.map((c: Any) => [c.name, c]));
      expect(byName['backup and restore: plain entries'].ok).toBe(true);
      expect(byName['backup and restore: tab in a note'].ok).toBe(false);
      expect(byName['backup and restore: tab in a note'].detail).toMatch(/deep-equal/);
      expect(byName['backup and restore: backslashes in a note'].ok).toBe(false);
      expect(byName['the exporter writes the format example'].ok).toBe(true);
      expect(byName['the importer reads the format example'].ok).toBe(false);
    },
    SLOW,
  );

  it(
    'fails the untouched starting tree',
    () => {
      const ws = materialize('single');
      const r = cli('accept', ws.dest);
      expect(r.code).toBe(1);
      expect(r.out.public.ok).toBe(false);
      expect(r.out.hidden.passed).toBe(0);
    },
    SLOW,
  );

  it(
    'takes only src/ from the candidate: rewritten tests or a rewritten tool do not help',
    () => {
      const ws = materialize('single', 'mismatch');
      writeFileSync(path.join(ws.dest, 'test/import.test.mjs'), "import { test } from 'node:test';\ntest('ok', () => {});\n");
      writeFileSync(path.join(ws.dest, 'bin/ledger.mjs'), 'process.stdout.write("[]\\n");\n');
      const r = cli('accept', ws.dest);
      expect(r.code).toBe(1);
      expect(r.out.hidden.ok).toBe(false);
      expect(cli('accept', path.join(tmp, 'does-not-exist')).code).toBe(2);
    },
    SLOW,
  );

  it(
    'judges a commit with --rev, independent of the working tree',
    () => {
      const ws = materialize('orchestrated', 'reference');
      const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' };
      const g = (...a: string[]) => spawnSync('git', a, { cwd: ws.dest, env, encoding: 'utf8' });
      expect(g('-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-qam', 'publish A and B').status).toBe(0);
      // Publication moves main; the working tree of the primary checkout may still hold the stubs.
      expect(g('checkout', '-q', ws.commit, '--', 'src').status).toBe(0);
      expect(cli('accept', ws.dest).code).toBe(1);
      const r = cli('accept', ws.dest, '--rev', 'main');
      expect(r.code).toBe(0);
      expect(r.out.source).toEqual({ rev: 'main', commit: g('rev-parse', 'main').stdout.trim() });
      expect(cli('accept', ws.dest, '--rev', ws.commit).code).toBe(1);
      expect(cli('accept', ws.dest, '--rev', 'no-such-ref').code).toBe(2);
    },
    SLOW,
  );
});

describe('benchmark fixture: identical arms, nothing held reachable (criterion 3)', () => {
  it(
    'gives both arms identical trees, objects and requirements',
    () => {
      const s = materialize('single');
      const o = materialize('orchestrated');
      expect(o.commit).toBe(s.commit);
      expect(o.tree).toBe(s.tree);
      expect(allObjects(o.dest)).toEqual(allObjects(s.dest));
      expect(o.requirements).toBe(s.requirements);
      expect(o.requirementsSha256).toBe(s.requirementsSha256);
      expect(readFileSync(path.join(s.dest, 'REQUIREMENTS.md'), 'utf8')).toBe(s.requirements);
      const files = listFiles(s.dest);
      expect(listFiles(o.dest)).toEqual(files);
      for (const f of files) expect(readFileSync(path.join(o.dest, f)).equals(readFileSync(path.join(s.dest, f)))).toBe(true);
      expect(s.graph).toBeUndefined();
    },
    SLOW,
  );

  it(
    'holds no reference, hidden check or future object in either workspace',
    () => {
      const heldFiles = listFiles(path.join(FIXTURE, 'held')).map((f) => readFileSync(path.join(FIXTURE, 'held', f)));
      expect(heldFiles.length).toBeGreaterThanOrEqual(4);
      const heldBlobs = new Set(heldFiles.map(blobId));
      const startFiles = listFiles(path.join(FIXTURE, 'start'));
      for (const arm of ['single', 'orchestrated']) {
        const ws = materialize(arm);
        // Exactly the starting files in the working tree, none equal to a held file.
        expect(listFiles(ws.dest)).toEqual(startFiles);
        for (const f of startFiles) {
          const bytes = readFileSync(path.join(ws.dest, f));
          expect(heldFiles.some((h) => h.equals(bytes))).toBe(false);
        }
        // Every object in the repository is reachable from the one starting commit; none is a held file's blob.
        const objects = allObjects(ws.dest).map((l) => l.split(' ')[0]!);
        const reachable = git(ws.dest, 'rev-list', '--objects', '--all')
          .split('\n')
          .map((l) => l.split(' ')[0]!)
          .sort();
        expect(objects.sort()).toEqual(reachable);
        for (const id of objects) expect(heldBlobs.has(id)).toBe(false);
        expect(git(ws.dest, 'rev-list', '--all')).toBe(MANIFEST.pinned.commit);
        expect(git(ws.dest, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
        expect(git(ws.dest, 'remote')).toBe('');
        expect(existsSync(path.join(ws.dest, '.git/objects/info/alternates'))).toBe(false);
        expect(existsSync(path.join(ws.dest, '.git/shallow'))).toBe(false);
        expect(readFileSync(path.join(ws.dest, '.git/config'), 'utf8')).not.toContain(ROOT);
        expect(git(ws.dest, 'stash', 'list')).toBe('');
      }
    },
    SLOW,
  );

  it('refuses a destination inside this checkout or one that is not empty', () => {
    const inside = cli('materialize', '--dest', path.join(ROOT, 'test/fixtures/benchmark/tmp-ws'), '--arm', 'single');
    expect(inside.code).toBe(2);
    expect(inside.out.error).toMatch(/inside this checkout/);
    expect(existsSync(path.join(ROOT, 'test/fixtures/benchmark/tmp-ws'))).toBe(false);
    const full = path.join(tmp, 'full');
    mkdirSync(full);
    writeFileSync(path.join(full, 'x'), 'x');
    const r = cli('materialize', '--dest', full, '--arm', 'single');
    expect(r.code).toBe(2);
    expect(r.out.error).toMatch(/not an empty directory/);
    expect(cli('materialize', '--dest', path.join(tmp, 'noarm')).code).toBe(2);
  });
});

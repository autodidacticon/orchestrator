import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Task 6.3 of openspec/changes/provider-profile-equivalence: final validation of the change and of the specs it
// leaves after an archive. The archive runs only in temporary copies of openspec/; the repository is not changed.
// The parsing checks below need no CLI; the archive and validate checks need OpenSpec 2.1.x on PATH (as
// test/host/openspec-strict.test.ts does) and are skipped with a warning otherwise.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CHANGE = 'provider-profile-equivalence';
const CHANGE_DIR = path.join(root, 'openspec', 'changes', CHANGE);
const CAPABILITIES = ['graph-import', 'model-selection', 'pull-runner'] as const;

type Section = 'ADDED' | 'MODIFIED' | 'REMOVED' | 'RENAMED' | undefined;
interface Requirement {
  name: string;
  section: Section;
  body: string;
  scenarios: string[];
  /** The whole block after the heading line, trimmed: body and every scenario with its WHEN/THEN lines. */
  text: string;
}

/** Requirements of a spec or delta spec, by name, with their delta section and scenario titles. */
function parseSpec(text: string): Map<string, Requirement> {
  const reqs = new Map<string, Requirement>();
  let section: Section;
  let current: Requirement | undefined;
  for (const line of text.split('\n')) {
    let m = /^## (ADDED|MODIFIED|REMOVED|RENAMED) Requirements\s*$/.exec(line);
    if (m) {
      section = m[1] as Section;
      current = undefined;
      continue;
    }
    if (/^## /.test(line)) {
      current = undefined;
      continue;
    }
    m = /^### Requirement:\s*(.+?)\s*$/.exec(line);
    if (m) {
      const name = m[1] ?? '';
      current = { name, section, body: '', scenarios: [], text: '' };
      if (reqs.has(name)) throw new Error(`duplicate requirement "${name}"`);
      reqs.set(name, current);
      continue;
    }
    if (!current) continue;
    current.text += `${line}\n`;
    m = /^#### Scenario:\s*(.+?)\s*$/.exec(line);
    if (m) current.scenarios.push(m[1] ?? '');
    else if (current.scenarios.length === 0 && !/^#/.test(line)) current.body += `${line}\n`;
  }
  for (const req of reqs.values()) req.text = req.text.trim();
  return reqs;
}

function read(file: string): string {
  return readFileSync(file, 'utf8');
}

function delta(dir: string, change: string, capability: string): Map<string, Requirement> | undefined {
  const file = path.join(dir, 'openspec', 'changes', change, 'specs', capability, 'spec.md');
  return existsSync(file) ? parseSpec(read(file)) : undefined;
}

function pendingChanges(dir: string): string[] {
  const changes = path.join(dir, 'openspec', 'changes');
  return readdirSync(changes)
    .filter((name) => name !== 'archive' && statSync(path.join(changes, name)).isDirectory())
    .sort();
}

function capabilitiesOf(dir: string, change: string): string[] {
  const specs = path.join(dir, 'openspec', 'changes', change, 'specs');
  if (!existsSync(specs)) return [];
  return readdirSync(specs).filter((c) => existsSync(path.join(specs, c, 'spec.md')));
}

function openspec(cwd: string, args: string[]) {
  return spawnSync('openspec', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NO_COLOR: '1' },
    maxBuffer: 64 * 1024 * 1024,
  });
}

function cliSkipReason(): string | undefined {
  const r = spawnSync('openspec', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error || r.status !== 0) return 'openspec is not on PATH';
  const version = r.stdout.trim();
  if (!/^2\.1\.\d+/.test(version)) return `openspec version is ${version || 'unknown'}, not 2.1.x`;
  return undefined;
}

const temps: string[] = [];
function tempCopy(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ppe-6.3-'));
  temps.push(dir);
  cpSync(path.join(root, 'openspec'), path.join(dir, 'openspec'), { recursive: true });
  return dir;
}
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function archive(dir: string, change: string): { ok: boolean; output: string } {
  const r = openspec(dir, ['archive', change, '--yes']);
  const moved = !existsSync(path.join(dir, 'openspec', 'changes', change));
  return { ok: r.status === 0 && moved, output: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

interface Issue {
  level: string;
  path: string;
  message: string;
}
function strictProblems(dir: string, args: string[]): { problems: string[]; status: number | null } {
  const r = openspec(dir, [...args, '--strict', '--json']);
  let items: Array<{ id: string; valid: boolean; issues: Issue[] }>;
  try {
    items = (JSON.parse(r.stdout) as { items: typeof items }).items;
  } catch {
    throw new Error(`openspec ${args.join(' ')} --strict --json printed no JSON (exit ${r.status}):\n${r.stdout}${r.stderr}`);
  }
  const problems: string[] = [];
  for (const item of items) {
    if (!item.valid && item.issues.length === 0) problems.push(`${item.id}: invalid`);
    for (const issue of item.issues) problems.push(`${item.id}: ${issue.path}: ${issue.level} ${issue.message}`);
  }
  return { problems, status: r.status };
}

/** Other pending changes with a delta for one of this change's capabilities. */
function sharingChanges(dir: string): Array<{ change: string; capability: string }> {
  const out: Array<{ change: string; capability: string }> = [];
  for (const change of pendingChanges(dir)) {
    if (change === CHANGE) continue;
    for (const cap of capabilitiesOf(dir, change)) {
      if ((CAPABILITIES as readonly string[]).includes(cap)) out.push({ change, capability: cap });
    }
  }
  return out;
}

// Once the operator archives this change, these checks have nothing left to check.
const archived = !existsSync(CHANGE_DIR);
if (archived) console.warn(`task-6.3 merged-specs: skipped: ${CHANGE} is no longer pending`);

describe.skipIf(archived)('task 6.3: the change deltas (no CLI)', () => {
  it('every delta requirement has a body with SHALL and at least one scenario', () => {
    const problems: string[] = [];
    for (const cap of CAPABILITIES) {
      const d = delta(root, CHANGE, cap);
      expect(d, `delta spec for ${cap}`).toBeDefined();
      for (const req of d!.values()) {
        expect(req.section === 'ADDED' || req.section === 'MODIFIED', `${cap}/${req.name} section`).toBe(true);
        if (!/\bSHALL\b/.test(req.body)) problems.push(`${cap}/${req.name}: no SHALL in body`);
        if (req.scenarios.length === 0) problems.push(`${cap}/${req.name}: no scenario`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('ADDED requirements are new and MODIFIED requirements exist in the current specs and keep all their scenarios', () => {
    const problems: string[] = [];
    let modified = 0;
    for (const cap of CAPABILITIES) {
      const base = parseSpec(read(path.join(root, 'openspec', 'specs', cap, 'spec.md')));
      for (const req of delta(root, CHANGE, cap)!.values()) {
        const current = base.get(req.name);
        if (req.section === 'ADDED' && current) problems.push(`${cap}/${req.name}: ADDED but already in the spec`);
        if (req.section !== 'MODIFIED') continue;
        modified += 1;
        if (!current) {
          problems.push(`${cap}/${req.name}: MODIFIED but not in the spec`);
          continue;
        }
        // A MODIFIED block replaces the whole requirement on archive, so a scenario missing here would be lost.
        for (const s of current.scenarios) {
          if (!req.scenarios.includes(s)) problems.push(`${cap}/${req.name}: drops scenario "${s}"`);
        }
      }
    }
    expect(modified).toBe(15);
    expect(problems).toEqual([]);
  });

  it('no other pending change touches the same requirement of a capability this change touches', () => {
    const owners = new Map<string, string[]>();
    for (const change of pendingChanges(root)) {
      for (const cap of capabilitiesOf(root, change)) {
        for (const name of delta(root, change, cap)!.keys()) {
          const key = `${cap}/${name}`;
          owners.set(key, [...(owners.get(key) ?? []), change]);
        }
      }
    }
    // Overlaps between two other changes (e.g. the m6 cluster-runtime deltas) are recorded in evidence/task-6.3.md,
    // not asserted here: this change cannot repair them.
    const overlaps = [...owners]
      .filter(([, changes]) => changes.length > 1 && changes.includes(CHANGE))
      .map(([k, c]) => `${k}: ${c.join(', ')}`);
    expect(overlaps).toEqual([]);

    // model-selection and pull-runner are this change's alone; graph-import may be shared (add-issue-ownership at
    // the time of task 6.3), and the CLI test below checks that sharing is order independent.
    const shared = sharingChanges(root).map((s) => s.capability);
    expect(shared.filter((c) => c !== 'graph-import')).toEqual([]);
  });

  it('the acceptance manifest of task 6.1 lists exactly the scenarios of the three deltas', () => {
    const manifest = JSON.parse(read(path.join(root, 'test/fixtures/equivalence/e2e/acceptance-manifest.json'))) as {
      change: string;
      entries: Array<{ spec?: string; requirement?: string; scenario?: string }>;
    };
    expect(manifest.change).toBe(CHANGE);
    const listed = new Set(
      manifest.entries
        .filter((e) => (CAPABILITIES as readonly string[]).includes(e.spec ?? '') && e.scenario)
        .map((e) => `${e.spec}/${e.requirement}/${e.scenario}`),
    );
    const scenarios = new Set<string>();
    for (const cap of CAPABILITIES) {
      for (const req of delta(root, CHANGE, cap)!.values()) {
        for (const s of req.scenarios) scenarios.add(`${cap}/${req.name}/${s}`);
      }
    }
    // 120 original scenarios plus the 8 of the two repair requirements (task 7.4: route enforcement in pull workers, recovery across policy changes).
    expect(scenarios.size).toBe(128);
    expect([...listed].sort()).toEqual([...scenarios].sort());
  });

  it('every checked task in tasks.md has an evidence file and every evidence file belongs to a known task', () => {
    const tasks = read(path.join(CHANGE_DIR, 'tasks.md'));
    const lines = [...tasks.matchAll(/^- \[( |x)\] (\d+\.\d+) /gm)].map((m) => ({ checked: m[1] === 'x', id: m[2] ?? '' }));
    const ids = lines.map((l) => l.id);
    expect(new Set(ids).size, 'task IDs are unique').toBe(ids.length);
    // Sections 1 to 6 are the 27 original tasks, all complete. Section 7 holds the review v1 repairs. The coordinator
    // checks each repair when it is accepted, so a repair may still be pending here; task 7.4 and the milestone review
    // require all 31 to be checked at acceptance.
    const original = lines.filter((l) => Number(l.id.split('.')[0]) <= 6);
    const repairs = lines.filter((l) => l.id.startsWith('7.'));
    expect(original).toHaveLength(27);
    expect(repairs.map((l) => l.id)).toEqual(['7.1', '7.2', '7.3', '7.4']);
    expect(lines).toHaveLength(31);
    const evidence = readdirSync(path.join(CHANGE_DIR, 'evidence'))
      .map((f) => /^task-(\d+\.\d+)\.md$/.exec(f)?.[1])
      .filter((id): id is string => Boolean(id));
    expect(original.filter((l) => !l.checked).map((l) => l.id)).toEqual([]);
    expect(original.filter((l) => !evidence.includes(l.id)).map((l) => l.id)).toEqual([]);
    expect(lines.filter((l) => l.checked && !evidence.includes(l.id)).map((l) => l.id)).toEqual([]);
    expect(evidence.filter((id) => !ids.includes(id))).toEqual([]);
    // The execution scopes name only tasks of this checklist, each once.
    const scoped = (JSON.parse(read(path.join(CHANGE_DIR, 'execution-scopes.json'))) as { tasks: Array<{ task: string }> }).tasks.map((t) => t.task);
    expect(new Set(scoped).size).toBe(scoped.length);
    expect(scoped.filter((id) => !ids.includes(id))).toEqual([]);
    expect(repairs.filter((l) => !scoped.includes(l.id)).map((l) => l.id)).toEqual([]);
  });
});

function archiveSnapshot(): Map<string, string> {
  const files = new Map<string, string>();
  for (const tree of ['openspec/specs', 'openspec/changes/archive']) {
    for (const entry of readdirSync(path.join(root, tree), { encoding: 'utf8', recursive: true })) {
      const relative = path.join(tree, entry);
      const file = path.join(root, relative);
      if (statSync(file).isFile()) files.set(relative, createHash('sha256').update(readFileSync(file)).digest('hex'));
    }
  }
  return files;
}

const reason = cliSkipReason();
if (reason) console.warn(`task-6.3 merged-specs: CLI checks skipped: ${reason}`);

describe.skipIf(archived || Boolean(reason))('task 6.3: strict validation and temporary archives (OpenSpec CLI)', () => {
  let before: Map<string, string>;
  beforeAll(() => {
    before = archiveSnapshot();
  });

  it('the change validates with --strict', () => {
    const { problems, status } = strictProblems(root, ['validate', CHANGE, '--type', 'change']);
    expect(problems).toEqual([]);
    expect(status).toBe(0);
  });

  it('archiving only this change leaves strict-valid specs holding every delta requirement and scenario', () => {
    const dir = tempCopy();
    const before = Object.fromEntries(CAPABILITIES.map((c) => [c, read(path.join(dir, 'openspec', 'specs', c, 'spec.md'))]));
    const deltas = Object.fromEntries(CAPABILITIES.map((c) => [c, delta(dir, CHANGE, c)!]));
    const r = archive(dir, CHANGE);
    expect(r.ok, r.output).toBe(true);

    const missing: string[] = [];
    for (const cap of CAPABILITIES) {
      const text = read(path.join(dir, 'openspec', 'specs', cap, 'spec.md'));
      expect(text).not.toBe(before[cap]);
      const merged = parseSpec(text);
      for (const req of deltas[cap]!.values()) {
        const got = merged.get(req.name);
        if (!got) missing.push(`${cap}/${req.name}`);
        else if (got.text !== req.text) missing.push(`${cap}/${req.name}: merged block differs from the delta block`);
      }
    }
    expect(missing).toEqual([]);

    const { problems, status } = strictProblems(dir, ['validate', '--specs']);
    expect(problems).toEqual([]);
    expect(status).toBe(0);
  }, 120_000);

  it('every pending change archives in the first round in directory order and the result validates with --strict', () => {
    const dir = tempCopy();
    const failed: string[] = [];
    for (const change of pendingChanges(dir)) {
      const r = archive(dir, change);
      if (!r.ok) failed.push(`${change}: ${r.output}`);
    }
    expect(failed).toEqual([]);
    expect(pendingChanges(dir)).toEqual([]);
    const { problems, status } = strictProblems(dir, ['validate', '--specs']);
    expect(problems).toEqual([]);
    expect(status).toBe(0);
  }, 300_000);

  it('a capability shared with another pending change merges to the same spec in either archive order', () => {
    for (const { change: other, capability } of sharingChanges(root)) {
      const results: string[] = [];
      for (const order of [
        [CHANGE, other],
        [other, CHANGE],
      ]) {
        const dir = tempCopy();
        for (const change of order) {
          const r = archive(dir, change);
          expect(r.ok, `${order.join(' then ')}: ${change}: ${r.output}`).toBe(true);
        }
        results.push(read(path.join(dir, 'openspec', 'specs', capability, 'spec.md')));
      }
      // Requirement order may follow archive order; the requirement set and every whole block must be identical.
      const a = parseSpec(results[0] ?? '');
      const b = parseSpec(results[1] ?? '');
      expect(a.size).toBeGreaterThan(0);
      expect([...a.keys()].sort(), `${capability} with ${other}`).toEqual([...b.keys()].sort());
      for (const [name, req] of a) expect(b.get(name)?.text, `${capability}/${name} with ${other}`).toBe(req.text);
    }
  }, 300_000);

  it('the repository was not changed: the change is still pending and openspec/specs are untouched', () => {
    expect(existsSync(CHANGE_DIR)).toBe(true);
    expect(archiveSnapshot()).toEqual(before);
    expect(readdirSync(path.join(root, 'openspec', 'changes', 'archive')).some((d) => d.endsWith(`-${CHANGE}`))).toBe(false);
  });
});

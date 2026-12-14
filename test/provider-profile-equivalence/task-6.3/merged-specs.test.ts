import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const change = 'provider-profile-equivalence';
const changes = path.join(root, 'openspec', 'changes');
const archive = path.join(changes, 'archive', `2026-12-13-${change}`);
const capabilities = ['graph-import', 'model-selection', 'pull-runner'];

function read(...parts: string[]): string {
  return readFileSync(path.join(...parts), 'utf8');
}

interface Requirement {
  section: string;
  body: string;
  scenarios: string[];
}

function requirements(file: string) {
  const entries = new Map<string, Requirement>();
  let section = '';
  let current: Requirement | undefined;
  for (const line of read(file).split('\n')) {
    if (line.startsWith('## ')) {
      section = line.trim();
      current = undefined;
    } else if (line.startsWith('### Requirement:')) {
      const name = line.slice('### Requirement:'.length).trim();
      expect(entries.has(name), `duplicate requirement ${name} in ${file}`).toBe(false);
      current = { section, body: '', scenarios: [] };
      entries.set(name, current);
    } else if (current && line.startsWith('#### Scenario:')) {
      current.scenarios.push(line.slice('#### Scenario:'.length).trim());
    } else if (current && !current.scenarios.length) {
      current.body += `${line}\n`;
    }
  }
  expect(entries.size, file).toBeGreaterThan(0);
  return entries;
}

const manifest = JSON.parse(read(root, 'test/fixtures/equivalence/e2e/acceptance-manifest.json')) as {
  change: string;
  entries: { spec: string; requirement: string; scenario: string }[];
};

describe('task 6.3: archived provider profile equivalence', () => {
  it('has one archived change with the expected capability deltas', () => {
    expect(manifest.change).toBe(change);
    expect(existsSync(path.join(changes, change))).toBe(false);
    expect(readdirSync(path.join(changes, 'archive')).filter((d) => d.endsWith(`-${change}`))).toEqual([path.basename(archive)]);
    expect(readdirSync(path.join(archive, 'specs')).sort()).toEqual(capabilities);
  });

  it.each(capabilities)('keeps the archived %s scenarios in the canonical spec and the acceptance manifest', (capability) => {
    const delta = requirements(path.join(archive, 'specs', capability, 'spec.md'));
    const canonical = requirements(path.join(root, 'openspec', 'specs', capability, 'spec.md'));
    const scenarios: string[] = [];
    for (const [name, req] of delta) {
      expect(['## ADDED Requirements', '## MODIFIED Requirements'], name).toContain(req.section);
      expect(req.body, name).toMatch(/\bSHALL\b/);
      expect(req.scenarios.length, name).toBeGreaterThan(0);
      expect(canonical.get(name)?.scenarios, name).toEqual(expect.arrayContaining(req.scenarios));
      for (const scenario of req.scenarios) scenarios.push(`${name} / ${scenario}`);
    }

    const listed = manifest.entries.filter((e) => e.spec === capability).map((e) => `${e.requirement} / ${e.scenario}`);
    expect(listed.sort()).toEqual(scenarios.sort());
  });

  it('has a completed task and nonempty evidence for every implementation and review issue', () => {
    const tasks = read(archive, 'tasks.md');
    expect(tasks).not.toMatch(/^- \[ \]/m);
    const ids = [...tasks.matchAll(/^- \[x\] (\d+\.\d+) /gm)].map((m) => m[1]!).sort();
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    const issues = [...read(archive, 'execution-issues.md').matchAll(/^\| (\d+\.\d+) \|/gm)].map((m) => m[1]!);
    expect(issues.sort()).toEqual(ids);
    const files = readdirSync(path.join(archive, 'evidence')).filter((file) => file.startsWith('task-'));
    expect(files.sort()).toEqual(ids.map((id) => `task-${id}.md`).sort());
    for (const file of files) expect(read(archive, 'evidence', file).trim(), file).not.toBe('');
    const scopes = JSON.parse(read(archive, 'execution-scopes.json')) as { tasks: { task: string }[] };
    const scoped = scopes.tasks.map((entry) => entry.task);
    expect(new Set(scoped).size).toBe(scoped.length);
    expect(ids).toEqual(expect.arrayContaining(scoped));
    expect(scoped).toEqual(expect.arrayContaining(ids.filter((id) => id.startsWith('7.'))));
  });
});

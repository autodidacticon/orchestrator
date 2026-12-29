import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Source: GitHub issue #289 proposal: the run skill of every host re-imports only when the tracker changed, and reports a refused reload once.
const SKILLS = {
  'claude-code': 'hosts/claude-code/skills/run/SKILL.md',
  opencode: 'hosts/opencode/skills/run/SKILL.md',
  codex: 'hosts/codex/skills/run/references/tracker.md',
  agy: 'hosts/agy/skills/orchestrator-run/references/tracker.md',
};

describe('run skills refresh the tracker only when it changed', () => {
  for (const [host, file] of Object.entries(SKILLS)) {
    it(`${host}: reads issue times, imports nothing when none is newer, reports a refused reload once`, () => {
      const text = readFileSync(path.join(root, file), 'utf8').replace(/\s+/g, ' ');
      const start = text.indexOf('2d. Refresh the tracker');
      expect(start, 'section 2d exists').toBeGreaterThan(-1);
      const section = text.slice(start, start + 4500);
      for (const needle of ['`trackerRefreshDue: true`', '`observed`', '`signatures`', '`trackerImport`', '`importRoot`', '`importOptions`', '`status.external`', 'by its own issue id', 'never use one capped list', 'with `failed: true`', 'tell the user once, until a refresh succeeds', 'with `observed` set to `signatures` and stop', 'do not call `import_issues`', '`options` set to `trackerImport.importOptions`', 'then read a fresh digest', '`accepted: false`', '`depsChangedStarted`', 'every set you already reported in this run', 'Never apply the change yourself', 'make no tracker read']) {
        expect(section, needle).toContain(needle);
      }
    });
  }
  it('every host keeps monitoring a stalled run that refreshes, and the Codex, OpenCode and Antigravity run skills point at section 2d', () => {
    for (const file of ['hosts/claude-code/skills/run/SKILL.md', 'hosts/opencode/skills/run/SKILL.md', 'hosts/codex/skills/run/references/interventions.md', 'hosts/agy/skills/orchestrator-run/references/interventions.md']) {
      expect(readFileSync(path.join(root, file), 'utf8').replace(/\s+/g, ' ')).toContain('keep monitoring with `wait` while you wait');
    }
    for (const file of ['hosts/codex/skills/run/SKILL.md', 'hosts/opencode/skills/run/SKILL.md', 'hosts/agy/skills/orchestrator-run/SKILL.md']) {
      expect(readFileSync(path.join(root, file), 'utf8').replace(/\s+/g, ' ')).toContain('When `trackerRefreshDue` is true, refresh the tracker (section 2d)');
    }
  });
});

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
    it(`${host}: reads signatures, imports nothing when none changed, reports a refused reload once`, () => {
      const text = readFileSync(path.join(root, file), 'utf8').replace(/\s+/g, ' ');
      const start = text.indexOf('2d. Refresh the tracker');
      expect(start, 'section 2d exists').toBeGreaterThan(-1);
      const section = text.slice(start, start + 7000);
      for (const needle of ['`trackerRefreshDue: true`', '`observed`', '`trackerImport`', '`importRoot`', '`importOptions`', 'one compact list query', '`{ absent: true }`', 'you never hash or compare anything', 'never one capped list', 'with `failed: true`', 'tell the user once, until a refresh succeeds', 'When the answer has `unchanged: true`, stop', 'do not call `import_issues`', '`options` set to `trackerImport.importOptions`', 'then read a fresh digest', '`accepted: false`', '`graphReadFailed`', '`depsChangedStarted`', 'every set you already reported in this run', 'Never apply the change yourself', 'including the closing summary', 'make no tracker read', 'it is not a second full import', '`trackerAcceptedBlockers`']) {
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
  it('every import skill seeds tracker.observed from the reads the import already made', () => {
    for (const file of ['hosts/claude-code/skills/import/SKILL.md', 'hosts/codex/skills/import/SKILL.md', 'hosts/opencode/skills/import/SKILL.md', 'hosts/agy/skills/orchestrator-import/SKILL.md']) {
      const text = readFileSync(path.join(root, file), 'utf8').replace(/\s+/g, ' ');
      expect(text, file).toContain('pass `tracker.observed`');
      expect(text, file).toContain('not from a new read');
      expect(text, file).toContain('send no hash');
    }
  });
});

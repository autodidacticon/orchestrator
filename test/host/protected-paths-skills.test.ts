import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { skillText } from './skill-text.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Source: GitHub issue #286 acceptance criteria: the run skill of every host tells the user which files held the job and waits.
const RUN_SKILLS: Record<string, string> = {
  'claude-code': 'hosts/claude-code/skills/run/SKILL.md',
  opencode: 'hosts/opencode/skills/run/SKILL.md',
  codex: 'hosts/codex/skills/run/SKILL.md',
  agy: 'hosts/agy/skills/orchestrator-run/SKILL.md',
};

describe('run skills present a held job and wait for the user', () => {
  for (const [host, file] of Object.entries(RUN_SKILLS)) {
    it(`${host}: names heldForAccept, its files, both tools and the wait`, () => {
      const text = skillText(path.join(root, file)).replace(/\s+/g, ' ');
      const start = text.indexOf('**heldForAccept** non-empty');
      expect(start, 'the heldForAccept step exists').toBeGreaterThan(-1);
      const step = text.slice(start, start + 1100);
      for (const needle of ['`verifier.protectedPaths`', '`files`', 'wait for the user', "`accept_held` with the task and the entry's `holdId`", "`reject_held` with the task, the entry's `holdId` and their reason", 'held again for another decision when that recheck gives a different protected change']) expect(step, needle).toContain(needle);
    });
  }
});

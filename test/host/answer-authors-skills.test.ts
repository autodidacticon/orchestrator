import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Source: GitHub issue #288 acceptance criteria: the run skill of every host states the rule.
const TRACKER_SECTIONS: Record<string, { file: string; list: string }> = {
  'claude-code': { file: 'hosts/claude-code/skills/run/SKILL.md', list: 'policy.answerAuthors' },
  opencode: { file: 'hosts/opencode/skills/run/SKILL.md', list: 'policy.answerAuthors' },
  codex: { file: 'hosts/codex/skills/run/references/tracker.md', list: 'digest.trackerAnswerAuthors' },
  agy: { file: 'hosts/agy/skills/orchestrator-run/references/tracker.md', list: 'digest.trackerAnswerAuthors' },
};

describe('run skills relay a comment only with its author, and report a 403 once', () => {
  for (const [host, { file, list }] of Object.entries(TRACKER_SECTIONS)) {
    it(`${host}: passes author and commentId, names the list, tells the user once on 403`, () => {
      const text = readFileSync(path.join(root, file), 'utf8').replace(/\s+/g, ' ');
      const start = text.indexOf('Relay answers from the tracker');
      expect(start, 'section 2b exists').toBeGreaterThan(-1);
      const section = text.slice(start, start + 2500);
      for (const needle of ['--json comments', '`isMinimized`', '`author.login`', "passing the comment's `author`", '`commentId`', 'answers 403', `\`${list}\``, 'tell the user once', 'do not mention that comment again in later progress updates or your final summary', "comment's link", '`tracker.answerAuthors`', 'answers 409']) {
        expect(section, needle).toContain(needle);
      }
    });
  }
});

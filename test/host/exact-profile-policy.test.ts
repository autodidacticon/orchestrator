import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Task 2.2 of openspec/changes/provider-profile-equivalence: every host's import skill documents the exact-task escape
// hatch, that a bad value fails the import without replacing the graph, and that the fix is to correct the label.
describe('import skills document profile-policy:exact', () => {
  it.each(['codex', 'claude-code', 'opencode', 'agy'])('%s', (host) => {
    const folder = host === 'agy' ? 'orchestrator-import' : 'import';
    const imp = readFileSync(`hosts/${host}/skills/${folder}/SKILL.md`, 'utf8').replace(/\s+/g, ' ');
    for (const text of [
      '`profile-policy:exact`',
      '`profilePolicy: exact`',
      'exact in every mode',
      'stays available to a matching worker',
      'off by default',
      'the import fails naming the issue and the label',
      'active graph is left unchanged',
      'Correct the label on the issue',
      'If the import failed on a `profile-policy:` label',
    ])
      expect(imp, text).toContain(text);
  });
});

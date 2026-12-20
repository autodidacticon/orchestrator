import { skillText } from './skill-text.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The host skills are the production vendor adapters. Their protocol must agree with
// the tested API, especially that unknown ownership is never treated as unassigned.
const skillFolder = (host: string, skill: string) => (host === 'agy' ? `orchestrator-${skill}` : skill);

describe('host ownership protocol', () => {
  it.each(['codex', 'claude-code', 'opencode', 'agy'])('%s imports concrete identities and drains assignment before work', host => {
    const imp = readFileSync(`hosts/${host}/skills/${skillFolder(host, 'import')}/SKILL.md`, 'utf8');
    const run = skillText(`hosts/${host}/skills/${skillFolder(host, 'run')}/SKILL.md`);
    for (const text of ['tracker.assignee', 'query: "me"', 'accountId', 'gh api user --jq .login', 'assignees(first:100)', 'unknown ownership', 'assignedAsExternal']) expect(imp).toContain(text);
    for (const text of ['ownershipPending', 'assigned: true, assignees:', 'assigned: false, assignees:', 'assignee: <user id>', 'accountId: <accountId>', '--add-assignee <login>', 'Re-read the full list', 'Never replace the assignee list']) expect(run).toContain(text);
    expect(run.indexOf('- `assign { assignee }`')).toBeLessThan(run.indexOf('- `setState`:'));
  });
});

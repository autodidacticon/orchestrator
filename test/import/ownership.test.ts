import { describe, expect, it } from 'vitest';
import { mapIssues } from '../../src/import/mapping.js';

describe('issue ownership mapping', () => {
  const issues = [
    { id: 'E', state: 'open' },
    { id: 'free', parent: 'E', state: 'open', assignees: [] },
    { id: 'mine', parent: 'E', state: 'open', assignees: ['bot'] },
    { id: 'human', parent: 'E', state: 'open', assignees: ['alice'] },
    { id: 'shared', parent: 'E', state: 'open', assignees: ['bot', 'alice'] },
    { id: 'dependent', parent: 'E', state: 'open', blockedBy: ['human'] },
    { id: 'closed', parent: 'E', state: 'done', assignees: ['alice'] },
    { id: 'active', parent: 'E', state: 'inProgress', assignees: ['alice'] },
    { id: 'myActive', parent: 'E', state: 'inProgress', assignees: ['bot'] },
    { id: 'unassignedActive', parent: 'E', state: 'inProgress', assignees: [] },
  ];

  it.each(['linear', 'atlassian', 'github'])('respects other owners for %s, including multi-assignee issues', (kind) => {
    const r = mapIssues({ root: 'E', issues, tracker: { kind, assignee: 'bot' }, options: { inProgress: 'task' } });
    const nodes = Object.fromEntries(r.nodes.map(n => [n.id, n]));
    expect(nodes.free).toMatchObject({ kind: 'task', assignees: [] });
    expect(nodes.mine).toMatchObject({ kind: 'task', assignees: ['bot'] });
    for (const id of ['human', 'shared', 'active']) expect(nodes[id]).toMatchObject({ kind: 'external', done: false, externalCause: 'ownership' });
    expect(nodes.shared?.assignees).toEqual(['bot', 'alice']);
    expect(nodes.closed).toMatchObject({ kind: 'external', done: true });
    expect(nodes.dependent?.deps).toEqual(['human']);
    expect(r.summary.assignedAsExternal).toEqual(['human', 'shared', 'active']);
  });

  it('retains own in-progress issues as tasks, but leaves unassigned in-progress work external by default', () => {
    const r = mapIssues({ root: 'E', issues, tracker: { kind: 'linear', assignee: 'bot' } });
    expect(r.nodes.find(n => n.id === 'myActive')?.kind).toBe('task');
    expect(r.nodes.find(n => n.id === 'unassignedActive')?.kind).toBe('external');
    expect(r.summary.inProgressAsExternal).toEqual(['unassignedActive']);
  });

  it('treats assigned issues as external without a configured target; only GitHub ignores case', () => {
    expect(mapIssues({ root: 'E', issues }).summary.assignedAsExternal).toContain('mine');
    for (const kind of ['linear', 'atlassian', 'github']) {
      const r = mapIssues({ root: 'E', issues, tracker: { kind, assignee: 'BOT' } });
      expect(r.nodes.find(n => n.id === 'mine')?.kind).toBe(kind === 'github' ? 'task' : 'external');
    }
  });

  it('validates identities and preserves missing legacy ownership as unknown', () => {
    for (const assignees of ['bot', [null], [' ']]) {
      expect(() => mapIssues({ root: 'E', issues: [issues[0], { ...issues[1], assignees }] })).toThrow(/assignees/);
    }
    expect(() => mapIssues({ root: 'E', issues, tracker: { kind: 'linear', assignee: ' ' } })).toThrow(/assignee/);
    expect(mapIssues({ root: 'E', issues }).nodes.find(n => n.id === 'dependent')).not.toHaveProperty('assignees');
  });
});

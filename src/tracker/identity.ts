import type { TrackerRecord } from '../state/store.js';

/** GitHub logins ignore case; Linear user ids and Jira accountIds are opaque. */
export function sameAssignee(a: string, b: string, kind?: TrackerRecord['kind']): boolean {
  return kind === 'github' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function hasOtherAssignee(assignees: readonly string[], target?: string, kind?: TrackerRecord['kind']): boolean {
  return assignees.some((id) => target === undefined || !sameAssignee(id, target, kind));
}

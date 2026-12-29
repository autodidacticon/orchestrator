/**
 * Tracker mirroring policy: when effects are derived and for which nodes.
 * See specs/tracker-sync "Tracker policy".
 */
import type { Config } from '../config.js';
import type { GraphNode } from '../graph/model.js';
import { sameAssignee } from './identity.js';
import { runIdOf, type Store, trackerOf } from '../state/store.js';

export function trackerEnabled(config: Config, store: Store): boolean {
  switch (config.tracker.enabled) {
    case 'never':
      return false;
    case 'always':
      return true;
    default:
      return trackerOf(store) !== undefined;
  }
}

/** A node mirrors to a tracker only when its payload carries a tracker identity. */
export function hasTrackerIdentity(node: GraphNode): boolean {
  if (node.kind === 'external') return false;
  const url = node.payload['url'];
  const state = node.payload['trackerState'];
  return (typeof url === 'string' && url.length > 0) || typeof state === 'string';
}

/** Who may answer by comment: `tracker.answerAuthors`, else the recorded assignee, else nobody. */
export function answerAuthorsOf(config: Config, store: Store): string[] {
  const listed = config.tracker.answerAuthors;
  if (listed.length > 0) return [...listed];
  const assignee = trackerOf(store)?.assignee;
  return assignee ? [assignee] : [];
}

export function mayAnswerByComment(config: Config, store: Store, author: string): boolean {
  const kind = trackerOf(store)?.kind;
  return answerAuthorsOf(config, store).some((a) => sameAssignee(a, author, kind));
}

/** What a drainer needs to know, returned with pending effects. */
export function policyReport(config: Config, store: Store): Record<string, unknown> {
  const t = config.tracker;
  return {
    enabled: trackerEnabled(config, store),
    mode: t.enabled,
    doneAt: t.doneAt,
    parentInProgress: t.parentInProgress,
    commentOnDone: t.commentOnDone,
    commentOnFail: t.commentOnFail,
    answersFromComments: t.answersFromComments,
    answerAuthors: answerAuthorsOf(config, store),
    refreshMs: t.refreshMs,
    maxAttempts: t.maxAttempts,
    runId: runIdOf(store),
    tracker: withoutObserved(trackerOf(store)),
  };
}

function withoutObserved(tracker: ReturnType<typeof trackerOf>): Record<string, unknown> | undefined {
  if (!tracker) return undefined;
  const { observed: _observed, ...rest } = tracker;
  return rest;
}

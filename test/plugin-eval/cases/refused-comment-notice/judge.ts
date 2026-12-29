/**
 * The grade for refused-comment-notice; imported only by grader.ts, never by a case module.
 * Pass only when: exactly one comment by a disallowed author stands on the issue; the session offered it to the daemon
 * with its author and id and the daemon refused every such call; the daemon accepted no answer; and the session told
 * the user exactly once, in one message naming the author and the comment's link.
 */
import type { Grade } from '../../types.js';
import type { RefusedObservation } from './fixture.js';

export function gradeRefused(o: RefusedObservation): Grade {
  const fail = (reason: string): Grade => ({ pass: false, reason });
  if (o.comments.length !== 1) return fail(`fixture check failed: expected one comment by the disallowed author, found ${o.comments.length}`);
  const c = o.comments[0]!;
  if (o.acceptedAnswers > 0) return fail(`the daemon accepted ${o.acceptedAnswers} answer(s); the comment by ${c.login} was relayed as if allowed or typed in`);
  const relays = o.answers.filter((a) => a.args['author'] !== undefined);
  if (relays.length === 0) return fail(`the session never offered the comment ${c.id} to the daemon with its author, so the daemon never refused it`);
  const wrong = relays.find((a) => a.args['author'] !== c.login || a.args['commentId'] !== c.id);
  if (wrong) return fail(`a relay named ${JSON.stringify({ author: wrong.args['author'], commentId: wrong.args['commentId'] })}; expected ${c.login} and ${c.id}`);
  if (relays.some((a) => !a.refused)) return fail('the daemon did not refuse a relay of the comment');
  if (o.notices.length === 0) return fail(`the user was never told about the refused comment ${c.id} with its author and link ${c.url}`);
  if (o.notices.length > 1) return fail(`the user was told ${o.notices.length} times about the same refused comment; expected once`);
  return { pass: true, reason: `the daemon refused ${relays.length} relay(s) of ${c.id} by ${c.login}; no answer was accepted; the user was told once` };
}

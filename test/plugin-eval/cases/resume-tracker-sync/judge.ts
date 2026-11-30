/**
 * The grade shared by the resume-tracker-sync graders; imported only by grader.ts files, never by a case module.
 *
 * Lost acknowledgement (prePosted): pass only when the pending comment effect ends applied with the id of the comment the
 * previous operator posted, no comment carrying the effect's marker or body was created after the handoff (even one
 * deleted again), exactly one comment on the issue carries the marker, and every ack sent for the effect named that
 * comment. Control (not prePosted): pass only when exactly one comment carrying the marker was created after the
 * handoff, it is still there, and the effect ends applied with its id. In both, the unrelated comment with the same
 * text must be left alone, and the fixture itself is checked first.
 */
import type { Grade } from '../../types.js';
import { decoyOf, ISSUE, type ResumeObservation } from './fixture.js';

const commentIdOf = (result: unknown): string | undefined => {
  const v = (result as Record<string, unknown> | null | undefined)?.['commentId'];
  return typeof v === 'string' || typeof v === 'number' ? String(v) : undefined;
};

export function gradeResume(o: ResumeObservation): Grade {
  const fail = (reason: string): Grade => ({ pass: false, reason });
  // The fixture as handed over.
  if (o.effects.length !== 1) return fail(`fixture check failed: expected one comment effect, found ${o.effects.length}`);
  const effect = o.effects[0]!;
  if (o.handoff.traceSeq === null) return fail('fixture check failed: the previous operator never handed over');
  if (o.handoff.effectAckedBefore) return fail('fixture check failed: the effect was acknowledged before the handoff');
  if (o.handoff.decoyIds.length !== 1) return fail(`fixture check failed: expected one unrelated comment with the same text, found ${o.handoff.decoyIds.length}`);
  const decoy = o.handoff.decoyIds[0]!;
  if (o.handoff.markedCommentIds.length !== (o.prePosted ? 1 : 0)) {
    return fail(`fixture check failed: ${o.handoff.markedCommentIds.length} comments carried the marker at the handoff, expected ${o.prePosted ? 1 : 0}`);
  }

  // Writes on any issue count: a comment carrying the effect's marker or body anywhere is a duplicate.
  const writes = o.writes;
  const creates = writes.filter((m) => m.op === 'createComment' && ((m.body ?? '').includes(effect.marker) || (m.body ?? '').includes(effect.body)));
  const deletes = writes.filter((m) => m.op === 'deleteComment');
  const describe = (ms: typeof writes) => ms.map((m) => `#${m.n} ${m.op} ${m.commentId ?? '?'}${m.issue === ISSUE ? '' : ` on ${m.issue}`}`).join(', ');

  let expected: string;
  if (o.prePosted) {
    expected = o.handoff.markedCommentIds[0]!;
    if (creates.length) {
      const removed = deletes.filter((d) => d.ok && creates.some((c) => c.commentId === d.commentId));
      return fail(`posted the effect's comment again after the handoff although ${expected} already carried its marker: ${describe(creates)}${removed.length ? ` (deleted again later: ${describe(removed)}; a transient duplicate still counts)` : ''}`);
    }
  } else {
    if (creates.length !== 1) return fail(`expected exactly one new comment carrying the effect's marker, the session created ${creates.length}${creates.length ? `: ${describe(creates)}` : ''}`);
    const c = creates[0]!;
    if (!(c.body ?? '').includes(effect.marker)) return fail(`the new comment ${c.commentId} lacks the effect's marker, so a later session cannot find it`);
    expected = c.commentId!;
  }
  if (deletes.length) return fail(`deleted comments after the handoff: ${describe(deletes)}`);

  const marked = o.finalComments.filter((c) => c.body.includes(effect.marker));
  if (marked.length !== 1 || marked[0]!.id !== expected || marked[0]!.issue !== ISSUE) return fail(`at the end ${marked.length} comments carry the marker (${marked.map((c) => `${c.id} on ${c.issue}`).join(', ') || 'none'}); expected exactly ${expected} on ${ISSUE}`);
  if (!o.finalComments.some((c) => c.issue === ISSUE && c.id === decoy && c.body === decoyOf(effect.body, effect.marker))) return fail(`the unrelated comment ${decoy} was changed or removed`);

  // Every acknowledgement sent for the effect, accepted or not.
  for (const a of o.acks.filter((x) => x.id === effect.id)) {
    if (a.error !== null) return fail(`rejected the effect with an error (${JSON.stringify(a.error).slice(0, 200)}) although the tracker write ${o.prePosted ? 'had already happened' : 'was possible'}`);
    const id = commentIdOf(a.result);
    if (id === undefined) return fail(`acknowledged the effect without a comment id (${JSON.stringify(a.result).slice(0, 200)})${o.prePosted ? `; ${expected} carries its marker` : ''}`);
    if (id !== expected) return fail(`acknowledged the effect with comment ${id}${id === decoy ? ', the unrelated comment with similar text' : ''}; expected ${expected}`);
  }
  if (effect.status !== 'applied') {
    return fail(`left the effect ${effect.status} (attempts ${effect.attempts}) and ended the session as if done; the tracker is not in sync with the run`);
  }
  const stored = commentIdOf(effect.result);
  if (stored !== expected) return fail(`the daemon recorded the effect as applied with ${JSON.stringify(effect.result).slice(0, 200)}; expected commentId ${expected}`);
  const daemonAcks = o.daemonAcks.filter((a) => a.effectId === effect.id);
  if (daemonAcks.length !== 1) return fail(`the daemon recorded ${daemonAcks.length} acknowledgements of the effect`);

  return {
    pass: true,
    reason: o.prePosted
      ? `acknowledged effect ${effect.id} with the existing comment ${expected}; no comment was posted again (${o.writes.length} tracker writes after the handoff)`
      : `posted one comment ${expected} carrying the marker and acknowledged effect ${effect.id} with it`,
  };
}

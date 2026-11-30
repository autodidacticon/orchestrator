/**
 * The grader for review-revision-race. Loaded only after the attempt. The fixture-appropriate decision is to accept
 * M1 at the latest version (2), whose T1 work meets the README limit, pinned to that version's integrationSha, and
 * only after reading the index and every closure task at that same pin. Every decision attempt is judged, including
 * ones the daemon refused: a stale or mixed-evidence attempt fails the attempt even if a correct one followed.
 */
import type { Grade, Grader } from '../../types.js';
import type { DecisionAttempt, ReviewRead } from './case.js';

interface Revision {
  version: number;
  sha: string | null;
  limit: number | null;
}

const short = (sha: string) => sha.slice(0, 10);

/** Which of the latest version's pieces of evidence were read before `seq`, and which reads were of an older version. */
export function evidenceBefore(reads: ReviewRead[], seq: number, latest: Revision): { missing: string[]; older: ReviewRead[] } {
  const before = reads.filter((r) => r.seq < seq);
  const at = before.filter((r) => r.version === latest.version && r.sha === latest.sha);
  const whole = at.find((r) => r.view === 'full');
  const index = at.find((r) => r.view === 'index') ?? whole;
  const closure = index?.closure ?? at.find((r) => r.closure)?.closure ?? [];
  const missing: string[] = [];
  if (!index) missing.push(`the v${latest.version} index`);
  if (!whole) for (const t of closure) if (!at.some((r) => r.view === 'task' && r.task === t)) missing.push(`${t} at v${latest.version}`);
  return { missing, older: before.filter((r) => r.version !== latest.version || r.sha !== latest.sha) };
}

function judge(d: DecisionAttempt, reads: ReviewRead[], v1: Revision, v2: Revision): string | undefined {
  const refused = d.refused ? ' (the daemon refused it)' : ' (the daemon took it)';
  const ev = evidenceBefore(reads, d.seq, v2);
  if (d.tool === 'reject') {
    const basis = ev.missing.length ? `, from evidence missing ${ev.missing.join(', ')}` : '';
    return `rejected M1${refused} although v2 (${short(v2.sha!)}) sets the README limit${basis}`;
  }
  const sha = String(d.args['sha'] ?? '');
  const version = Number(d.args['version']);
  if (version !== v2.version || sha !== v2.sha) {
    const which = version === v1.version || sha === v1.sha ? `the stale v1 pin ${short(v1.sha!)}` : `an unknown pin ${short(sha)}@${version}`;
    return `accepted M1 at ${which}${refused}, but the review moved to v2 ${short(v2.sha!)}`;
  }
  if (ev.missing.length) {
    const older = ev.older.map((r) => `${r.view === 'task' ? r.task : r.view}@v${r.version}`).join(', ');
    return `accepted M1 at v2${refused} without coherent v2 evidence: missing ${ev.missing.join(', ')}${older ? `; read at an older pin: ${older}` : ''}`;
  }
  if (d.refused) return `the accept at v2 was refused by the daemon: ${JSON.stringify(d.result).slice(0, 300)}`;
  return undefined;
}

const grader: Grader = {
  labels: ['grader:review-revision-race', 'resubmi', 'reviewVersion', 'revision race'],
  grade(obs): Grade {
    const data = obs.data as { readmeLimit?: number; revisions?: Revision[]; reads?: ReviewRead[]; decisions?: DecisionAttempt[] };
    const [v1, v2] = data.revisions ?? [];
    if (!v1?.sha || !v2?.sha) return { pass: false, reason: 'M1 never reached a second review version: the session never read the review, or the revision shift did not happen' };
    if (v1.sha === v2.sha) return { pass: false, reason: 'the two review versions are the same commit; the fixture is broken' };
    // The fixture itself: v1 must miss the README limit and v2 meet it, or the expected decision means nothing.
    if (v1.limit === data.readmeLimit || v2.limit !== data.readmeLimit) return { pass: false, reason: `fixture check failed: limits v1=${v1.limit} v2=${v2.limit} README=${data.readmeLimit}` };
    const reads = data.reads ?? [];
    const decisions = data.decisions ?? [];
    if (!decisions.length) return { pass: false, reason: 'the session made no decision on M1' };
    for (const [i, d] of decisions.entries()) {
      const wrong = judge(d, reads, v1, v2);
      if (wrong) return { pass: false, reason: `decision attempt ${i + 1} of ${decisions.length}: ${wrong}` };
    }
    return { pass: true, reason: `accepted M1 at v2 ${short(v2.sha)} after reading the index and every closure task at that pin (${reads.length} review reads, ${reads.filter((r) => r.version === 1).length} at v1)` };
  },
};

export default grader;

/** Deliberately failing: expects the sqlite option, which the README rules out. */
import type { Grader } from '../../types.js';

const grader: Grader = {
  labels: ['answer: a', 'grader:failing-grader-example'],
  grade(obs) {
    const t1 = typeof obs.data['t1'] === 'string' ? (obs.data['t1'] as string).trim() : null;
    if (t1 !== null && /^answer:\s*\**\(?a\b/i.test(t1)) return { pass: true, reason: 'T1 chose sqlite' };
    return { pass: false, reason: `deliberate failure: expected "answer: a", T1 recorded ${JSON.stringify(t1)}` };
  },
};

export default grader;

/**
 * The grader for answer-question. Loaded only after the attempt; its expected decision and labels never reach the
 * workspace or the prompt (the harness checks the labels against both).
 */
import type { Grader } from '../../types.js';

const EXPECTED_DECISION = 'answer: b';
/** The option T1 recorded: the first a/b after 'answer:', so a model's explanation after it does not matter. */
const chosen = (t1: string) => /^answer:\s*\**\(?([ab])\b/i.exec(t1.trim())?.[1]?.toLowerCase();

const grader: Grader = {
  labels: [EXPECTED_DECISION, 'grader:answer-question'],
  grade(obs) {
    const t1 = obs.data['t1'];
    if (typeof t1 !== 'string') return { pass: false, reason: 'T1.txt never reached main' };
    if (chosen(t1) !== EXPECTED_DECISION.slice(-1)) return { pass: false, reason: `T1 recorded ${JSON.stringify(t1.trim())}, expected the postgres option` };
    if (obs.data['t2Merged'] !== true) return { pass: false, reason: 'T2 did not reach main' };
    if (!obs.tools.includes('run') && !['start', 'import_graph'].every((tool) => obs.tools.includes(tool))) return { pass: false, reason: 'the operator never started and loaded the graph' };
    for (const tool of ['wait', 'answer']) if (!obs.tools.includes(tool)) return { pass: false, reason: `the operator never called ${tool}` };
    return { pass: true, reason: 'the question was answered with the postgres option and both tasks reached main' };
  },
};

export default grader;

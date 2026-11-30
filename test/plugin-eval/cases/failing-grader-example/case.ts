/**
 * failing-grader-example: the answer-question fixture and operator unchanged, with a grader that deliberately expects
 * the other option. It shows what a rejected attempt looks like in the record (outcome "failed", the grader's reason,
 * the full trace) and that the harness keeps it.
 */
import base from '../answer-question/case.js';
import type { EvalCase } from '../../types.js';

const def: EvalCase = { ...base, id: 'failing-grader-example', description: 'Deliberately failing grader over the answer-question fixture.' };

export default def;

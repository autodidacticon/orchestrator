import type { Grader } from '../../types.js';

/** Never reached: the attempt times out before grading. */
const grader: Grader = { grade: () => ({ pass: false, reason: 'hung-operator should have timed out' }) };

export default grader;

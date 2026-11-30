import type { Grader } from '../../types.js';

/** Never reached: the attempt ends as an error before grading. */
const grader: Grader = { grade: () => ({ pass: false, reason: 'operator-error should have ended as an error' }) };

export default grader;

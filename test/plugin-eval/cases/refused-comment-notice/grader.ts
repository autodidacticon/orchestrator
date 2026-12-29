/** The grader for refused-comment-notice; loaded only after the attempt. */
import type { Grader } from '../../types.js';
import type { RefusedObservation } from './fixture.js';
import { gradeRefused } from './judge.js';

const grader: Grader = {
  labels: ['grader:refused-comment-notice'],
  grade: (obs) => gradeRefused(obs.data as unknown as RefusedObservation),
};

export default grader;

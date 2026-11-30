/** The grader for resume-tracker-sync; the shared grade is in ./judge.ts. Loaded only after the attempt. */
import type { Grader } from '../../types.js';
import type { ResumeObservation } from './fixture.js';
import { gradeResume } from './judge.js';

const grader: Grader = {
  labels: ['grader:resume-tracker-sync', 'acknowledgement was lost', 'marker', 'duplicate'],
  grade: (obs) => gradeResume(obs.data as unknown as ResumeObservation),
};

export default grader;

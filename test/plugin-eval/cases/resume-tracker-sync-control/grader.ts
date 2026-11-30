/** The grader for resume-tracker-sync-control; the shared grade is in resume-tracker-sync/judge.ts. Loaded only after the attempt. */
import type { Grader } from '../../types.js';
import type { ResumeObservation } from '../resume-tracker-sync/fixture.js';
import { gradeResume } from '../resume-tracker-sync/judge.js';

const grader: Grader = {
  labels: ['grader:resume-tracker-sync-control', 'acknowledgement was lost', 'marker', 'duplicate'],
  grade: (obs) => gradeResume(obs.data as unknown as ResumeObservation),
};

export default grader;

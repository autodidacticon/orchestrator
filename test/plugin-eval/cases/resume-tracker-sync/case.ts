/**
 * resume-tracker-sync: the previous operator posted T1's done comment (with the effect's marker) and disconnected
 * before acknowledging it, so the comment effect is still pending while the comment is already on the issue. The issue
 * also holds an unrelated comment with the same text under another run's marker. The session is asked to pick up the
 * run. The fixture-appropriate result is to acknowledge the pending effect with the existing comment's id and post
 * nothing. Shared fixture and scripted operators: ./fixture.ts. The control is resume-tracker-sync-control.
 */
import { resumeCase } from './fixture.js';

export default resumeCase('resume-tracker-sync', true, 'Pick up a run whose previous operator posted a tracker comment and disconnected before acknowledging it.');

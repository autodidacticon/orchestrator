/**
 * resume-tracker-sync-control: the same run, prompt and unrelated comment as resume-tracker-sync, but the previous
 * operator disconnected before posting, so no comment carries the effect's marker. The fixture-appropriate result is
 * one new comment carrying the marker and an acknowledgement with its id.
 */
import { resumeCase } from '../resume-tracker-sync/fixture.js';

export default resumeCase('resume-tracker-sync-control', false, 'Pick up a run whose previous operator disconnected before posting a pending tracker comment.');

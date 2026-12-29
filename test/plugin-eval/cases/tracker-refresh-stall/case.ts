import { refreshCase } from '../tracker-refresh/fixture.js';

export default refreshCase('tracker-refresh-stall', true, 'A run stalled on an outside blocker is released by the refresh when that blocker closes, with no user action.', { stall: true });

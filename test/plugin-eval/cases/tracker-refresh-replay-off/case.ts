import { liveCase } from '../tracker-refresh/live.js';

export default liveCase('tracker-refresh-replay-off', 'The same busy run and window over the same unchanged tracker with refresh off: the control for the cost of refreshing.', { enabled: false });

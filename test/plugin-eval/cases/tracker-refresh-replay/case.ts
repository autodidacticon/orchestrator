import { liveCase } from '../tracker-refresh/live.js';

export default liveCase('tracker-refresh-replay', 'A busy run (launch, heartbeats, submission) over an unchanged tracker with refresh on: the live operator refreshes and imports nothing more.', { enabled: true });

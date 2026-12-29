import { REFUSAL_WORKER_MS, liveCase } from '../tracker-refresh/live.js';

export default liveCase('tracker-refresh-refusal', 'A blocker is added in the tracker to an issue whose task is running: the installed monitor reports the refused reload once across two refreshes and the graph is unchanged.', { enabled: true, refusal: true, workerMs: REFUSAL_WORKER_MS });

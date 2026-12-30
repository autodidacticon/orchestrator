import { refreshCase } from '../tracker-refresh/fixture.js';

export default refreshCase('tracker-refresh-idle', true, 'With refresh on and a tracker that never changes, the run imports once and every later refresh is one list and one confirmation.', { idle: true });

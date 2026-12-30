import { refreshCase } from '../tracker-refresh/fixture.js';

export default refreshCase('tracker-refresh-idle-off', false, 'The matched arm of tracker-refresh-idle: the same waits and an unchanged tracker with tracker.refreshMs unset.', { idle: true });

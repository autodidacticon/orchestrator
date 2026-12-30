import { refreshCase } from '../tracker-refresh/fixture.js';

export default refreshCase('tracker-refresh-off', false, 'With tracker.refreshMs unset the run reads the tracker once and never again.');

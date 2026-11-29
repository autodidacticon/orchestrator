/**
 * PPE repair 7.4 fixture for runner.test.ts: green in the ordinary suite. Under ORCH_PPE_74_FIXTURE=fail-test one
 * unreferenced test fails; under ORCH_PPE_74_FIXTURE=fail-suite the file fails to load, so none of its tests run.
 */
import { describe, expect, it } from 'vitest';

const mode = process.env['ORCH_PPE_74_FIXTURE'];
if (mode === 'fail-suite') throw new Error('ppe-7.4 fixture: suite setup failed on purpose');

describe('ppe 7.4 runner fixture', () => {
  it('the referenced fixture test passes', () => {
    expect(1 + 1).toBe(2);
  });

  it('an unreferenced fixture test', () => {
    expect(mode === 'fail-test' ? 'failed on purpose' : 'ok').toBe('ok');
  });
});

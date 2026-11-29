/** PPE repair 7.4 fixture for runner.test.ts: a second file, always green; it holds the referenced test in the suite-failure case. */
import { expect, it } from 'vitest';

it('the other referenced fixture test passes', () => {
  expect('x').toBe('x');
});

// Public checks for Task B (src/import.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importLedger } from '../src/import.mjs';

test('the header alone is an empty ledger', () => {
  assert.deepEqual(importLedger('LEDGER 1\n'), []);
});

test('reads entries in order', () => {
  const entries = importLedger('LEDGER 1\n2026-01-02\t12.34\tcoffee\n2026-01-03\t2.50\tbus ticket\n');
  assert.deepEqual(entries, [
    { date: '2026-01-02', amountCents: 1234, note: 'coffee' },
    { date: '2026-01-03', amountCents: 250, note: 'bus ticket' },
  ]);
});

test('reads signed amounts to integer cents', () => {
  const entries = importLedger('LEDGER 1\n2026-02-01\t-0.05\ta\n2026-02-01\t0.00\tb\n2026-02-01\t1000.00\tc\n');
  assert.deepEqual(entries.map((entry) => entry.amountCents), [-5, 0, 100000]);
});

test('malformed files are refused', () => {
  assert.throws(() => importLedger('LEDGER 2\n'), Error);
  assert.throws(() => importLedger('LEDGER 1\n2026-01-02\t12.34\n'), Error);
  assert.throws(() => importLedger('LEDGER 1\n2026-01-02\tabc\tx\n'), Error);
});

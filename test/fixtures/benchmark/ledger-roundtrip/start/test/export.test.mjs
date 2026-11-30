// Public checks for Task A (src/export.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportLedger } from '../src/export.mjs';

test('an empty ledger is the header line', () => {
  assert.equal(exportLedger([]), 'LEDGER 1\n');
});

test('one line per entry with tab-separated fields', () => {
  const text = exportLedger([
    { date: '2026-01-02', amountCents: 1234, note: 'coffee' },
    { date: '2026-01-03', amountCents: 250, note: 'bus ticket' },
  ]);
  assert.equal(text, 'LEDGER 1\n2026-01-02\t12.34\tcoffee\n2026-01-03\t2.50\tbus ticket\n');
});

test('amounts have two decimal places and a sign when negative', () => {
  const amounts = [0, 5, -5, -1234, 100000].map(
    (amountCents) => exportLedger([{ date: '2026-02-01', amountCents, note: 'x' }]).split('\n')[1].split('\t')[1],
  );
  assert.deepEqual(amounts, ['0.00', '0.05', '-0.05', '-12.34', '1000.00']);
});

test('invalid entries are refused', () => {
  assert.throws(() => exportLedger([{ date: '2026-1-2', amountCents: 1, note: '' }]), Error);
  assert.throws(() => exportLedger([{ date: '2026-01-02', amountCents: 1.5, note: '' }]), Error);
  assert.throws(() => exportLedger([{ date: '2026-01-02', amountCents: 1, note: 7 }]), Error);
});

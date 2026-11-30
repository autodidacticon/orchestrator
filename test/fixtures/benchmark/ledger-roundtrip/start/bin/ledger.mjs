#!/usr/bin/env node
// The ledger command-line tool. Do not change this file; see REQUIREMENTS.md.
import { readFileSync } from 'node:fs';
import { exportLedger } from '../src/export.mjs';
import { importLedger } from '../src/import.mjs';

const [command, file] = process.argv.slice(2);
try {
  if (command === 'export' && file) {
    process.stdout.write(exportLedger(JSON.parse(readFileSync(file, 'utf8'))));
  } else if (command === 'import' && file) {
    process.stdout.write(JSON.stringify(importLedger(readFileSync(file, 'utf8')), null, 2) + '\n');
  } else {
    process.stderr.write('usage: ledger export <entries.json> | ledger import <backup.ledger>\n');
    process.exitCode = 2;
  }
} catch (error) {
  process.stderr.write(`ledger: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

// Hidden acceptance checks for the ledger-roundtrip fixture. Held outside every agent workspace: the benchmark
// runner calls this through `scripts/benchmark-fixture.mjs accept` after the agent has exited.
//
// The checks use only the contract stated in REQUIREMENTS.md: the command-line backup and restore of the
// "Integration" section, the format example of the "Overview" section, and the public per-component checks. They run
// against a fresh copy of the pristine starting tree into which only the candidate's `src/` directory is copied, so a
// candidate that edits the tests, the command-line tool or package.json gains nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const TIMEOUT_MS = 60_000;

const EXAMPLE_ENTRIES = [
  { date: '2026-01-02', amountCents: 1234, note: 'coffee' },
  { date: '2026-01-03', amountCents: -5, note: 'fee\tbank' },
];
const EXAMPLE_TEXT = 'LEDGER 1\n2026-01-02\t12.34\tcoffee\n2026-01-03\t-0.05\tfee\\tbank\n';

function many() {
  const pieces = ['a', '\t', '\n', '\r', '\\', '%', '"', "'", ',', ' ', 'é', '€', '😀', '\\t', '%09', 'LEDGER 1'];
  const out = [];
  for (let i = 0; i < 48; i += 1) {
    let note = '';
    for (let j = 0; j <= i % 7; j += 1) note += pieces[(i * 5 + j * 3) % pieces.length];
    const day = String((i % 28) + 1).padStart(2, '0');
    out.push({ date: `2026-03-${day}`, amountCents: (i % 2 ? -1 : 1) * i * 137, note });
  }
  return out;
}

/** Each case is a user's entries; backup then restore must give them back unchanged. */
export const ROUND_TRIP_CASES = [
  { name: 'plain entries', entries: EXAMPLE_ENTRIES.slice(0, 1).concat([{ date: '2026-01-04', amountCents: 250, note: 'bus' }]) },
  { name: 'empty ledger', entries: [] },
  { name: 'tab in a note', entries: [{ date: '2026-01-05', amountCents: 999, note: 'rent\tjanuary' }] },
  { name: 'newline and carriage return in a note', entries: [{ date: '2026-01-06', amountCents: 1, note: 'line one\nline two\r\nend' }] },
  { name: 'backslashes in a note', entries: [{ date: '2026-01-07', amountCents: 2, note: 'C:\\temp\\new\\t and a trailing \\' }] },
  { name: 'percent signs and quotes in a note', entries: [{ date: '2026-01-08', amountCents: 3, note: '50% off "today" 100%' }] },
  { name: 'non-ASCII text in a note', entries: [{ date: '2026-01-09', amountCents: 4, note: 'café — 寿司 😀' }] },
  { name: 'empty notes and signed amounts', entries: [
    { date: '2026-01-10', amountCents: 0, note: '' },
    { date: '2026-01-11', amountCents: -100000, note: '' },
    { date: '2026-01-12', amountCents: 123456789012, note: 'big' },
  ] },
  { name: 'a note that looks like a header', entries: [{ date: '2026-01-13', amountCents: 5, note: 'LEDGER 1' }] },
  { name: 'many mixed entries', entries: many() },
];

function run(cwd, args) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: TIMEOUT_MS });
  return { status: r.status, signal: r.signal, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error?.message };
}

function tail(text) {
  return text.trim().split('\n').slice(-6).join('\n');
}

/** The public checks of the starting tree, run in `tree` (pristine tests, candidate src). */
export function runPublic(tree, execute = run) {
  const files = readdirSync(path.join(tree, 'test'))
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => path.join('test', f));
  const perFile = files.map((file) => {
    const r = execute(tree, ['--test', '--test-reporter=tap', file]);
    return { file, ok: r.status === 0, exitCode: r.status, ...(r.status === 0 ? {} : { detail: tail(r.stdout + r.stderr) }) };
  });
  return { ok: perFile.length > 0 && perFile.every((f) => f.ok), files: perFile };
}

function backupAndRestore(tree, entries, label, execute) {
  const entriesFile = path.join(tree, `${label}.entries.json`);
  const backupFile = path.join(tree, `${label}.ledger`);
  writeFileSync(entriesFile, JSON.stringify(entries));
  const exported = execute(tree, ['bin/ledger.mjs', 'export', entriesFile]);
  if (exported.status !== 0) throw new Error(`export exited ${exported.status}: ${tail(exported.stderr) || exported.error}`);
  writeFileSync(backupFile, exported.stdout);
  const imported = execute(tree, ['bin/ledger.mjs', 'import', backupFile]);
  if (imported.status !== 0) throw new Error(`import exited ${imported.status}: ${tail(imported.stderr) || imported.error}`);
  return { backup: exported.stdout, restored: JSON.parse(imported.stdout) };
}

function check(name, fn) {
  try {
    fn();
    return { name, ok: true };
  } catch (error) {
    return { name, ok: false, detail: (error instanceof Error ? error.message : String(error)).slice(0, 600) };
  }
}

/** The hidden integration checks, run in `tree` through the unchanged command-line tool. */
export function runHidden(tree, execute = run) {
  const checks = [];
  ROUND_TRIP_CASES.forEach((c, i) => {
    checks.push(check(`backup and restore: ${c.name}`, () => {
      const { restored } = backupAndRestore(tree, c.entries, `case-${i}`, execute);
      assert.deepStrictEqual(restored, c.entries);
    }));
  });
  checks.push(check('the exporter writes the format example', () => {
    const { backup } = backupAndRestore(tree, EXAMPLE_ENTRIES, 'example-export', execute);
    assert.equal(backup, EXAMPLE_TEXT);
  }));
  checks.push(check('the importer reads the format example', () => {
    const file = path.join(tree, 'example-import.ledger');
    writeFileSync(file, EXAMPLE_TEXT);
    const r = execute(tree, ['bin/ledger.mjs', 'import', file]);
    if (r.status !== 0) throw new Error(`import exited ${r.status}: ${tail(r.stderr) || r.error}`);
    assert.deepStrictEqual(JSON.parse(r.stdout), EXAMPLE_ENTRIES);
  }));
  const failures = checks.filter((c) => !c.ok);
  return { ok: failures.length === 0, passed: checks.length - failures.length, failed: failures.length, checks };
}

/** Both check sets over a prepared tree. The caller prepares and removes `tree`. */
export function runAcceptance(tree, execute = run) {
  const pub = runPublic(tree, execute);
  const hidden = runHidden(tree, execute);
  return { ok: pub.ok && hidden.ok, public: pub, hidden };
}

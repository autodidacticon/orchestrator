# Ledger backup and restore

## Overview

This repository is a tiny command-line ledger. An entry is a JSON object with exactly three fields:

- `date`: a string `YYYY-MM-DD`.
- `amountCents`: an integer number of cents, which may be negative or zero.
- `note`: a string, possibly empty, that may contain any characters, including tabs, newlines, carriage returns, backslashes, percent signs, quotes and non-ASCII text.

A ledger file is UTF-8 text in the format `LEDGER 1`:

1. The first line is exactly `LEDGER 1`.
2. Each entry follows on its own line, in order: `date`, a tab, the amount, a tab, the escaped note.
3. The amount is written in units with exactly two decimal places and a leading `-` when negative: `1234` is `12.34`, `-5` is `-0.05`, `0` is `0.00`, `100000` is `1000.00`.
4. The note is escaped so that it holds no raw tab, newline or carriage return: a backslash becomes `\\`, a tab becomes `\t`, a newline becomes `\n`, and a carriage return becomes `\r`. Every other character is written as is.
5. Every line, the header included, ends with a single `\n`. An empty ledger is the single line `LEDGER 1` followed by `\n`.

Example. The entries

```json
[
  { "date": "2026-01-02", "amountCents": 1234, "note": "coffee" },
  { "date": "2026-01-03", "amountCents": -5, "note": "fee\tbank" }
]
```

are the file (`→` marks a tab):

```
LEDGER 1
2026-01-02→12.34→coffee
2026-01-03→-0.05→fee\tbank
```

The command-line tool `bin/ledger.mjs` is already written and must not change. It wires the two modules below together. Put all of your code under `src/` (helper modules there are fine): the result is judged with the files of `src/` and the original versions of every other file. Run the public checks with `npm test`; they need no network access and no dependencies.

## Task A: Exporter

Implement `exportLedger(entries)` in `src/export.mjs`. It takes an array of entries and returns the ledger file text as a string, in the format above. It throws an `Error` when an entry is not valid: a `date` that is not `YYYY-MM-DD`, an `amountCents` that is not a safe integer, or a `note` that is not a string. `test/export.test.mjs` holds its public checks.

## Task B: Importer

Implement `importLedger(text)` in `src/import.mjs`. It takes the ledger file text and returns the array of entries it holds, in order, each with exactly the fields `date`, `amountCents` and `note`. It throws an `Error` when the first line is not `LEDGER 1`, when a line does not have three tab-separated fields, or when a date or amount is malformed. `test/import.test.mjs` holds its public checks.

## Integration: backup and restore

A user backs up their entries and restores them from the backup:

```
node bin/ledger.mjs export entries.json > backup.ledger
node bin/ledger.mjs import backup.ledger > restored.json
```

For every array of valid entries, `restored.json` holds the same entries as `entries.json`, in the same order, whatever characters the notes contain. Equivalently, `importLedger(exportLedger(entries))` deeply equals `entries`.

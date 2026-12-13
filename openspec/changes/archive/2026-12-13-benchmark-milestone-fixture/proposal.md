## Why

GH-246: to compare orchestrated delivery with one coding agent, both arms need the same fixed input and a judge neither arm can see. The fixed input is a starting repository and its requirements. The milestone must split into two independent tasks whose combined behaviour is a directly testable user outcome. The judge must catch both an unfinished milestone and components that each pass their own tests but disagree on the interface between them.

## What Changes

- New fixture `test/fixtures/benchmark/ledger-roundtrip`:
  - `start/` is the starting tree: a tiny offline command-line ledger with `REQUIREMENTS.md`, `bin/ledger.mjs`, stub `src/export.mjs` and `src/import.mjs`, and public `node --test` checks for each component;
  - `held/` holds the reference solution, the interface-mismatch importer and the hidden acceptance checks;
  - `fixture.json` holds the manifest: tasks A (exporter) and B (importer), the integration requirement (backup and restore round trip), the variants, the git identity and date, and the pinned tree and commit.
- New runner interface `scripts/benchmark-fixture.mjs`:
  - `describe` prints the manifest;
  - `materialize --dest <dir> --arm single|orchestrated` builds a fresh one-commit repository, reproducible and checked against the pin, outside this checkout, and returns the requirements and, for the orchestrated arm, a task graph made of verbatim sections of those requirements, with an ungated milestone. No CLI command writes held files into a workspace;
  - `accept <workspace> [--rev <ref>]` copies only the candidate's `src/`, from the working tree or from commit `<ref>`, into a pristine copy of the starting tree outside the workspace and runs the public and hidden checks. It exits 0 on pass, 1 on fail and 2 on a usage error.
- New test `test/evaluation/benchmark-fixture.test.ts`, which proves:
  - the tree is reproducible and the public checks run offline;
  - acceptance passes the reference and fails the partial, mismatch and starting trees;
  - both arms get identical trees, objects and requirements, and no held file or extra object is in either workspace.
- New doc `docs/benchmark-fixture.md`: how a benchmark runner invokes the fixture.
- No daemon, CLI, package or published-file change.

## Capabilities

### New Capabilities

- `benchmark-fixture`: the fixed two-arm benchmark milestone and its held acceptance command.

## Impact

- Files: `scripts/benchmark-fixture.mjs`, `test/fixtures/benchmark/**`, `test/evaluation/benchmark-fixture.test.ts`, `docs/benchmark-fixture.md`.
- `npm test` gains one test file of about 8 seconds, which spawns `node` and `git` and makes no network calls.

## Why

The benchmark fixture (`benchmark-fixture`) gives an orchestrated arm and a single-agent arm the same milestone and a held acceptance command, but nothing yet runs the two arms against each other. Without a matched comparison under one aggregate budget, any claim that orchestration delivers more (or less) per token is unsupported. GH-252 asks for that comparison.

## What Changes

- A matched-pair comparison under `test/benchmark/`:
  - a pure core: usage aggregation, budget status, pair matching and the summary;
  - a runner that materializes one clean repository per arm, enforces the deadline and the budget, and grades with the held check after execution;
  - live Codex drivers for both arms;
  - an opt-in command, `npm run bench:compare -- run --live ...`.
- The caller sets model, effort, aggregate token budget (and optionally a cost budget), deadline and repeats.
- The orchestrated arm is charged for the coordinator and every worker launch. Unknown usage and budget overshoot are marked, and such pairs are excluded from advantage claims.
- Offline tests cover full success, component-only success, exhaustion, missing accounting, timeouts and errors.
- `docs/benchmark-compare.md` documents it.

## Capabilities

### New Capabilities

- `benchmark-comparison`: matched-pair comparison of orchestrated delivery with a single agent under a shared budget.

### Modified Capabilities

None.

## Impact

- New files under `test/benchmark/`, and `docs/benchmark-compare.md`.
- A new `bench:compare` script in `package.json`.
- No change to `src/` or to the shipped package.

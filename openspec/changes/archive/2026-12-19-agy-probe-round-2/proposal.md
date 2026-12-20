## Why

The archived `2026-11-20-harness-integration-shape` decision record graded headless Antigravity (`agy` 1.5.13) `partly` on C1, C3, C7, C9, C10, C11, and C12 and `fail` on C2, recommending no-go until `--add-dir` placement, shim startup detection, denial handling, effort selection, SIGTERM process-group cleanup, worker isolation, and host plugin mechanics were probed. Round 2 runs those empirical probes within a bounded 12-run budget and records the versioned C1-C12 re-grade before any `src/` or `hosts/` code is written.

## What Changes

- Add `test/fixtures/agy/announcing-shim.mjs`, a Round-2 stdio MCP shim stand-in supporting `--orch-env-file` and non-blocking post-initialize `POST /v1/launches/:id/ready` readiness announcements.
- Add `test/fixtures/agy/probe-round2.mjs` and its redacted Round-2 evidence under `test/fixtures/agy/round2/` (`records/`, `headless/`, `shim/`, `host/`, `probe-model.json`, `summary.json`), keeping all Round-1 fixtures untouched and `node test/fixtures/agy/probe.mjs --check` green.
- Append the versioned Round-2 C1-C12 re-grade and host surface verification (`agy` 1.5.13 CLI and Antigravity 2.0; Antigravity IDE marked `unverified`) to `test/fixtures/agy/README.md`, leaving the archived `2026-11-20-harness-integration-shape/design.md` untouched.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. Change 0 records empirical probe fixtures and the re-graded criteria table only (`skip_specs: true`).

## Impact

- `test/fixtures/agy/` only; no file under `src/`, `hosts/`, `deploy/`, or `openspec/specs/` changes in this unit.
- Clears Change 1 (shim readiness announcement), Change 2 (runner descriptor registry and file splits), Change 3 (Track 2 `agy` worker runner under Shape A), and Change 4 (Track 1a `hosts/agy/` operator host), while pruning Track 1b (`this-session` workers).

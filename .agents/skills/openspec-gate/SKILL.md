---
name: openspec-gate
description: "Mechanical OpenSpec 2.x specification & delta-archive gate: enforces openspec/config.yaml (rejecting OpenSpec 1.x), pre-archive MODIFIED <= 500-char & SHALL/MUST scenario checks, scratch-copy openspec 2.x CLI strict archive validation, pending-change debt caps, and executable test/FEATURE_MAP backlinks."
---

# OpenSpec 2.x Specification Gate (`/openspec-gate`)

Govern durable capability specifications under `openspec/` without vendoring 16 overlapping prompt skills or permitting unverified prose drift. Supports **OpenSpec 2.x only** (`openspec/config.yaml` with `schema: spec-driven`).

## Artifacts Owned by This Skill

- [`openspec_runner.py`](openspec_runner.py) — Zero-dependency OpenSpec 2.x structural + post-merge delta simulator, `openspec` `2.x` CLI scratch-archive strict runner, pending-change debt tracker, and executable backlink scanner.
- `.artifacts/openspec/OPENSPEC_REPORT.md` — Generated capability, pending-delta, and traceability audit report.

## Activation & Hybrid Enforcement Policy

1. **Opt-In Activation & Strict OpenSpec 2.x Floor:**
   - Repositories **without** an `openspec/` directory return `{"ok": true, "active": false}` (`exit 0`). Run `--init` to bootstrap OpenSpec 2.x (`openspec/config.yaml`, `openspec/specs/`, `openspec/changes/archive/`).
   - Repositories with `openspec/` **missing** `openspec/config.yaml`, containing legacy OpenSpec 1.x `openspec/project.md`, omitting `schema:` in `openspec/config.yaml`, or running a non-`2.x` `openspec` CLI fail hard (`exit 1`).
2. **Hard PR / CI Failures (`exit 1` in `--audit`):**
   - **Canonical & Post-Merge Delta Invariants:** Simulates merging every pending `openspec/changes/<id>/specs/<cap>/spec.md` (`ADDED`, `MODIFIED`, `REMOVED`, `RENAMED`) into `openspec/specs/<cap>/spec.md` and rejects missing targets, duplicate requirement headings, missing `SHALL`/`MUST`, statements `> 500` characters (catching `MODIFIED` overflows before `openspec archive`), or scenarios missing `WHEN`/`THEN`.
   - **Scratch-Copy CLI Archive Validation:** When `openspec` (`2.x`) is on `PATH`, copies `openspec/` into a temporary directory, runs `openspec archive <change> --yes` across all pending changes, and runs `openspec validate --specs --strict --json`.
3. **Advisory Triage & Opt-In Hard Flags:**
   - **Pending-Change Backlog (`--max-pending 5`, `--fail-on-stale`):** Flags unarchived change accumulation in `openspec/changes/` before batch-merge debt builds up.
   - **Executable Traceability (`--require-backlinks`):** Verifies each capability spec is referenced (`specs/<capability>`) by executable tests or `.agents/skills/verify-app/` recipes rather than prose-only READMEs.

## Compact OpenSpec 2.x Workflow (Replaces 16 Prompt Skills)

1. **Propose (`openspec/changes/<slug>/`):** Create `proposal.md`, `design.md`, `tasks.md`, and `specs/<capability>/spec.md`. Prefer `## ADDED Requirements` over growing `## MODIFIED Requirements` past 500 characters; never hand-edit `openspec/specs/` while a change is in flight.
2. **Verify:** Run `python3 .agents/skills/openspec-gate/openspec_runner.py --audit` before committing. Cite `See specs/<capability> "<Requirement>"` in tests and docstrings.
3. **Archive:** Run `openspec archive <slug> --yes` once all tasks and Phase 3 gates pass, then re-run `--audit`.

## Commands

```bash
python3 .agents/skills/openspec-gate/openspec_runner.py --check-harness
python3 .agents/skills/openspec-gate/openspec_runner.py --init
python3 .agents/skills/openspec-gate/openspec_runner.py --audit
python3 .agents/skills/openspec-gate/openspec_runner.py --audit --fail-on-stale --require-backlinks
```

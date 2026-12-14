# Task 6.3 evidence: strict change validation and temporary merged-spec validation

Branch `task/GH-238/l1`, base `c7989bb` (task 6.2 integrated). OpenSpec CLI 2.1.0. No command was retried unchanged.

Some commands did run more than once. The first run of the new test had 3 failures out of 10, all caused by wrong assumptions in the test itself:

- It counted overlaps between other changes as this change's overlaps.
- It counted the 11 P1 manifest rows as scenarios.
- It expected 26 tasks; there are 27.

The first typecheck failed on index typing in the new test. After an independent review, the test was hardened further: it now compares whole blocks, finds the sharing changes itself rather than naming them, and skips once the change is archived. Each rerun followed a commit that changed the test.

## Scope of the change

- `openspec/changes/provider-profile-equivalence/tasks.md`: checklist reconciled (6.1, 6.2 and 6.3 checked). `execution-issues.md` does not track per-task status, so it needed no change.
- `test/provider-profile-equivalence/task-6.3/merged-specs.test.ts`: new; 10 deterministic tests.
- This evidence file.

No production file, delta spec, proposal, design or adversarial review changed: validation found nothing to repair. The real change was not archived, `openspec/specs/` was not touched, and no milestone was accepted. Provider equivalence stays off by default; the run's runner and policy were not changed. No live or paid model call was made.

## Checklist reconciliation

Before this task, 24 of the 27 tasks were checked; 6.1, 6.2 and 6.3 were not. The checks were reconciled from the evidence that was already integrated:

| Task | Evidence | Integrated commit on main |
|------|----------|---------------------------|
| 6.1 | `evidence/task-6.1.md` | `43a05b8` |
| 6.2 | `evidence/task-6.2.md` | `c7989bb` |
| 6.3 | this file | this branch |

Every task from 1.1 to 6.5 has an `evidence/task-N.md` file. Every evidence file belongs to a checklist entry. The new test asserts both, and that no task is left unchecked.

## Commands and results

1. `openspec validate provider-profile-equivalence --strict` printed `Change 'provider-profile-equivalence' is valid`. It ran before and after the checklist edit.
2. `openspec validate --changes --strict`: 10 passed, 0 failed. These are all pending changes: add-issue-ownership, codex-native-pull-workers, fetch-refusal-texts, m6-authentication, m6-environment-hygiene, m6-github-origin, m6-helm-packaging, m6-kubernetes-operations, m7-cloud-chart and provider-profile-equivalence.
3. `npx vitest run test/host/openspec-strict.test.ts` passed (1 test). This is the existing check: it archives every pending change in a temporary copy of `openspec/` and runs `openspec validate --specs --strict --json` with zero issues.
4. `npx vitest run test/provider-profile-equivalence/task-6.3 test/host/openspec-strict.test.ts`: 2 files and 11 tests passed.
5. `node scripts/verify-profile-equivalence.mjs` printed `ok: true` with 120 scenarios, 11 P1 rows, 194 tests in 45 files and no structural problems. The acceptance manifest of task 6.1 is not stale.
6. The check command was run as separate steps: `npm ci --ignore-scripts`, `npm run build`, `npm run typecheck`, then `npm test`. Results are below.

## What the new test checks

These checks parse files only and need no CLI:

- **Missing scenarios.** All 48 requirements in the three deltas have a body containing SHALL and at least one scenario: 2 in graph-import, 30 in model-selection and 16 in pull-runner (33 ADDED and 15 MODIFIED).
- **Dropped scenarios.** No ADDED requirement already exists in `openspec/specs`. Each of the 15 MODIFIED requirements exists in its current spec and keeps every scenario that the current spec has. A MODIFIED block replaces the whole requirement on archive, and strict validation does not detect a dropped scenario, so this check is the one that would. Scenario counts, current spec against delta:
  - model-selection, Model shape per kind: 1 → 4
  - model-selection, Task selectors: 7 → 7
  - model-selection, Resolution fixed at preparation: 9 → 9
  - model-selection, Runners and workers receive the values: 4 → 4
  - model-selection, Profile hold at admission: 8 → 8
  - model-selection, Profile sources of a task: 3 → 3
  - model-selection: Task model selector shape, Effort checked against the chosen kind, Launch selection fixed after preparation and Profile sources for every runner kind: 1 → 1 each
  - pull-runner, Claim: 16 → 16
  - pull-runner, Worker identity: 3 → 3
  - pull-runner: Claim: request fields, Claim: nothing to hand over and Claim: launch handed over: 1 → 1 each
- **Overlapping deltas.** No (capability, requirement) pair that this change touches is touched by another pending change. Only one other change shares a capability with this one: add-issue-ownership, in graph-import. It modifies Normalized issue record, Mapping rules and Tracker record, and adds Owned in-progress issues remain tasks. This change adds Exact profile selector label and Import preserves the provider request. On reading, the two do not conflict:
  - add-issue-ownership ignores unrecognised `runner:`, `model:` and `effort:` labels with a note.
  - This change makes an invalid `profile-policy:` label an import error.
  - These are different label prefixes, and both changes keep every label in `labels`.

  model-selection and pull-runner are touched only by this change. The M6 worker-claim-key reconciliation is recorded in `evidence/task-3.2.md`. m6-authentication touches worker-pool and verifier-pool, not pull-runner.
- **Acceptance manifest.** The 120 delta scenarios are exactly the scenario entries of `test/fixtures/equivalence/e2e/acceptance-manifest.json`.

These checks run the OpenSpec CLI. They require 2.1.x on PATH, as `test/host/openspec-strict.test.ts` does, and are skipped with a warning otherwise. Here they ran with 2.1.0.

- `openspec validate provider-profile-equivalence --type change --strict --json` reports no issues and exits 0.
- **Archive this change alone** in a temporary copy. Each of the three capability specs changes. Every delta requirement is present, and its whole merged block (body, then each scenario with its WHEN/THEN lines, trimmed) equals the delta's block. `validate --specs --strict` reports zero issues, so there are no requirement-length failures after the merge.
- **Archive all ten pending changes** in directory order in a temporary copy. Every change archives in the first round, with no retry round as the older test allows. `validate --specs --strict` reports zero issues.
- **Order independence of shared capabilities.** The test finds the pending changes that share a capability with this one; today that is add-issue-ownership, in graph-import. For each, it archives this change before the other and after it. Both orders give the same set of requirements, and each whole block has identical text.
- **The repository is unchanged.** The change directory still exists, `git status` shows nothing under `openspec/specs` or `openspec/changes/archive`, and there is no archived `*-provider-profile-equivalence` directory.

## Full check

The final run of the check command was at commit `73449c3`, the last commit that changes code or tests; later commits change only this file. It ran in full and in order, with no retry and no edit between the steps:

- `npm ci --ignore-scripts`: 166 packages installed.
- `npm run build`: clean.
- `npm run typecheck`: clean.
- `npm test`: 201 files passed and 10 skipped (211); 2685 tests passed and 27 skipped (2712); 242.37 s; exit 0.

An earlier full run at `aa32dfa`, before the test was hardened, gave the same counts with exit 0. At that commit only `npm test` ran, because `npm ci` and the build had run before the typing fix.
  - Task 6.2 had 2675 passed. The difference is the 10 new task-6.3 tests.
  - The 27 skips are the same as in task 6.2: the live tests behind the `ORCH_E2E_*` opt-in gates and the placeholder that runs only without Postgres.
  - The Postgres suites ran (state/pg, journal over PgSink, store-postgres, deployment-identity, task-6.2/legacy-postgres) on the local Postgres that auto mode found.

## Finding outside this change (follow-up)

Two other pending changes both MODIFY `cluster-runtime` / "Deploy notes state who the layout is for":

- `m6-authentication` points to "API authentication" for the tokens.
- `m6-kubernetes-operations` says authentication "comes with the hardening milestone".

The two texts are incompatible. Archiving in directory order applies m6-authentication first, and then m6-kubernetes-operations replaces its text. This was checked: a temporary copy was archived in directory order, and the merged `openspec/specs/cluster-runtime/spec.md` reads "It SHALL name the hardening milestone as the place authentication comes from." That is the pre-authentication wording; the authentication requirements are lost. Strict validation passes anyway, because both blocks are well-formed. This change does not touch either file, its scope does not cover them, and `design.md` lists modifying the active M6 run as a non-goal. For this change, criterion 2 holds: it overlaps no other pending change. For the set of pending changes as a whole it does not hold, because of this one overlap. The fix belongs to whoever archives the M6 changes: archive m6-kubernetes-operations before m6-authentication, or drop the block from m6-kubernetes-operations.

## Limitations

- The CLI checks are skipped, with a console warning, where OpenSpec 2.1.x is not on PATH. The parsing checks always run.
- The semantic comparison of the graph-import deltas was done by reading them. The test enforces only name-level disjointness and an order-independent merge.
- The checks skip, with a warning, once this change has been archived, because they then have nothing to check.
- Live provider evaluations were not run (see task 6.4). Equivalence was not enabled on any run.

# Task 6.2: full regression and configured Postgres suites

GH-237, branch `task/GH-237/l1`, base 43a05b8.

- Only one test file, one document and this evidence file changed. No production or spec file was edited, and no scope extension was needed.
- Equivalence stays off by default, and the active run's settings were not touched.
- No live model call was made.

## Commands and results

Each command ran once, with no retries. `vitest.config.ts` sets no `retry`, and no test sets one.

| Step | Commit | Result |
| --- | --- | --- |
| `npm ci --ignore-scripts`, `npm run build`, `npm run typecheck` | 43a05b8, and again at 638c215 | All clean (exit 0). |
| `ORCH_TEST_PG=required npm test` (baseline) | 43a05b8 | Exit 0. 199 files passed and 10 skipped (209); 2672 tests passed and 27 skipped (2699). 237 s. |
| `node scripts/verify-profile-equivalence.mjs --run` | 03d364e | Exit 0, `ok: true`. 120 scenarios, 11 P1 rows, 194 named tests in 45 files, no structural problems. 1039 of 1039 tests passed. |
| `ORCH_TEST_PG=required npm test` (final full run, after `npm ci`, build and typecheck; later commits change only the doc and this file) | 638c215 | Exit 0. 200 files passed and 10 skipped (210); 2675 tests passed and 27 skipped (2702). 199 s. |

There were no failures in any run.

## Postgres

`TEST_DATABASE_URL` was unset. `initdb` and `pg_ctl` from Homebrew postgresql@17 were on PATH, so `test/setup/postgres.ts` started a throwaway cluster on a Unix socket. With `ORCH_TEST_PG=required`, a missing Postgres would have failed the run.

Every Postgres suite ran: `state/pg`, `state/journal`, `state/storable-ids`, `state/store-selection`, `loop/storable`, `slice/store-postgres`, `runs/deployment-identity` and the new `task-6.2/legacy-postgres`. The one skip in `deployment-identity` is the placeholder that runs only when Postgres is absent.

## No live credentials

No `ANTHROPIC_*`, `OPENAI_*`, `OPENROUTER_*` or `*API_KEY` variable was set, and no `ORCH_E2E_*` variable was set. Of the 27 skipped tests, 26 are live tests behind those opt-in gates, and 1 is the Postgres-absent placeholder. The gates cover Claude, Codex and OpenCode e2e, the host CLI checks, and the task 4.4 live capture. The `claude`, `codex` and `opencode` binaries are installed, but no test in the e2e, host-CLI or capture suites is enabled by PATH alone. `docs/profile-equivalence-validation.md` lists each gate.

## Legacy exact and remote workflows

These passed in both runs: `loop/modes`, `loop/scenarios`, `loop/remote-claim`, `loop/remote-brief`, the `slice/remote-*` files (access, claim, release, seal and verifier), `runs/remote`, `worker/loop`, `task-4.2/remote-loop` (the policy-off exact case) and `profile-equivalence-e2e/graph` (policy off and mixed exact).

## New test

No earlier equivalence test ran on the Postgres store, so this task adds `test/provider-profile-equivalence/task-6.2/legacy-postgres.test.ts`. It has three tests:

- **Defaults.** `DEFAULT_PROFILE_EQUIVALENCE.mode` and `defaultConfig().runner.profileEquivalence.mode` are both `off`.
- **Legacy exact on Postgres, with no credentials.** A remote pull daemon is journaled to a PgSink with the default policy, and the test removes ten provider credential variables from the process. The real remote worker loop runs with the scripted agent:
  - A Codex-profile loop sends no claim and stops with `incompatible T1: runner-filter`.
  - A Claude Code-profile loop claims with only the legacy body, and its report is accepted.
  - The launch keeps `claude-code`/`claude-opus-5-5`/`high`. It has no binding, no `launch.profileBound` event and no `negotiated` claim payload.
  - The launch row in Postgres equals the image's row. The doc is compared parsed, because JSONB reorders keys.
- **Validation document.** Every test file named in `docs/profile-equivalence-validation.md` exists, and the document states the commands and `ORCH_TEST_PG=required`.

## Limitations

- Live provider runs were not performed, by design. The gated e2e suites remain the operator's opt-in.
- The run counts belong to these commits. Task 6.3 and later work will change them.
- Several throwaway Postgres clusters from other worktrees' runs were running on the machine. They have separate sockets and did not affect this run.

# Profile equivalence: regression, Postgres and acceptance validation (tasks 6.2 and 7.4)

This page records the full verification of the provider-profile-equivalence change after the review v1 repairs (tasks 7.1 to 7.4). It covers the build, the typecheck, the whole test suite with Postgres required, the scenario traceability run, and the exact legacy and remote workflows. No live model credentials were used. The run counts belong to the commits named here. Results recorded before review v1 (`2f529ed`, rejected) are historical and are kept at the end of the page.

## Current results (task 7.4)

The integrated tree is `main` at `caa1884` (7.1 at 338182e, 7.3 at ce2831b, 7.2 at caa1884) plus the 7.4 commits a918981..5b88cc6. The final run is at 5b88cc6 on branch `task/GH-243/l2`. Every command below ran once, with no retries, on macOS (darwin 25.6.0) with Node v22.23.2.

The first attempt (`task/GH-243/l1`, ending at ad74242) was green at 77fb94b. The orchestrator's check of that branch then failed once, on two timing races in tests. Neither race was in the code under test, and each was diagnosed and fixed in its test before the final run. A third commit followed with these results.

- **`test/slice/store-postgres.test.ts`, "when its lock-holding session is terminated the daemon exits at once".** It got `unflushedBatches:1`, not 0. The daemon logs `listening` (`src/main.ts:412`) before `Orchestrator.start()` appends the `config.warning` event `postgresWithoutPushIntegration` (`src/loop/orchestrator.ts:4236`). The test ended the lock session while that batch was in flight, so the journal's fenced exit counted it correctly. Fix cabcc19: before ending the session, the test waits until `/v1/events`, which serves only durable events, returns that warning and `/v1/status` reports `storePendingBatches` 0. It does not sleep for a fixed time. Its assertions are unchanged: exit within 5 s, `reason: fenced`, `unflushedBatches: 0`.
- **`test/provider-profile-equivalence/task-7.2/local-loop.test.ts`, "codex target removed, held".** T1 was `submitted`, not `done`, at cabcc19. Under target removal, work.mjs stops right after its report (409 `disallowedTarget` for new work), so the test could assert before verification finished. Fix 5b88cc6: a bounded loop of ticks runs until T1 leaves `submitted`, and the test still requires `done`. The coordinator approved this change, which is outside the task's scope.

| Command at 5b88cc6 | Result |
| --- | --- |
| `npm ci --ignore-scripts`, `npm run build`, `npm run typecheck` | clean, exit 0 |
| `ORCH_TEST_PG=required npm test` | exit 0 in 225 s. 212 files passed and 10 skipped (222). 2847 tests passed, 28 skipped and 0 failed (2875). |
| `ORCH_TEST_PG=required node scripts/verify-profile-equivalence.mjs --run --report /tmp/ppe-7.4-acceptance-5b88cc6.json` | exit 0, `ok: true`. 128 scenarios and 11 P1 rows; 259 named tests in 53 files. Vitest exited 0, with 1195 of 1196 passed, 1 skipped, and no failed test or suite. |
| `openspec validate provider-profile-equivalence --type change --strict` | valid, 0 issues |
| Temporary copy of `openspec/`, every pending change archived in directory order, then `openspec validate --specs --strict` | all 10 archives exit 0; 22 specs, 0 issues |
| The four files of the 12 v1 failures, plus task 7.3, run with `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=x.y` and an empty `GIT_CONFIG_VALUE_0` (the review's condition) | 67 of 67 passed |

- **Skips.** The 28 skipped tests are the 26 opt-in live tests listed below, the Postgres-absent placeholder in `test/runs/deployment-identity.test.ts`, and the opt-in real-`opencode` check in `test/provider-profile-equivalence/task-7.1/local-loop.test.ts` (`ORCH_E2E_OPENCODE_DEBUG_CONFIG`). No Postgres suite was skipped. Every file listed under "Skips" below ran and passed.
- **The acceptance runner gates the whole run (task 7.4).** `--run` fails when Vitest exits nonzero, when any executed test fails (named in the manifest or not), or when a suite fails to load. Each failure is reported with its file, title and first message line. The JSON report is kept (`--report FILE`, or by default a new file under the system temporary directory), and its path is printed in `run.report`. `test/provider-profile-equivalence/task-7.4/runner.test.ts` proves this with fixture files that fail on purpose.
- **Real worker paths.** Route enforcement evidence in the manifest now comes from the real local work loop (`hosts/codex/bin/work.mjs`, run as a process) and the real remote loop (`runWorkerLoop`): `test/provider-profile-equivalence/task-7.1/local-loop.test.ts` and `test/provider-profile-equivalence/task-7.1/remote-loop.test.ts`. They cover the gateway-controlled, gateway-omission and local routes, bounded fallback, configuration-layer conflicts, missing route material, and the 25 route-command bypasses of `test/provider-profile-equivalence/task-7.4/bypass-cases.ts`. For each bypass, both workers release the launch before any `opencode run`. The task-4.4 adapter tests remain in the manifest but are marked as helper fixtures. Owned recovery after the policy is turned off or the target is removed comes from `test/provider-profile-equivalence/task-7.2/daemon.test.ts`, `test/provider-profile-equivalence/task-7.2/local-loop.test.ts`, `test/provider-profile-equivalence/task-7.2/remote-loop.test.ts` and `test/provider-profile-equivalence/task-7.2/claude-workflow.test.ts`.
- **Policy stays off.** The default configuration has `runner.profileEquivalence.mode: off` (asserted by the task-6.2 test). No run was switched on, nothing was archived, and no milestone was accepted.

### Limitations

- No live provider calibration or evaluation was run. The role matrix is a routing policy, not a measured equivalence. See `docs/provider-profile-evaluation.md`.
- The route tests drive an OpenCode stand-in that emulates `opencode debug config` layering. The real-binary check is opt-in and was not run.
- A gateway that drops a parameter at runtime and an unreachable local server are covered by recorded captures and policy checks, not by live services.
- Bound routes run only in the two pull workers. The daemon's spawn runner is never given a route (`src/main.ts`).

## How to reproduce

From the repository root, on macOS or Linux with Node 22:

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
ORCH_TEST_PG=required npm test
ORCH_TEST_PG=required node scripts/verify-profile-equivalence.mjs --run
```

- `ORCH_TEST_PG=required` turns "no Postgres" into a failed run instead of a skip (see `test/setup/postgres.ts`). When `TEST_DATABASE_URL` is unset and `initdb` and `pg_ctl` are on PATH, the global setup starts one throwaway cluster for the run on a Unix socket.
- `vitest.config.ts` sets no `retry`, and no test file sets a per-test `retry` option (checked with `git grep`; the only matches are payload fields and a check-command string under test). Every command above runs once.
- The last command is task 6.1's scenario traceability check. `--run` runs each referenced file once (53 since task 7.4). It requires every named test to pass and, since task 7.4, the whole Vitest run to be green.

## No live model calls

In the e2e, host-CLI and task 4.4 capture suites, every test that would start a real model CLI is opt-in through an environment variable. None of these variables was set in the recorded runs:

| Gate | Files |
| --- | --- |
| `ORCH_E2E_CLAUDE`, `ORCH_E2E_CLAUDE_WORK`, `ORCH_E2E_CLAUDE_PLUGIN` | `test/e2e/claude.test.ts`, `test/e2e/work.test.ts`, `test/e2e/plugin.test.ts` |
| `ORCH_E2E_CODEX`, `ORCH_E2E_CODEX_WORK`, `ORCH_E2E_CODEX_NATIVE`, `ORCH_E2E_CODEX_NETWORK`, `ORCH_E2E_CODEX_OPERATOR`, `ORCH_E2E_CODEX_HOST` | `test/e2e/codex.test.ts`, `test/e2e/codex-work.test.ts`, `test/e2e/codex-native.test.ts`, `test/e2e/codex-network.test.ts`, `test/e2e/codex-operator.test.ts`, `test/host/codex-host.test.ts` |
| `ORCH_E2E_OPENCODE`, `ORCH_E2E_OPENCODE_WORK`, `ORCH_E2E_ACP_OPENCODE`, `ORCH_E2E_OPENCODE_HOST`, `ORCH_E2E_OPENCODE_CAPTURE` | `test/e2e/opencode.test.ts`, `test/e2e/opencode-work.test.ts`, `test/e2e/acp-opencode.test.ts`, `test/host/opencode-host.test.ts`, `test/provider-profile-equivalence/task-4.4/live-capture.test.ts` |

The OpenCode gates also require `opencode` on PATH, but PATH alone never enables them. No provider credential variable was set in the environment: `ANTHROPIC_*`, `OPENAI_*`, `OPENROUTER_*` or `*API_KEY`. The `claude`, `codex` and `opencode` binaries were installed on the machine, so the opt-in variables, not missing binaries, are what kept those runs off.

## Skips

In the historical task 6.2 runs the suite had 27 skipped tests: 26 are the opt-in live tests above, and 1 is the placeholder in `test/runs/deployment-identity.test.ts` that runs only when Postgres is absent. With Postgres present, every Postgres suite ran:

- `test/state/pg.test.ts`
- `test/state/journal.test.ts`
- `test/state/storable-ids.test.ts`
- `test/state/store-selection.test.ts`
- `test/loop/storable.test.ts`
- `test/slice/store-postgres.test.ts`
- `test/runs/deployment-identity.test.ts`
- `test/provider-profile-equivalence/task-6.2/legacy-postgres.test.ts`

## Exact legacy and remote workflows

These suites passed in the recorded runs. Each one exercises the exact (policy-off) contract, or the remote access path, or both:

- **Exact scheduling, modes and scenarios:** `test/loop/modes.test.ts`, `test/loop/scenarios.test.ts`.
- **Remote access, claim, brief, release, seal and verifier:** `test/loop/remote-claim.test.ts`, `test/loop/remote-brief.test.ts`, `test/slice/remote-access.test.ts`, `test/slice/remote-claim.test.ts`, `test/slice/remote-release.test.ts`, `test/slice/remote-seal.test.ts`, `test/slice/remote-verifier.test.ts` and `test/runs/remote.test.ts`.
- **Remote worker loop:** `test/worker/loop.test.ts`. Its policy-off case, where a profile-configured loop claims exactly, is in `test/provider-profile-equivalence/task-4.2/remote-loop.test.ts`.
- **Integrated graph, including the policy-off and mixed-exact cases:** `test/profile-equivalence-e2e/graph.test.ts`.

No earlier equivalence test ran on the Postgres store. Task 6.2 adds `test/provider-profile-equivalence/task-6.2/legacy-postgres.test.ts` to cover it. That test runs a remote pull daemon journaled to Postgres, with the default configuration, so equivalence is off. It removes every provider credential variable from the process, then runs the real remote worker loop with the scripted agent:

1. A Codex-profile loop sends no claim and stops with `incompatible T1: runner-filter`.
2. A Claude Code-profile loop claims with only the legacy body, `{ workerId, access: remote, runner: claude-code }`, and its report is accepted.
3. The launch keeps the runner, model and effort it was imported with (`claude-code`, `claude-opus-5-5`, `high`). It has no binding, and no `launch.profileBound` or negotiation event is recorded.
4. The launch row that Postgres holds equals the daemon's image row.

The same file checks that the default configuration has `profileEquivalence.mode: off`, and that every test file named on this page exists.

## Historical results (task 6.2, before review v1)

These runs predate the review v1 repairs. They are kept as a record and are superseded by "Current results" above. At that time `--run` did not check the Vitest exit status, and the manifest counted task-4.4 helper fixtures as proof of worker execution. The full results are in `openspec/changes/archive/2026-12-13-provider-profile-equivalence/evidence/task-6.2.md`.

| Run | Commit | Result |
| --- | --- | --- |
| Baseline full check (`ORCH_TEST_PG=required`) | 43a05b8 | Build and typecheck clean. 199 files passed and 10 skipped; 2672 tests passed and 27 skipped. Exit 0 in 237 s. |
| `verify-profile-equivalence.mjs --run` | 03d364e (tests identical to 43a05b8 apart from the new 6.2 file) | `ok: true`: 120 scenarios, 11 P1 rows, 194 named tests in 45 files. 1039 of 1039 tests passed. Exit 0. |
| Final full check (`npm ci --ignore-scripts && npm run build && npm run typecheck && ORCH_TEST_PG=required npm test`) | 638c215 | Build and typecheck clean. 200 files passed and 10 skipped; 2675 tests passed and 27 skipped, the same 26 live opt-in tests and the Postgres-absent placeholder. Exit 0 in 199 s. |

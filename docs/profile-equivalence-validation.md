# Profile equivalence: regression and Postgres validation (task 6.2)

This records the full verification of the provider-profile-equivalence change. It covers the build, the typecheck and the whole test suite, the configured Postgres suites, and the exact legacy and remote workflows, all without live model credentials. The run counts belong to the commits named below. Task 6.3 and later work will change them, so use this page as a record, not a pin.

## How to reproduce

From the repository root, on macOS or Linux with Node 22:

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
ORCH_TEST_PG=required npm test
node scripts/verify-profile-equivalence.mjs --run
```

- `ORCH_TEST_PG=required` turns "no Postgres" into a failed run instead of a skip (see `test/setup/postgres.ts`). When `TEST_DATABASE_URL` is unset and `initdb` and `pg_ctl` are on PATH, the global setup starts one throwaway cluster for the run on a Unix socket.
- `vitest.config.ts` sets no `retry`, and no test file sets a per-test `retry` option (checked with `git grep`; the only matches are payload fields and a check-command string under test). Every command above runs once.
- The last command is task 6.1's scenario traceability check. `--run` runs each of the 45 referenced files once and requires every named test to pass.

## No live model calls

In the e2e, host-CLI and task 4.4 capture suites, every test that would start a real model CLI is opt-in through an environment variable. None of these variables was set in the recorded runs:

| Gate | Files |
| --- | --- |
| `ORCH_E2E_CLAUDE`, `ORCH_E2E_CLAUDE_WORK`, `ORCH_E2E_CLAUDE_PLUGIN` | `test/e2e/claude.test.ts`, `test/e2e/work.test.ts`, `test/e2e/plugin.test.ts` |
| `ORCH_E2E_CODEX`, `ORCH_E2E_CODEX_WORK`, `ORCH_E2E_CODEX_NATIVE`, `ORCH_E2E_CODEX_NETWORK`, `ORCH_E2E_CODEX_OPERATOR`, `ORCH_E2E_CODEX_HOST` | `test/e2e/codex.test.ts`, `test/e2e/codex-work.test.ts`, `test/e2e/codex-native.test.ts`, `test/e2e/codex-network.test.ts`, `test/e2e/codex-operator.test.ts`, `test/host/codex-host.test.ts` |
| `ORCH_E2E_OPENCODE`, `ORCH_E2E_OPENCODE_WORK`, `ORCH_E2E_ACP_OPENCODE`, `ORCH_E2E_OPENCODE_HOST`, `ORCH_E2E_OPENCODE_CAPTURE` | `test/e2e/opencode.test.ts`, `test/e2e/opencode-work.test.ts`, `test/e2e/acp-opencode.test.ts`, `test/host/opencode-host.test.ts`, `test/provider-profile-equivalence/task-4.4/live-capture.test.ts` |

The OpenCode gates also require `opencode` on PATH, but PATH alone never enables them. No provider credential variable was set in the environment: `ANTHROPIC_*`, `OPENAI_*`, `OPENROUTER_*` or `*API_KEY`. The `claude`, `codex` and `opencode` binaries were installed on the machine, so the opt-in variables, not missing binaries, are what kept those runs off.

## Skips

The suite has 27 skipped tests: 26 are the opt-in live tests above, and 1 is the placeholder in `test/runs/deployment-identity.test.ts` that runs only when Postgres is absent. With Postgres present, every Postgres suite ran:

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

## Results

The full results are in `openspec/changes/provider-profile-equivalence/evidence/task-6.2.md`.

| Run | Commit | Result |
| --- | --- | --- |
| Baseline full check (`ORCH_TEST_PG=required`) | 43a05b8 | Build and typecheck clean. 199 files passed and 10 skipped; 2672 tests passed and 27 skipped. Exit 0 in 237 s. |
| `verify-profile-equivalence.mjs --run` | 03d364e (tests identical to 43a05b8 apart from the new 6.2 file) | `ok: true`: 120 scenarios, 11 P1 rows, 194 named tests in 45 files. 1039 of 1039 tests passed. Exit 0. |
| Final full check (`npm ci --ignore-scripts && npm run build && npm run typecheck && ORCH_TEST_PG=required npm test`) | 638c215 | Build and typecheck clean. 200 files passed and 10 skipped; 2675 tests passed and 27 skipped, the same 26 live opt-in tests and the Postgres-absent placeholder. Exit 0 in 199 s. |

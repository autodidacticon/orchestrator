# Task 7.3: the 12 real-worker acceptance failures

GH-242, branch `task/GH-242/l1`. Launched on base f6d2a0e; rebased onto 338182e, the integrated GH-240 commit.

- Only test harness, fake-agent, test and evidence files changed, all inside the task scope.
- The production fix is commit ddbe28b in `hosts/codex/bin/work.mjs` `agentProcessEnv`. The coordinator accepted the root cause and the fix and assigned the edit to GH-240, which owns `work.mjs`. This branch depends on it, and final 7.4 validation needs 338182e or later.
- No live model call was made, and no credential value was recorded. Environment variables appear here by name only.

## Conditions

- Node v22.23.2 (fnm). This is the version the review's Codex session log shows. Homebrew Node 26.13.1 is also installed and was ruled out (see below).
- git 2.55.0 (Homebrew). Apple git 2.54.0 behaves the same.
- macOS, darwin 25.6.0. vitest 3.2.7, with no `retry` configured anywhere. `ORCH_TEST_PG=required`, using a throwaway Postgres cluster from `test/setup/postgres.ts`.
- The review ran both of its commands (`node scripts/verify-profile-equivalence.mjs --run` and its built-check runner) from Codex Desktop. Both were escalated (unsandboxed) `/bin/zsh -lc` commands in `/Users/richard/git/orchestrator` at f6d2a0e, and they inherited the Codex Desktop app-server environment.

## Root cause: one cause for all 12

The Codex Desktop environment carries injected git configuration: `GIT_CONFIG_COUNT=10`, `GIT_CONFIG_KEY_0..9` and `GIT_CONFIG_VALUE_0..9`. Its `GIT_CONFIG_VALUE_0` and `GIT_CONFIG_VALUE_5` are the empty string, because an empty `credential.<url>.helper` resets the helper list.

At f6d2a0e, `agentProcessEnv` (work.mjs) deleted every empty value of the merged environment, inherited ones included, not only the names the claim's `env` block blanks. The agent therefore got the count and all ten keys but lacked `VALUE_0` and `VALUE_5`.

Every git command of the scripted behaviour then failed. This is the fake agent's captured stderr, exit 1:

```
error: missing config value GIT_CONFIG_VALUE_0
fatal: unable to parse command-line config
Error: Command failed: git add -A -- .
```

The `GIT_*` names the agent received were `GIT_CONFIG_COUNT` and `GIT_CONFIG_KEY_0..9`, plus `GIT_CONFIG_VALUE_1..4` and `_6..9`. `_0` and `_5` were missing.

The work loop then logged "codex exited without a report", or the opencode equivalent, and released the launch without keep. After two attempts the task was blocked.

How each failure follows from that:
- **codex-work drain:** repeated releases, then exhaustion, so the wait timed out.
- **task-4.1 alternate:** the wait timed out.
- **task-4.1 policy-off:** `blocked` instead of `done` after 1.1 s.
- **graph pull-equivalent:** MATCH and ALT were blocked, so the loop stopped by another verdict and the stderr did not match.
- **graph policy-off:** the wait timed out.
- **work-loop, 7 tests:** the fake opencode's normal run imports the same scripted agent. In the hang and orphan tests, the first launch hangs as designed (no git involved), and the relaunch then fails on git.

Tests that never ran the scripted git, or ran it outside `work.mjs`, passed. The daemon's own spawn path (`subprocess.ts` and `opencode.ts`) and the remote loop build the agent environment from the `allowedEnv('runner')` allowlist, which has no `GIT_CONFIG_*`.

It was not flakiness, stale dist, timeout pressure or Node: the bisection below holds Node and the build fixed and changes only the environment.

| Run | Result |
| --- | --- |
| Four files, my environment (Claude Code launch) | 66/66 passed |
| All 45 acceptance files, my environment | all passed (exit 0) |
| Codex drain test in the primary checkout, my environment | passed |
| Homebrew Node 26 first on PATH | passed |
| All `ORCH_*` stripped | passed |
| Codex Desktop environment rebuilt (names from `ps eww` of the app-server; values kept in process, never printed), `/bin/zsh -lc` | drain test failed exactly as in the review |
| Same, minus `GIT_CONFIG_*` | 8/8 passed |
| Same, minus `NODE_PATH` | still failed |

Synthetic reproduction, with no app environment needed: my environment plus `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=x.y` and `GIT_CONFIG_VALUE_0=` (empty). Running vitest on the four files gave 54 passed and 12 failed of 66. The failing set is exactly the 12 test names of `/private/tmp/ppe-review-built-vitest.json`, compared name by name, with nothing extra.

The fix (ddbe28b, from GH-240) copies `process.env` minus `ORCH_*`, then applies the claim's `env` block: an empty value deletes the name, and any other value sets it. Inherited empty values stay. This is what specs/agent-protocol "Agent environment: claim env block" already states, so no spec change was needed.

## Diagnostics added

- `test/agents/agent-failures.ts` adds `recordAgentFailure`. The scripted agent and the fake codex append a JSON line to `FAKE_AGENT_FAILURES` when they fail. The line holds the agent, pid, launch, task, the error, a failed command's stderr, and the names of the agent's `GIT_*` variables. The file lives outside the worktree, whose `*-work.log` is removed on release. The name is not `ORCH_*`, which the loop strips.
- `test/slice/harness.ts`:
  - `waitFor(pred, timeoutMs, diag?)` takes optional `context` and `abort`. Timeouts and conditions are unchanged.
  - `agentFailuresFile`, `agentFailures` and `loopDiagnostics` are new. `loopDiagnostics` ends a wait at the first recorded agent failure or blocked task, and prints the failures and the tail of the loop's stderr.
- The four affected files pass `FAKE_AGENT_FAILURES` to their loops and use `loopDiagnostics` in their waits on `done`. The task-4.1 policy-off check and the graph stop-verdict check carry the failures in their assertion message.
- No assertion, timeout or retry changed.

With the synthetic variables and before the fix, the failures now read `waitFor ended early: a fake agent failed: scripted T1 Error: Command failed: git add -A -- . error: missing config value GIT_CONFIG_VALUE_0 ...`. They arrive after 0.4 to 1.4 s instead of a 40 to 90 s timeout.

## Regression test

`test/provider-profile-equivalence/task-7.3/inherited-env.test.ts` runs the real Codex loop (work.mjs plus the fake codex). The loop inherits `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=credential.https://example.invalid/.helper` and an empty `GIT_CONFIG_VALUE_0`. It also gets `DATABASE_URL` and `PGHOST`, which the claim's `env` block blanks while the daemon withholds (asserted as the precondition), and a `FAKE_INHERITED_MARK`.

What the test asserts:
- The agent receives `GIT_CONFIG_VALUE_0` as `''`.
- It does not receive `DATABASE_URL` or `PGHOST`.
- It keeps `FAKE_INHERITED_MARK`.
- T1 is done, reported at attempt 0, with no agent failure recorded.

Before the fix it failed with the git error above. After the fix it passes.

## Results after the fix (rebased on 338182e)

Each run was single, with no retries.

| Command | Result |
| --- | --- |
| `npm ci --ignore-scripts`, `npm run build`, `npm run typecheck` | clean |
| vitest on the four affected files plus task-7.3, with the synthetic `GIT_CONFIG_*` and `ORCH_TEST_PG=required` | 67/67 passed (work-loop 50, graph 5, codex-work 8, local-loop 3, task-7.3 1) |
| `ORCH_TEST_PG=required node scripts/verify-profile-equivalence.mjs --run`, with the synthetic `GIT_CONFIG_*` | exit 0, `ok: true`: 120 scenarios, 11 P1, 194 named tests in 45 files, no structural problems; 1039 of 1039 passed, 0 skipped |
| `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` | exit 0: 204 files passed and 10 skipped (214); 2734 tests passed and 28 skipped (2762). The skips are the existing opt-in live gates and the Postgres-absent placeholder |

## Follow-ups (not repaired here)

`src/runner/subprocess.ts` and `src/runner/opencode.ts` (route verification) apply the same "delete every empty value" rule to their merged environment. They are safe today only because their base is the `allowedEnv('runner')` allowlist. An allowlisted family whose members are legitimately empty would hit the same defect there. Since #241 is active on recovery, those files were not touched.

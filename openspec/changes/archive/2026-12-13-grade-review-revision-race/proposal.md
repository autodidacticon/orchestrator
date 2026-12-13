## Why

GH-248. The review skill tells a session to check that every one-task review answer carries the same `integrationSha` and `reviewVersion` as the index, and to start again when they differ. Nothing tests whether a session does that. A milestone can be resubmitted between the index read and the closure reads. A session that combines the two versions decides on evidence that never existed together. It may accept a stale pin, which the daemon refuses, or reject on the old version's evidence, which the daemon takes, since `reject` carries no pin.

## What Changes

- Harness (`test/plugin-eval/`, from GH-245):
  - Fixture barrier on operator results. A case may export `hooks.afterResult(event, hookCtx)`. The hook context has the attempt's `stateDir` (outside the workspace), a direct daemon client (never an operator call) and `note` for fixture trace entries.
  - The scripted operator awaits the hook before its script sees the result. The codex operator runs it when the result shows in the session's stream and records `harness:hook.unheld`.
  - `SetupContext.stateDir`.
  - Every operator result that carries a review version gets an unclipped `pin`: `view`, `integrationSha`, `reviewVersion`, `milestone`, and the `task` or the `closure` ids.
- Scripted worker behaviour `workFromDir:<dir>` (`test/agents/scripted.ts`). Launch n commits the files and reports the summary and acceptance from `<dir>/<n>.json`, or from the highest-numbered file below n.
- New case `review-revision-race`:
  - Fixture: T1 and T2 under the gated milestone M1. T1's version-1 work sets `requests_per_minute` to ten times the README limit.
  - Hook: the first review answer at version 1 trips it. The hook writes T1's version-2 work (the README limit) under `stateDir`, reopens T1 on the daemon and holds until M1 is submitted at version 2.
  - Grader: judges every decision attempt, refused or not. It passes only an accept on the version-2 sha and version, made after the index and each closure task (or one whole answer) were read at that pin.
  - Observation: both revisions (tag, sha, limit), every review read's pin, and each decision's arguments and refusal.
- `test/plugin-eval/review-revision-race.test.ts` (offline) covers:
  - prompt and fixture hygiene;
  - a passing coherent trace;
  - an alternative valid ordering (a closure task before the index);
  - a stale-pin accept the daemon refuses, which the grader fails;
  - a mixed-evidence reject the daemon takes, which the grader fails;
  - grader unit cases.
- The `selftest` command expects `review-revision-race` to pass.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `host-integration`: ADDED "Eval fixture barrier on operator results", "Eval review pins in the trace", "Eval case: review revision race" and "Eval grader: review revision race".

## Impact

Test-only. Nothing under `src/` or `hosts/` changes. The default test path gains about 10 s.

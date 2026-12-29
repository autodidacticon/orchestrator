## Why

A task retried after a red check, a check timeout or a missing-evidence refusal started from the base commit and was told only the failure text. The failed launch's finished work stayed on its branch, unnamed, so a retry could redo it (issue #168). An interrupted launch already names its branch; a failed one did not.

## What Changes

- Add a `failedWork` attempt context (`priorLaunchId`, `priorBranch`, `sealedSha`), set when a verifier job ends `checkFailed` or `checkTimeout`, or a submission is refused for `missingAcceptanceEvidence`.
- The next brief names that branch and sealed commit as the starting point under the agent commit policy, the daemon commit policy and remote access, with the net change as `git diff` from the failed launch's base, read from its launch row when the brief is composed, to the sealed commit.
- Context naming a branch or commit lost with a previous clone is dropped, like the other branch-naming contexts.

## Impact

- Capabilities: `agent-protocol` (ADDED `Failed work in the brief`).
- Code: `src/state/status.ts`, `src/loop/{orchestrator,tick}.ts`, `src/brief/{compose,lost}.ts`, `src/launch/recovery.ts`.
- Tests: `test/loop/brief.test.ts`, `test/slice/verifier.test.ts`, `test/loop/scenarios.test.ts`.

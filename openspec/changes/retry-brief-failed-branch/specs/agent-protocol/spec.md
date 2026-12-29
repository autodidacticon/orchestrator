## ADDED Requirements

### Requirement: Failed work in the brief
When a task is retried after its launch failed by a red check (`checkFailed`), a check timeout (`checkTimeout`) or a refusal for `missingAcceptanceEvidence`, the retry's brief SHALL carry a `failedWork` context with `priorLaunchId`, `priorBranch` and `sealedSha`, and SHALL name that branch and sealed commit as the starting point under both commit policies. A context whose branch or commit was lost with the previous clone SHALL be dropped.

#### Scenario: Red check names the failed branch
- **WHEN** T1's launch `L1` on branch `task/T1/l1` sealed commit S and its check failed, and T1 is retried
- **THEN** T1's next brief carries `failedWork` with `priorLaunchId` L1, `priorBranch` `task/T1/l1` and `sealedSha` S, and states that the branch holds the submitted work

#### Scenario: Daemon commit policy
- **WHEN** the retry runs under the daemon commit policy
- **THEN** the brief tells the agent to inspect the branch and reapply its changes as file edits, not to merge it

#### Scenario: Remote launch
- **WHEN** the retry is a remote launch
- **THEN** the brief tells the worker to fetch the branch from origin and merge S or apply its net change, `git diff` from the failed launch's base to S

#### Scenario: Exhausted attempts keep the failed work
- **WHEN** a failure spends the last attempt and the task becomes blocked, and a person then unblocks it
- **THEN** the retry's brief still carries the failure and `failedWork` of the last failed launch

#### Scenario: Other exhausted failures keep no extra context
- **WHEN** a task is exhausted by a failure that sealed no work, such as an agent exit
- **THEN** unblocking it adds no failure text or output to its brief

#### Scenario: Reuse stops at the sealed commit
- **WHEN** a retry brief names `failedWork`
- **THEN** every way of reusing the work ends at `sealedSha`, never the branch tip, and shows its net change as `git diff` from the failed launch's base (read from its row) to `sealedSha` without relying on a local integration ref, and says to start over if that commit is unavailable

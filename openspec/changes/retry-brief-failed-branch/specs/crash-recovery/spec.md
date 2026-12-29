## ADDED Requirements

### Requirement: Failed work survives a fresh clone while origin holds it
Recovery SHALL drop a `failedWork` context only when the failed launch's work is lost: a local launch lacks its sealed commit in the clone (including a failed check verdict not yet applied), or one origin read, shared by both startup passes, shows a remote launch's branch missing. An unreadable origin SHALL keep the context, and every start SHALL compose each parked launch's brief again from the scrubbed context.

#### Scenario: Remote failed work kept on a fresh clone
- **WHEN** a remote launch's check failed, its task is unstarted with `failedWork`, origin still has the launch branch, and the daemon restarts on a fresh clone
- **THEN** the task's carry still holds `failedWork` and its brief names the branch and sealed commit

#### Scenario: Remote failed work gone from origin
- **WHEN** origin no longer has the failed remote launch's branch
- **THEN** the carry loses `failedWork` and a `recovery.workLost` event names the branch

#### Scenario: Failed verdict not yet applied
- **WHEN** a remote launch's job ended `checkFailed` but the daemon stopped before applying it, and origin still has the branch
- **THEN** after restart the retry's carry holds `failedWork` naming the branch

#### Scenario: Parked brief refreshed
- **WHEN** recovery drops a lost ref from a task's context while its parked launch already has a brief naming it
- **THEN** the parked launch's brief no longer names the ref

#### Scenario: Local verdict not yet applied
- **WHEN** a local launch's job ended `checkFailed`, the daemon stopped before applying it, and a fresh clone lacks the sealed commit
- **THEN** the retry's brief names neither the branch nor the sealed commit

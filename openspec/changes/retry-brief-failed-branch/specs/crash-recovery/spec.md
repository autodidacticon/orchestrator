## ADDED Requirements

### Requirement: Failed work survives a fresh clone while origin holds it
Recovery SHALL drop a `failedWork` context only when the failed launch's work is lost: a local launch lacks its sealed commit in the clone (including a failed check verdict not yet applied), or one origin read, shared by both startup passes, shows a remote launch's branch missing. An unreadable origin SHALL keep the context.

#### Scenario: Remote failed work kept on a fresh clone
- **WHEN** a remote launch's check failed, its task is unstarted with `failedWork`, origin still has the launch branch, and the daemon restarts on a fresh clone
- **THEN** the task's carry still holds `failedWork` and its brief names the branch and sealed commit

#### Scenario: Remote failed work gone from origin
- **WHEN** origin no longer has the failed remote launch's branch
- **THEN** the carry loses `failedWork` and a `recovery.workLost` event names the branch

#### Scenario: Failed verdict not yet applied
- **WHEN** a remote launch's job ended `checkFailed` but the daemon stopped before applying it, and origin still has the branch
- **THEN** after restart the retry's carry holds `failedWork` naming the branch

#### Scenario: Local verdict not yet applied
- **WHEN** a local launch's job ended `checkFailed`, the daemon stopped before applying it, and a fresh clone lacks the sealed commit
- **THEN** the retry's brief names neither the branch nor the sealed commit

### Requirement: A parked brief naming a lost ref is composed again
A parked launch whose cached brief context names a lost ref exactly SHALL have its brief composed again from the scrubbed context, and any other parked brief SHALL stay as written. Recovery SHALL find a lost ref held only by a cached brief at every start.

#### Scenario: Parked brief refreshed
- **WHEN** recovery drops a lost ref from a task's context while its parked launch already has a brief naming it
- **THEN** the parked launch's brief no longer names the ref

#### Scenario: Prefix of a lost branch
- **WHEN** a parked brief names `task/T1/l10` and only `task/T1/l1` is lost
- **THEN** the brief stays as written

#### Scenario: Stop between scrub and refresh
- **WHEN** the daemon stops after the carry scrub and before the brief refresh, and the sealed commit is missing from the clone
- **THEN** no start serves a brief naming the sealed commit

### Requirement: Claims wait for recovery only for a retry launch
From before the graph loads, a claim that could be served a retry launch SHALL wait for startup recovery and be refused when recovery fails; a claim that can only reach a first launch SHALL not wait.

#### Scenario: Claim during recovery
- **WHEN** a remote worker claims while recovery is still judging a retry's failed work at origin
- **THEN** the claim is answered after recovery and its brief names no lost ref

#### Scenario: Retry claim after the carry is scrubbed
- **WHEN** recovery has removed a task's `failedWork` but not yet refreshed its parked brief, and a worker claims
- **THEN** the claim waits until the refresh is done

#### Scenario: First launch during recovery
- **WHEN** a worker claims a first launch while recovery runs
- **THEN** the claim is served at once

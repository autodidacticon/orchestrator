## ADDED Requirements

### Requirement: Failed work survives a fresh clone while origin holds it
Recovery SHALL drop a `failedWork` context, and record a `recovery.workLost` event, only when the failed launch's work is lost. A local launch's work is lost when the clone lacks its sealed commit. A remote launch's work is held on origin, never in the daemon's clone, so it SHALL count as lost only when origin confirms it has no such branch; one origin read SHALL decide every such branch at startup, including the launch of a failed verdict not yet applied to its task, and an origin that cannot be read SHALL keep the context. A parked launch whose task's context recovery rewrote SHALL have its brief composed again before any claim.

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

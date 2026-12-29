## ADDED Requirements

### Requirement: Recovery of held jobs
Recovery SHALL leave a `held` job as it is, under both verifier modes, and its ref to the verified commit with it. A ref whose job has ended SHALL be deleted by the next sweep.

#### Scenario: Restart while held
- **WHEN** the daemon restarts while a job is held
- **THEN** the job is still held and its ref remains

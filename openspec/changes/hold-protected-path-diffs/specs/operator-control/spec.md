## ADDED Requirements

### Requirement: Held jobs: accept and reject
`status` SHALL carry `heldForAccept`, one entry per held job with its task, job and files, only while a job is held. `POST /v1/tasks/:id/accept-held` SHALL accept the task's held job and `POST /v1/tasks/:id/reject-held` with a non-empty `reason` SHALL reject it. Either answers 409 when the task has no held job.

#### Scenario: Nothing held
- **WHEN** no job is held
- **THEN** the status has no `heldForAccept` field and both routes answer 409

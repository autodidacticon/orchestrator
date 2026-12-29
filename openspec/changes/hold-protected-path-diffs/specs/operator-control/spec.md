## ADDED Requirements

### Requirement: Held jobs: accept and reject
`status` SHALL carry `heldForAccept`, one entry per held job with its task, job, a `holdId` that changes with each hold, and files, only while a job is held. `POST /v1/tasks/:id/accept-held` SHALL accept the task's held job and `POST /v1/tasks/:id/reject-held` with a non-empty `reason` SHALL reject it, each naming the `hold` it was shown. Either answers 409 when the task has no held job or `hold` is not its current `holdId`.

#### Scenario: Nothing held
- **WHEN** no job is held
- **THEN** the status has no `heldForAccept` field and both routes answer 409

#### Scenario: Stale hold
- **WHEN** a decision names the `holdId` of an earlier hold of the same task
- **THEN** it answers 409 and the current hold keeps waiting

### Requirement: Held jobs: operator credential
While `verifier.protectedPaths` is set, `accept-held` and `reject-held` SHALL require the operator token and answer 401 without it, even when no tokens are configured.

#### Scenario: Protected run without an operator credential
- **WHEN** `verifier.protectedPaths` is set and a decision carries no operator token, or no operator token is configured
- **THEN** it answers 401 and the hold keeps waiting

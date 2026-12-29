## ADDED Requirements

### Requirement: Protected paths hold a green job
When `verifier.protectedPaths` is not empty and a job's check passes, the verifier SHALL NOT publish the job if its rebased diff modifies or deletes an existing file matching a glob. It SHALL set the job `held` and keep the task `submitted`. A file the diff only adds SHALL NOT hold it. A held job SHALL never be published without an accept, across a restart.

#### Scenario: Modified protected file
- **WHEN** `verifier.protectedPaths` is `["test/**"]` and a job modifies `test/a.test.ts` and passes the check
- **THEN** the job is `held`, the task is `submitted`, nothing is published and a `verify.held` event names `test/a.test.ts`

#### Scenario: Added file
- **WHEN** the same job only adds `test/b.test.ts`
- **THEN** it is published

#### Scenario: Restart
- **WHEN** the daemon restarts while a job is held
- **THEN** the job is still held and nothing is published until an accept

### Requirement: Accepting or rejecting a held job
Accepting a held job SHALL publish its verified tree with the usual trailers, rebasing and checking again first when the integration head moved. Rejecting it SHALL fail the task with the operator's reason, which the next brief carries.

#### Scenario: Accept after the head moved
- **WHEN** the operator accepts a held job and the integration head moved after its check
- **THEN** the job is rebased and checked again, then published with the trailers

#### Scenario: Reject
- **WHEN** the operator rejects a held job with a reason
- **THEN** the task fails with that reason and its next brief carries it

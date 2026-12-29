## ADDED Requirements

### Requirement: Wait digest: heldForAccept
The wait digest SHALL carry `heldForAccept`, equal to `status.heldForAccept`, only while a job is held, and an `actionable` wait SHALL return while it is non-empty and again for each new hold, even one naming the same task, job and files. The tools `accept_held` and `reject_held` SHALL call the routes of the same name.

#### Scenario: Held job
- **WHEN** a job is held for `test/a.test.ts`
- **THEN** the digest's `heldForAccept` names its task and that file

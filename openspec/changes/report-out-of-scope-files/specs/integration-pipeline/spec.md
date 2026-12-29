## ADDED Requirements

### Requirement: Out-of-scope files
When a job is published, the orchestrator SHALL record the changed files that match no glob of its task's declared scope as `outOfScopeFiles` on the job, with one `verify.outOfScope` event. A task with no scope SHALL record nothing. Publication SHALL NOT be held, failed or delayed by such a file.

#### Scenario: Diff leaves the scope
- **WHEN** a task with scope `src/api/**` publishes a diff that changes `src/api/a.ts` and `src/ui/b.ts`
- **THEN** the task is done as for any publication, the job records `outOfScopeFiles` `["src/ui/b.ts"]`, and one `verify.outOfScope` event names that file

#### Scenario: Diff inside the scope or no scope
- **WHEN** a task publishes a diff whose files all match its scope, or a task with no scope publishes any diff
- **THEN** the job records no `outOfScopeFiles` and no `verify.outOfScope` event is written

#### Scenario: Recovery from the trailer
- **WHEN** recovery finds a job's launch trailer on origin and publishes the job there, and the commit changed a file outside the task's scope
- **THEN** the job records that file as `outOfScopeFiles`

#### Scenario: Exact paths, including a commit already on origin
- **WHEN** a job is published with a file whose name holds a space or quote character, after a rename, or because its launch trailer was already on origin
- **THEN** the changed files are the exact paths, with both the old and new path of a rename, and the out-of-scope check runs on them

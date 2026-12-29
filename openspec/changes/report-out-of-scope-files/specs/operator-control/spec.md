## ADDED Requirements

### Requirement: Status report: out-of-scope files
The status SHALL carry `outOfScope`: for each task whose latest published job recorded `outOfScopeFiles`, an entry with `taskId` and `files`, in publication order. It SHALL be empty when no task has any.

#### Scenario: Listed per task
- **WHEN** task T1 published a diff that changed `src/ui/b.ts` outside its scope `src/api/**` and task T2 published inside its scope
- **THEN** `outOfScope` is `[{ taskId: T1, files: ["src/ui/b.ts"] }]`

### Requirement: Review bundle: index entry out-of-scope files
An index entry and the task view of `review` SHALL carry `outOfScopeFiles`, the published job's recorded list, for a task whose published job has one, and SHALL omit it otherwise.

#### Scenario: Index names the files
- **WHEN** the index lists T1, whose published job recorded `src/ui/b.ts` as out of scope, and T2, whose job recorded none
- **THEN** T1's entry has `outOfScopeFiles` `["src/ui/b.ts"]` and T2's entry has no `outOfScopeFiles`

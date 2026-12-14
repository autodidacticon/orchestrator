# Issue Ownership Specification

## Purpose
Protect existing issue ownership while making the account responsible for orchestrated work visible in Linear, Jira and GitHub Issues before execution begins.

## Requirements

### Requirement: Resolve and preserve assignment identity
Import skills SHALL resolve the connected account by default or a user-specified account to a concrete Linear user id, Jira accountId, or GitHub login. They SHALL record it as `tracker.assignee`, fetch complete assignee lists, and stop if identity or ownership cannot be read. A configured identity SHALL be preserved on re-import unless the user requests a change.

#### Scenario: Connected account
- **WHEN** a user imports issues without naming a bot account
- **THEN** the skill resolves the authenticated account and records its concrete identity rather than a session-dependent alias

### Requirement: Ownership admission barrier
A tracked task with `tracker.assignee` SHALL request `assign { assignee }` before each newly admitted attempt and SHALL remain unstarted until the current request confirms sole ownership. Waiting or failed assignment SHALL create no worktree, agent, claimable launch, or in-progress effect. Legacy trackers without `assignee` SHALL retain existing execution behavior.

#### Scenario: Assignment pending
- **WHEN** a ready task requests ownership and no drainer has acknowledged
- **THEN** it stays unstarted, appears in `ownershipPending`, counts as preparing for work discovery, and prevents idle exit

#### Scenario: Verified ownership
- **WHEN** the current assignment request is acknowledged with `assigned: true` and `assignees: [target]`
- **THEN** the next admission may create its launch and in-progress effects

#### Scenario: Retry or reopen
- **WHEN** a previously launched task is retried or reopened
- **THEN** it requires a fresh assignment check before a newly admitted attempt

### Requirement: Assignment conflict and failure
An assignment conflict SHALL be acknowledged with `assigned: false`, the observed `assignees`, and a reason. The daemon SHALL block the task on that result or on exhausted tracker retries. Unblocking SHALL request ownership again. Disabling tracker sync with ownership configured SHALL block execution rather than bypass ownership.

#### Scenario: Ownership changed after import
- **WHEN** the drainer reads a different owner on an issue imported as unassigned
- **THEN** it leaves the issue unchanged, acknowledges the conflict, and the task blocks before any launch

#### Scenario: Permission failure
- **WHEN** assignment fails through the configured retry limit
- **THEN** the effect is failed, the error is visible, and no agent is started

### Requirement: Assignment acknowledgement validation
Successful assignment acknowledgements SHALL name only the requested account in `assignees`. Missing, malformed, skipped, or conflicting success results SHALL be rejected without applying the effect. Duplicate acknowledgements SHALL preserve the first result. Obsolete requests SHALL never authorize a launch.

#### Scenario: Invalid success
- **WHEN** a drainer acknowledges assignment with only a vendor id or with another account
- **THEN** the route rejects it and the task stays held

### Requirement: Vendor assignment contract
Drainers SHALL read current assignees before assigning, preserve every existing other owner, and re-read after writing. Linear SHALL set the user id, Jira the accountId, and GitHub SHALL add the requested login without replacing assignees. Already solely owned issues SHALL succeed without a write. Retry after a lost acknowledgement SHALL perform the same checks.

#### Scenario: GitHub multiple owners
- **WHEN** a GitHub issue has the target login and another login
- **THEN** it is treated as an ownership conflict and no assignment is removed or added

#### Scenario: Assignment persisted before crash
- **WHEN** assignment succeeded but the drainer crashed before acknowledging
- **THEN** the next drainer reads the target as sole owner and acknowledges without another assignment write

### Requirement: Ownership stays scoped to task pickup
The orchestrator SHALL assign only task issues and SHALL leave ownership intact on completion, cancellation, or failure. It SHALL not assign parent milestones or promise a global lock against other runs or human edits after confirmation.

#### Scenario: Parent and completed task
- **WHEN** a task is assigned and completes under a parent milestone
- **THEN** the task retains its assignee and no assignment effect is created for the parent

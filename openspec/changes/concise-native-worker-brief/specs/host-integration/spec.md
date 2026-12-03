## ADDED Requirements

### Requirement: Native Codex worker task view

A successful native Codex bootstrap SHALL return one concise, authoritative task view containing the task description and shared contract, declared scope, worker acceptance criteria, dependencies, assigned check, worktree and commit policy. The view SHALL identify source requirements and the existing Markdown brief as on-demand references. Existing brief consumers SHALL retain access to their original representations.

#### Scenario: Scoped component receives its assigned work

- **WHEN** a verified child bootstraps for a task with a declared scope and integration criteria
- **THEN** its response provides the assigned criteria and check and explains when the integration checks run
- **AND** the child can start its component using that response alone

### Requirement: Private authorization for bound Codex child lifecycle calls

After successful bootstrap, the operator MCP server SHALL authorize heartbeat, inbox, log, block and report for that launch without including the launch token or a lifecycle grant in the model's arguments or results. The grant SHALL be confined to the verified child, launch, repository and MCP transport. The existing lease, revocation and deduplication rules SHALL apply.

#### Scenario: Human answers a bound child's question

- **WHEN** a bound child opens a question and the operator answers it
- **THEN** the child receives the answer and a same-sequence retry returns the same answer
- **AND** the model transcript contains neither the lifecycle grant nor the launch bearer

#### Scenario: Another child tries to use a bound launch

- **WHEN** a different child calls a launch operation omitting its token, or the launch has been revoked
- **THEN** authorization fails and the operation makes no change

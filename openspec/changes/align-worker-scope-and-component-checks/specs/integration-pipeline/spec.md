## ADDED Requirements

### Requirement: Task-specific verification commands
The repository configuration MAY declare taskCheckCommands mapping task IDs to nonempty shell commands. The worker brief and verifier SHALL select the command for the task ID when present and otherwise use the effective repository checkCommand. The verifier SHALL resolve the command when checking starts, including when it offers a job to a remote verifier. A job with a task command SHALL be eligible to verify even if the repository default is unresolved.

#### Scenario: Independently verifiable task
- **WHEN** A has a task command and a sibling is still incomplete
- **THEN** A's submission runs the configured A command on the rebased tree and may publish if it passes

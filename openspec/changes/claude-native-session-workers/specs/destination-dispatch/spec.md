## Purpose

Deliver graph-ready launches to their selected execution destination and reconcile ownership across retries and restarts.

## ADDED Requirements

### Requirement: Claude Code session workers

The Claude Code plugin SHALL serve an explicit this-session run from a function-hook module on a host supporting native background workers and prepared working directories. The module SHALL poll and claim through its operator connection and start one native worker per granted spawn receipt. Its worker type SHALL apply the effective model and supported effort and inherit the session's permission rules. An unavailable capability SHALL require an explicit alternative.

#### Scenario: Dispatch independent and dependent workers

- **WHEN** two independent tasks are ready in an attached Claude session with capacity two
- **THEN** both workers appear in its native task list and write in their own prepared worktrees
- **AND** the module dispatches a dependent task after its prerequisites integrate without a coordinator model turn.

#### Scenario: Reconcile completion and Stop

- **WHEN** a child completes or a previous spawn has an uncertain outcome
- **THEN** the module reconciles the host identity and daemon receipt before any further spawn, consumes only its own child's report, and checks the daemon submission separately
- **AND** an unfinished child returns recoverable work and missing host usage stays unknown
- **AND** an explicit Stop prevents new workers until the operator restarts dispatch.

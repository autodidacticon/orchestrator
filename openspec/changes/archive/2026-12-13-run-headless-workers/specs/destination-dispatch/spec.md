## ADDED Requirements

### Requirement: Unattended headless execution

A terminal invocation of `run --destination headless` SHALL execute graph-ready tasks through the configured daemon subprocess adapters in their issued worktrees with the effective profile, permissions and run capacity. The run SHALL require no coordinator model or session attachment. Repeating the command SHALL resume the same graph. Daemon recovery SHALL adopt surviving subprocesses and apply the existing retry and branch retention rules to a process that exited without a report.

#### Scenario: A terminal exits after importing a graph

- **WHEN** A and B are ready at capacity two and C depends on both
- **THEN** A and B can execute concurrently after the terminal exits, C starts after both integrate, and repeating the command does not duplicate work.

#### Scenario: Restart with one surviving subprocess

- **WHEN** a daemon restarts after one subprocess died and another survived
- **THEN** it adopts the survivor, retries the lost launch subject to its attempt budget, and the lost launch's commits remain on its branch.

#### Scenario: Terminal usage during shutdown

- **WHEN** shutdown and another terminal action collect usage for the same subprocess
- **THEN** the daemon publishes the available final worker usage once and identifies ended launches with no final usage.

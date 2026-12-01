## ADDED Requirements

### Requirement: Codex spawn run skill entry point

The Codex run skill SHALL describe ordinary spawn startup, supplied graph import, monitoring and completion in its entry point. It SHALL link detailed provider setup, tracker synchronization, native workers and intervention instructions under the conditions that require them. Host documentation contract tests SHALL include the linked instructions when checking the skill.

#### Scenario: Standard supplied graph

- **WHEN** the coordinator starts a configured spawn run with a supplied repository graph
- **THEN** it can follow the entry point, import the file by path once, answer from supplied requirements, and monitor completion without loading the graph text or recovery instructions

#### Scenario: Exceptional action required

- **WHEN** the digest requires tracker synchronization or a worker has a configuration, runner or access problem
- **THEN** the entry point directs the coordinator to the applicable reference

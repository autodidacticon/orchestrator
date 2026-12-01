## ADDED Requirements

### Requirement: Live arm filesystem isolation

The live benchmark SHALL execute each single agent, coordinator, plugin and worker with the public fixture and required tools accessible and with the evaluator checkout, held reference, hidden checks and Git objects containing them outside its filesystem. Failure to establish isolation SHALL prevent live execution on the host. The evaluator SHALL grade the published commit after the arm's descendants stop.

#### Scenario: Public inputs and held paths

- **WHEN** the single agent, coordinator or spawned worker reads files in its execution environment
- **THEN** it can read the published requirements and starting sources
- **AND** it cannot open held answers, hidden checks or original Git history

#### Scenario: Backend unavailable

- **WHEN** the isolated environment cannot be created
- **THEN** the arm records an execution error and the pair cannot support a comparison

#### Scenario: Held grading

- **WHEN** an arm has stopped and its resulting main commit has been transferred
- **THEN** the evaluator grades that commit and keeps its own checks outside the candidate filesystem

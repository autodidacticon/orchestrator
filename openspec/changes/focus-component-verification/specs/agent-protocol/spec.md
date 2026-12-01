## ADDED Requirements

### Requirement: Component verification before integration
A worker brief with declared scope, milestone integration criteria and a configured check SHALL identify the owned files, effective check and submission condition before the task description. The worker SHALL be able to submit once its own criteria and check pass without inspecting an unfinished sibling or running an additional milestone suite. The brief SHALL direct a worker to investigate a failing component check or raise a shared contract conflict.

#### Scenario: Passing component with unfinished sibling
- **WHEN** the assigned component meets its requirements and passes its configured check in its own checkout
- **THEN** the worker can submit its scoped change and the full assembled-result check remains with integration

#### Scenario: Broken component submitted
- **WHEN** a worker submits a component that fails its configured check
- **THEN** verification prevents publication and retains the check failure

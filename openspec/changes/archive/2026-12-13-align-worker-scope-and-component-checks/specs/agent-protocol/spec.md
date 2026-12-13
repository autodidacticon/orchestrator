## ADDED Requirements

### Requirement: Scope and milestone criteria in the worker brief
A brief SHALL render the nonempty scope declared by its task and distinguish any integrationCriteria for the assembled milestone from the task's own acceptanceCriteria. A worker SHALL be able to explain necessary shared-file edits in its report. An absent scope SHALL leave the brief unconstrained.

#### Scenario: Independent component
- **WHEN** a task declares a scope and milestone integration criteria
- **THEN** its Markdown brief names the scoped paths and explains that the worker can submit on its own criteria while the sibling remains incomplete

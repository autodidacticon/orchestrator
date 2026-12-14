## ADDED Requirements

### Requirement: Compact spawn lifecycle

The operator MCP server SHALL provide a run tool that starts or attaches with spawn as the new-daemon default, preserves the mode already chosen, and conditionally imports a supplied graph through normal validation. It SHALL return a durable cursor and effective worker setup and profiles. Repeating run in the same session for the same daemon SHALL omit unchanged setup. Full status SHALL remain available.

#### Scenario: Fresh graph or resume

- **WHEN** a coordinator supplies a repository-relative graph file to run with no loaded graph
- **THEN** the operator imports the file and returns its disposition, setup and cursor
- **AND** a later run resumes the loaded graph without reading or submitting the file again

#### Scenario: Intervention during compact monitoring

- **WHEN** an actionable wait requests compact output and encounters a question, hold, review, stall, failure, tracker work or configuration change
- **THEN** it returns control to the coordinator with the decision and cursor and omits unrelated configuration

#### Scenario: Finished run

- **WHEN** a compact actionable wait finds the graph finished
- **THEN** its digest reports completion and the completed node IDs

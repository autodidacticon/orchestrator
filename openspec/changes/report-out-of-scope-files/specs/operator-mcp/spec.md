## ADDED Requirements

### Requirement: Wait digest: outOfScope
The wait digest SHALL carry `outOfScope`, equal to `status.outOfScope`. It SHALL be an empty list when no graph is loaded.

#### Scenario: Equal to the status list
- **WHEN** a published task has files outside its scope
- **THEN** the digest's `outOfScope` equals `status.outOfScope`

#### Scenario: Without a graph
- **WHEN** no graph is loaded
- **THEN** the digest's `outOfScope` is an empty list

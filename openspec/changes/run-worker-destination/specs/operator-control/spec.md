## ADDED Requirements

### Requirement: Destination-aware run
The CLI and operator MCP SHALL start or resume by verified repository or run identity, accepting an optional worker destination, repository-relative graph path, graph content or graph nodes. Each run SHALL retain its chosen destination, source, session owner or pool and any explicit fallback independently of model, effort, workspace access, verification and concurrency. The command SHALL return these facts and a compact graph result.

#### Scenario: New graph from an attached chat
- **WHEN** a native session starts a new run without a configured or explicit destination
- **THEN** the daemon selects this-session, binds the repository, run, host and session, and admits only that owner's native workers

#### Scenario: Standalone terminal or configured destination
- **WHEN** a terminal starts a new run
- **THEN** an explicit destination wins over runner.destination, with headless as the default when both are absent

#### Scenario: Session capability unavailable
- **WHEN** this-session is requested without a verified attachment
- **THEN** the command reports the capability and remediation before dispatch, using headless only with an explicit headless fallback

#### Scenario: Resume without a graph
- **WHEN** either entry point resumes an existing run by repository or run ID
- **THEN** it keeps the destination, imports supplied graph input only when the run lacks a graph, and leaves held launches under their existing owners

#### Scenario: Conflicting destination or another session
- **WHEN** a caller requests another destination or opens the command in another chat
- **THEN** the daemon refuses the conflict before dispatch or returns observation access to the persisted session destination

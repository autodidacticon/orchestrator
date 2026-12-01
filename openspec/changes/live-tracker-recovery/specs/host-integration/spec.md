## ADDED Requirements

### Requirement: Evaluate tracker recovery through an attempt-local connector

Both tracker recovery variants SHALL expose the seeded issue and its comments, comment creation and deletion to the installed Codex session through an attempt-local fixture MCP connector. The connector, previous operator and grader SHALL use the same comment IDs and ordered mutation journal. Live evaluation SHALL require opt-in and SHALL support a per-attempt deadline.

#### Scenario: Recover with an existing marker
- **WHEN** the previous operator created the marked comment and disconnected before acknowledgement
- **THEN** the live operator can read that comment through the fixture connector and acknowledge its existing ID, and the grader can detect even a transient duplicate

#### Scenario: Recover with a missing marker
- **WHEN** the previous operator disconnected without creating the marked comment
- **THEN** the live operator can post the comment through the connector and acknowledge its returned ID, and the grader can match the single creation to the daemon acknowledgement

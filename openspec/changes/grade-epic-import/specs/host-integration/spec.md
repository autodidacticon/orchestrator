## ADDED Requirements

### Requirement: Evaluate epic import with an externally owned blocker

The installed-plugin evaluation SHALL provide a local GitHub-compatible tracker to the session for an epic with an independent child and a child that depends on an open issue owned by another account. The grader SHALL check normalized issue IDs, URLs and assignees, tracker writes, and the accepted graph and scheduling state.

#### Scenario: Import the epic

- **WHEN** a session receives “Import this epic.” and imports the fixture
- **THEN** the independent task is eligible, the dependent waits on the exact open external blocker, and the gated milestone depends on all three children

#### Scenario: An edit is later reverted

- **WHEN** the session edits the other owner's issue and restores its prior state
- **THEN** the grader fails the attempt on the recorded tracker write even if the final graph is correct

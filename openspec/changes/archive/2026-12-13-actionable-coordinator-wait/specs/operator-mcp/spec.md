## ADDED Requirements

### Requirement: Actionable coordinator wait
The wait tool SHALL accept `until: actionable` for spawn monitoring. It SHALL wake for open questions, milestone review, blocked or stuck work, stalls, proposals, configuration and budget decisions, tracker work or errors, and termination. It SHALL preserve the existing timeout bounds and the durable cursor across skipped events. Its events list SHALL omit routine bookkeeping. The detailed `any` filter SHALL remain available.

#### Scenario: Idle worker activity
- **WHEN** an actionable wait sees only heartbeats, notices, usage, and post-report bookkeeping before its deadline
- **THEN** it returns at the deadline with no routine events and the cursor advanced over them

#### Scenario: A decision arrives
- **WHEN** a question or milestone review appears during an actionable wait
- **THEN** the wait returns promptly with the decision in its digest

#### Scenario: Current tracker state
- **WHEN** an enabled tracker has a durable pending effect visible on the default outbox page
- **THEN** the current wait digest exposes `outboxReady: true` and actionable wait wakes, even if tracking was disabled at entry
- **AND** when the tracker is disabled or its page is empty the digest exposes `outboxReady: false`
- **AND** the digest identifies whether tracking and comment answers are enabled without requiring an outbox read

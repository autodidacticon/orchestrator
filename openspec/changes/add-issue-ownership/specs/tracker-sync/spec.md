## MODIFIED Requirements

### Requirement: Durable outbox
The daemon SHALL keep tracker-bound effects in a durable `outbox` table with `id`, `sourceSeq`, `taskId`, `kind`, `payload`, `status` of `pending`, `applied`, or `failed`, `attempts`, `result`, `error`, `createdAt`, and `appliedAt`. Effects SHALL commit with their source event and use its sequence number as `sourceSeq`: state/comment effects with the mirrored daemon transition, assignment effects with `tracker.assignmentRequested`.

#### Scenario: Effect commits with its transition
- **WHEN** A becomes `running` and the policy yields a `setState` effect
- **THEN** the outbox row and the transition event are committed in one transaction and the row's `sourceSeq` equals the event's `seq`

#### Scenario: Re-derivation is idempotent
- **WHEN** derivation runs twice for the same source event, issue, and kind
- **THEN** the outbox holds one row for that key

## ADDED Requirements

### Requirement: Assignment effects
The outbox SHALL support vendor-agnostic `assign` effects carrying the task issue identity, optional URL, and a concrete `assignee`. Assignment SHALL be requested before launch and require verified ownership acknowledgement as specified by issue-ownership.

#### Scenario: Assignment requested
- **WHEN** an ownership-enabled task is selected for admission
- **THEN** its assignment effect commits with the assignment request event before any launch or in-progress state effect

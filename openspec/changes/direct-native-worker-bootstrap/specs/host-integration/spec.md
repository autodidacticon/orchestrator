## ADDED Requirements

### Requirement: Direct native worker startup

The Codex work skill SHALL provide a callable, launch-specific bootstrap invocation and sufficient lifecycle arguments for ordinary submission, progress and inbox checks. It SHALL direct the child to request additional schemas individually when required.

#### Scenario: Fresh child starts work

- **WHEN** the coordinator starts a child for a ready batch entry
- **THEN** the child's first tool action invokes bootstrap with that entry's repository, launch identifier and private reference
- **AND** the child retries a pending binding in the current turn and stops on denial or revocation

#### Scenario: Bound child submits or needs assistance

- **WHEN** a bound child must record progress, check notices or submit its work
- **THEN** its instructions identify the applicable call and ordinary arguments without a tool catalog lookup
- **AND** it can discover the blocking operation when a human decision or access is required

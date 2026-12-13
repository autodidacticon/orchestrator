## Purpose

Give a benchmark runner one fixed coding milestone to hand, unchanged, to an orchestrated arm and a single-agent arm, and a separately held acceptance command that judges both without either arm seeing the answers.

## ADDED Requirements

### Requirement: Ledger component submissions
The orchestrated ledger graph SHALL assign each worker its own component requirement and component check. The milestone SHALL retain the round-trip requirement. Both arms SHALL be graded on their assembled result using the same pristine public tests and held checks.

#### Scenario: Both submission orders
- **WHEN** reference workers submit disjoint files from the same starting commit in either order
- **THEN** both components publish in one launch each without conflict retries, and the final commit passes all twelve held checks

#### Scenario: Interface mismatch
- **WHEN** both components satisfy their public tests but disagree on the escaping contract
- **THEN** the held round-trip checks fail the assembled result

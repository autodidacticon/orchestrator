## ADDED Requirements

### Requirement: Native worker granularity preview

At authoring time the operator SHALL be able to compare grouped and split delivery of independent components sharing a contract. The preview SHALL identify the checks in each plan, its assumptions and the expected critical-path effect. It SHALL operate before submission and preserve explicit graph imports, tracker identities, ownership and dependency edges. Numerical estimates supplied by the author SHALL be distinguished from measured delivery times.

#### Scenario: Short components share a contract

- **WHEN** an author previews small, independent components with the same contract and verification boundary
- **THEN** the preview recommends a single worker and shows each component check in both alternatives along with the native worker startup evidence

#### Scenario: Concurrent work shortens the path to the join

- **WHEN** substantial independent branches with disjoint scopes can be staffed concurrently
- **THEN** the preview favors splitting and identifies the longest branch as the ideal joined duration before overhead

#### Scenario: An explicit graph is submitted

- **WHEN** an operator submits a graph or imports tracker issues
- **THEN** the scheduling and verification paths consume its declared tasks and dependencies irrespective of the authoring recommendation

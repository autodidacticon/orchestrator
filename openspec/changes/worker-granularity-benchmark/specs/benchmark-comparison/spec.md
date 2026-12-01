## ADDED Requirements

### Requirement: Matched worker granularity benchmark

An opt-in comparison SHALL run one single-agent reference and two orchestrated variants per repeat. Both variants SHALL use the same installed coordinator, model, effort, fixture, verification contracts, grader, 3M-token limit and 25-minute deadline. The grouped graph SHALL assign both components to one task and the split graph SHALL assign each component to one task.

#### Scenario: Compare metered deliveries

- **WHEN** both variants publish every task, pass assembled acceptance and have complete terminal coordinator and worker accounting
- **THEN** the comparison reports per-launch and aggregate token counts, elapsed times, retries, acceptance and the paired worker-token and latency differences

#### Scenario: Incomplete delivery

- **WHEN** either variant lacks complete usage or verified delivery
- **THEN** the comparison preserves the arm evidence and excludes that repeat from the paired differences

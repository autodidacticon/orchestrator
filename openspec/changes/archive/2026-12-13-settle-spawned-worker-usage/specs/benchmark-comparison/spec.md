## ADDED Requirements

### Requirement: Spawned benchmark worker settlement

After delivery completion, the isolated benchmark SHALL keep its daemon and spawned workers running until every launch is terminal or the original arm budget or deadline stops execution. It SHALL charge each launch ID once from the durable store, including retries and superseded attempts. A launch lacking trustworthy final usage SHALL make the pair ineligible with its reason.

#### Scenario: Worker records arrive after graph completion

- **WHEN** two workers report and the graph finishes before either child emits its terminal usage
- **THEN** the daemon can record both children before teardown, and repeated summaries include each launch once.

#### Scenario: Settlement reaches the limit

- **WHEN** a newly settled worker makes the aggregate exceed its budget
- **THEN** the arm records exhaustion and the overshoot, and the summary excludes the pair.

## ADDED Requirements

### Requirement: Dependency proposals
A `prerequisite` report SHALL create a pending proposal of kind `dependency` carrying the task, the prerequisite, the launch and the reason. Accepting it SHALL add the prerequisite to the task's dependencies, reload the graph, and return the task to `unstarted` with its carry; rejecting it SHALL leave the task blocked.

#### Scenario: Accept adds the edge and unblocks
- **WHEN** the operator accepts the proposal that T1 waits on T2
- **THEN** T1's dependencies are `[T2]`, T1 is `unstarted` and not ready, and a second accept answers `duplicate`

#### Scenario: Outside issue
- **WHEN** the operator accepts a proposal naming outside issue GH-9
- **THEN** the graph gains an open external node GH-9 that T1 depends on, and T1 stays unready until it is marked done

#### Scenario: Reject
- **WHEN** the operator rejects the proposal
- **THEN** T1 stays blocked and the graph is unchanged

#### Scenario: Accept needs a blocked task and an accepted reload
- **WHEN** the task is no longer blocked on a prerequisite, or the graph reload is refused
- **THEN** accepting answers 409 and changes nothing

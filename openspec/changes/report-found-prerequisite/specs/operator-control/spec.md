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

#### Scenario: Stale or conflicting proposal
- **WHEN** the task was unblocked and blocked again by a newer proposal, or an outside issue names an existing node, or the graph file changed so the reload would be refused
- **THEN** accepting answers 409, the graph file and the proposal are unchanged

#### Scenario: Accepted edge survives a tracker import
- **WHEN** a tracker import replaces the graph without the accepted edge
- **THEN** the edge, and the external node for an outside issue, are carried into the new graph

#### Scenario: No ticket for a dependency proposal
- **WHEN** a host skill or tool description handles a dependency proposal
- **THEN** it accepts or rejects it by proposal id and creates no tracker issue

#### Scenario: Competing decisions are fenced
- **WHEN** a reject, a graph import, a manual unblock or a cancel arrives while a dependency is being applied
- **THEN** the competing call is refused, and the one decision applies: the candidate graph was validated before it was written, so the scheduler never sees a refused dependency

#### Scenario: Outside issue identity
- **WHEN** an existing node's `issue` names a different issue than the one accepted, or an import gives the accepted node's id to another node
- **THEN** accepting or importing answers 409 and nothing is written

#### Scenario: Accepted outside issues ride the regular tracker refresh
- **WHEN** a tracker refresh is due and an operator accepted an outside issue as a task's prerequisite
- **THEN** the refresh facts list each accepted blocker as `trackerAcceptedBlockers` with its task, issue ref and node id, the host reads those issues with the rest of the refresh, and a closed issue releases its task through the ordinary import

#### Scenario: Refused candidate leaves no trace in the graph source
- **WHEN** a dependency candidate was written and its reload was refused, and the previous document is put back
- **THEN** the standing rejection is the one before the write, and a later valid write is evaluated, not skipped as already judged

#### Scenario: The dependency and its approval land in one step
- **WHEN** an operator accepts a dependency
- **THEN** the adopted graph snapshot, the graph import event, the proposal's approval and the task's release commit in one transaction, so no graph reader, scheduler or restarted daemon sees the dependency while its proposal is pending, and a refused candidate records no import event

#### Scenario: An interrupted accept is finished before any other graph write
- **WHEN** the daemon stopped, or the adoption failed, after the accept wrote its candidate and before the candidate was adopted
- **THEN** the active graph shows no dependency, the next load of that candidate adopts it together with the approval, and a second dependency accept, a follow-up accept, a graph import or a reject first finishes that accept, so two candidates are never published together and a reject finds the proposal already accepted

#### Scenario: An imported edge is not an approval
- **WHEN** an ordinary graph import or tracker import adds the proposed edge while the task is blocked on the proposal
- **THEN** the proposal stays pending and the task stays blocked until the operator accepts or rejects it

#### Scenario: A task that moved on retires an interrupted accept
- **WHEN** an accept was interrupted before its candidate was adopted and the task is then cancelled, answered or unblocked
- **THEN** a load refuses the abandoned candidate, including a read of it that was already in flight when the accept was retired, so neither a tick nor a restart installs it, and the next graph write takes it back out of the graph input, retires the record, and leaves the proposal open to a stale accept answer or a reject

#### Scenario: A replaced input retires an interrupted accept
- **WHEN** an accept was interrupted and a replacement graph then took its candidate away
- **THEN** the record is retired and the proposal can be rejected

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

#### Scenario: The approval is committed to the active graph and never written to the graph input
- **WHEN** an operator accepts a dependency
- **THEN** the adopted graph snapshot, the graph import event, the proposal's approval with its node id and the task's release commit in one transaction, the graph file or stored graph input is not changed, and no graph reader, scheduler or restarted daemon sees the dependency while its proposal is pending

#### Scenario: Every load derives the effective graph from accepted proposals
- **WHEN** the graph input is read again, after an edit, a tracker import, a delayed read of older bytes, or a restart
- **THEN** the accepted dependencies are overlaid on that input, so an edit made after the approval is kept together with the approved edge, and an edge that is only in the input is not an approval

#### Scenario: A refused or failed accept commits nothing
- **WHEN** the candidate graph would be refused, or the decision or release fails inside the transaction
- **THEN** the active graph, the graph input, the proposal and the task are unchanged, no import event is recorded, and the accept can be tried again

#### Scenario: An imported edge is not an approval
- **WHEN** an ordinary graph import or tracker import adds the proposed edge while the task is blocked on the proposal
- **THEN** the proposal stays pending and the task stays blocked until the operator accepts or rejects it


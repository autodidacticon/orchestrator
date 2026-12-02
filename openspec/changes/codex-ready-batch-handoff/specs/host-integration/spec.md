## ADDED Requirements

### Requirement: Codex ready batch delivery capability

The adapter SHALL distinguish delivery to an outstanding parent tool invocation from starting a new parent turn. It SHALL advertise automatic between-turn delivery only on a verified host/plugin combination. On the measured Desktop host it SHALL disclose the outstanding model wait and support explicit same-chat resume after timeout, turn completion or unload.

#### Scenario: Active parent receives a dependent batch
- **WHEN** an active parent is waiting and eligible work becomes durable
- **THEN** the handoff can return the nonempty batch to that invocation and the parent can invoke the native spawn action for each admitted launch

#### Scenario: Parent is idle or disconnected
- **WHEN** work becomes eligible with no parent invocation outstanding
- **THEN** the adapter preserves the pending work for explicit resume without assuming a completion notification starts inference, and requires no periodic parent model polls during the gap

### Requirement: Codex batch resume reconciles durable eligibility

The adapter SHALL scope the acknowledged cursor to the run and initiating session and recheck current eligibility on attach, subscribe and resume. Advancing the feed cursor SHALL NOT consume available work. Timeout and disconnect SHALL preserve the acknowledged position or trigger full reconciliation. On retry the adapter SHALL revalidate eligibility, reuse the claim identity and reconcile child bindings before another native spawn.

#### Scenario: Publication crosses the final empty check
- **WHEN** dependency publication races with the wait deadline or disconnect
- **THEN** either the original call delivers the batch or a resumed call using the prior cursor can deliver it without an unrelated event or second accepted claim

#### Scenario: Desktop returns a task handle
- **WHEN** a native spawn returns a task path without the child UUID
- **THEN** the adapter obtains the child's runtime thread identity and confirms its binding before allowing edits or submission; a task name, fork or independent thread cannot establish this binding

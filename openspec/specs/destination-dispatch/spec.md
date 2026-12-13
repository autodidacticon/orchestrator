# Destination Dispatch Specification

## Purpose
Deliver graph-ready launches to their selected execution destination and reconcile ownership across retries and restarts.

## Requirements

### Requirement: Destination ready feed

The daemon SHALL gate dispatch on graph readiness, holds, approvals, budgets and run and destination capacity. Worker-authenticated POST /v1/dispatch/ready SHALL accept the selected consumer's capacity and inventory and return eligible offers with replayable cursors and private ticket ids. The daemon MUST exclude tickets and credentials from operator notifications and status.

#### Scenario: Replay a ready wave

- **WHEN** a consumer repeats its last read after a lost response
- **THEN** it receives the same identities for still-eligible offers and can use the existing claim path to obtain the private handoff.

#### Scenario: Settle cost while another worker runs

- **WHEN** task A settles usage at the cost ceiling while B works and C depends on both
- **THEN** B can submit and finish verification, and C receives an offer only after an explicit budget override.

#### Scenario: Shrink the destination

- **WHEN** running work exhausts a newly reduced capacity
- **THEN** active claims can settle, and no new claim is granted until a slot opens.

### Requirement: Destination spawn receipts

A ticket claim SHALL name the offer and its private receipt. A destination SHALL persist its claim and spawn intent before starting a worker. The daemon SHALL return spawn permission once for a live launch and require reconciliation of an uncertain spawn before any further execution. Restart and cancellation SHALL retain enough state to fence stale handoffs and preserve recoverable work. Lease-only renewal SHALL leave progress unchanged.

#### Scenario: Lose a spawn acknowledgement

- **WHEN** a consumer repeats begin after its first begin committed
- **THEN** the daemon returns reconcile for an uncertain worker or observe for a confirmed worker. An identical confirmation is idempotent and a conflicting confirmation fails.

#### Scenario: Recover a partially spawned daemon worker

- **WHEN** a selected run restarts with a launching row and no recorded pid
- **THEN** the daemon resolves the prior process by launch identity, preserves tracked work and admits a new launch through the current graph and capacity rules.

#### Scenario: Respect execution profiles

- **WHEN** a consumer advertises an incompatible inventory or a task vetoes translation
- **THEN** the daemon holds incompatible work without spending an attempt or substituting a different model. Negotiated session and pool work uses the run's explicit equivalence rules and exact headless and legacy mixed work retains its requested profile.

### Requirement: Unattended headless execution

A terminal invocation of `run --destination headless` SHALL execute graph-ready tasks through the configured daemon subprocess adapters in their issued worktrees with the effective profile, permissions and run capacity. The run SHALL require no coordinator model or session attachment. Repeating the command SHALL resume the same graph. Daemon recovery SHALL adopt surviving subprocesses and apply the existing retry and branch retention rules to a process that exited without a report.

#### Scenario: A terminal exits after importing a graph

- **WHEN** A and B are ready at capacity two and C depends on both
- **THEN** A and B can execute concurrently after the terminal exits, C starts after both integrate, and repeating the command does not duplicate work.

#### Scenario: Restart with one surviving subprocess

- **WHEN** a daemon restarts after one subprocess died and another survived
- **THEN** it adopts the survivor, retries the lost launch subject to its attempt budget, and the lost launch's commits remain on its branch.

#### Scenario: Terminal usage during shutdown

- **WHEN** shutdown and another terminal action collect usage for the same subprocess
- **THEN** the daemon publishes the available final worker usage once and identifies ended launches with no final usage.

### Requirement: Remote pool admission and private ownership

A run selecting `remote-pool` SHALL require remote workspace access, a configured publication origin or existing repository origin, integration pushing, an advertised HTTP(S) API URL, agent commits and no prepare command. It SHALL use the configured verifier placement. The daemon SHALL keep parked work eligible and visible to autoscaling after the initiating client exits.

#### Scenario: Scale from an empty pool

- **WHEN** the initiating client exits and a ready task has no compatible pool worker
- **THEN** status explains that the task awaits a compatible worker and the remote demand gauge is positive
- **AND** a compatible replica can subsequently claim, publish and report from its own clone

### Requirement: Pool lease ownership and accounting

Exact claim replay SHALL require the original private receipt and credential. Release and usage SHALL require the worker credential and the token of the affected launch.

#### Scenario: Terminated worker and replacement

- **WHEN** a worker hands back its launch during termination and a replacement claims the task
- **THEN** pushed work preserved by the lease protocol is available to the replacement
- **AND** each launch owns its own usage, with an explicit unavailable reason when no final usage is reported

#### Scenario: Pool ownership and secrets

- **WHEN** a pool member attempts to repeat another member’s exact claim with a different receipt
- **THEN** the daemon withholds both the assignment credential and worker-origin access
- **AND** the owning replica receives a brief scoped to its own launch without daemon-local workspace paths

### Requirement: Claude Code session workers

The Claude Code plugin SHALL serve an explicit this-session run from a function-hook module on a host supporting native background workers and prepared working directories. The module SHALL poll and claim through its operator connection and start one native worker per granted spawn receipt. Its worker type SHALL apply the effective model and supported effort and inherit the session's permission rules. An unavailable capability SHALL require an explicit alternative.

#### Scenario: Dispatch independent and dependent workers

- **WHEN** two independent tasks are ready in an attached Claude session with capacity two
- **THEN** both workers appear in its native task list and write in their own prepared worktrees
- **AND** the module dispatches a dependent task after its prerequisites integrate without a coordinator model turn.

#### Scenario: Reconcile completion and Stop

- **WHEN** a child completes or a previous spawn has an uncertain outcome
- **THEN** the module reconciles the host identity and daemon receipt before any further spawn, consumes only its own child's report, and checks the daemon submission separately
- **AND** an unfinished child returns recoverable work and missing host usage stays unknown
- **AND** an explicit Stop prevents new workers until the operator restarts dispatch.

### Requirement: Legacy routing on destination selection

The daemon SHALL retain the eligibility, parking timestamps and leases of existing legacy launches when a client resumes the run. It SHALL map spawn to headless and remote pull to remote-pool, preserve the claim window and headless fallback of mixed, and ask for a destination when a new local pull run has no explicit consumer choice. Existing local pull runs SHALL remain open to their existing consumers. Contradictory fields SHALL be refused before routing or graph mutation.

#### Scenario: Adoption during the mixed fallback pass

- **WHEN** a worker claims a parked launch while the daemon is preparing a different expired mixed launch and a client resumes the run
- **THEN** the claimed launch keeps its worker, credentials and worktree, and the daemon spawns only the launch it reserved

#### Scenario: Repeated selection after restart

- **WHEN** the same run is reopened and its legacy routing adopted twice
- **THEN** both calls preserve the original worker eligibility and held launches

#### Scenario: Daemon lacks the destination route

- **WHEN** a new run client contacts an older daemon without the run route
- **THEN** it reports the version incompatibility and advises upgrading while existing workers may continue

## Purpose

Deliver graph-ready launches to their selected execution destination and reconcile ownership across retries and restarts.

## ADDED Requirements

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

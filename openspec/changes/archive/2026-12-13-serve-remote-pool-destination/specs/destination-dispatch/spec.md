## ADDED Requirements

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

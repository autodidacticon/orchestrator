## ADDED Requirements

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

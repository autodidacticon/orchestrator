## MODIFIED Requirements

### Requirement: Start mode default for a codex run
When the runner kind for the start is `codex`, `start` SHALL pass `--default-mode spawn` instead of `--default-mode pull`, unless native work is explicitly requested through a mode argument. When the codex default applied, the result SHALL carry a `modeNote` saying so.

#### Scenario: No note when the mode is given
- **WHEN** `start` is called with `runnerKind: "codex"` and `mode: "spawn"` in a repository with no run directory
- **THEN** the daemon is spawned with `--mode spawn`, the codex default does not apply, and the result carries no `modeNote`

## ADDED Requirements

### Requirement: Native Codex attachment handshake
The operator SHALL expose `attach_session` taking a Codex thread ID. It SHALL bind that identity immutably to its server and verify the daemon echoes the identity and `nativeWorkers: 1`. Missing or incompatible support SHALL fail before a native claim. Other tools SHALL retain legacy attachment behavior.

#### Scenario: Old daemon
- **WHEN** registration returns no native capability
- **THEN** native setup fails with an upgrade instruction and no launch is claimed

### Requirement: Native Codex claims and renewal
`claim` SHALL accept `native: true` only for an identified coordinator, local access and the codex runner. The server SHALL renew each native lease at its returned interval without recording progress. Terminal or revoked claims and transport close SHALL stop renewal. Token-scoped worker tools SHALL still handle progress, notices, questions and submission.

#### Scenario: Long command or human wait
- **WHEN** a native worker is executing a command or waiting for an answer
- **THEN** its operator server renews its lease without changing last progress or overriding the daemon's silence limits

### Requirement: Native child mapping and usage tools
The operator SHALL expose `launch_bind_child` and `launch_usage`. Both SHALL enforce coordinator ownership. Usage SHALL read only the bound child's local runtime history, verify direct parent and child identity, require a completed single turn, deduplicate response IDs, separate reasoning from output for existing pricing, and submit once through the existing usage route. Missing, unfinished or incompatible history SHALL return a reason without recording zero or partial counts.

#### Scenario: Completed child accounted once
- **WHEN** completed runtime records contain duplicate copies of a response and collection is retried
- **THEN** tokens count each response once and the daemon records usage once with existing pricing

#### Scenario: Unsupported history
- **WHEN** history is absent, incomplete, reused or belongs to another parent
- **THEN** collection returns pending or unmetered and records no usage

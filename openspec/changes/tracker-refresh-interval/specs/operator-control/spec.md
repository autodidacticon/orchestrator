## MODIFIED Requirements

### Requirement: Operator interface: operations
The operations SHALL be `status`, `answer`, `cancel` with optional release, `reopen` with optional cascade, `unblock`, `accept`, `reject`, `pause`, `resume` with optional budget override, `logs`, `events`, `review`, `import`, `shutdown`, `start` with optional mode and configuration arguments, `stop`, `runs`, `outbox`, `ack`, `tracker-refreshed`, `nudge`, `proposals`, `accept_proposal`, `reject_proposal`, `claim`, `release`, `mode`, and `config` to show and set the configuration.


#### Scenario: The operator MCP server lists the operations
- **WHEN** the operator MCP server is listed over stdio
- **THEN** its tools include `status`, `answer`, `cancel`, `reopen`, `unblock`, `accept`, `reject`, `pause`, `resume`, `logs`, `review`, `stop`, `runs`, `outbox`, `ack`, `nudge`, `proposals`, `accept_proposal`, `reject_proposal`, `claim`, `release` and `configure`

#### Scenario: The CLI reaches the operation routes
- **WHEN** `orchestrator-ctl` runs `pause`, `resume --override-budget`, `nudge`, `answer`, `reject --note`, `unblock`, `cancel --release` and `logs` against the daemon URL
- **THEN** each command is answered by its route and the event log holds `operator.pause`, `operator.resume`, `operator.nudge`, `operator.answer`, `operator.reject`, `operator.unblock` and `operator.cancel`
- **AND** an unknown command is refused with "unknown command"

#### Scenario: The CLI reports a refresh with nothing newer
- **WHEN** `orchestrator-ctl tracker-refreshed` runs against a run with a recorded tracker, which calls `POST /v1/tracker/refreshed`
- **THEN** the daemon answers `ok: true` and the digest stops reporting `trackerRefreshDue`, and `--failed` restarts the interval without moving the read time

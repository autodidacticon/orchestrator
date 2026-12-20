## ADDED Requirements

### Requirement: Shim readiness announcement
After responding to MCP `initialize`, `orchestrator-mcp-shim` SHALL asynchronously send `POST /v1/launches/:id/ready` with the launch bearer token without delaying the stdio handshake. The daemon SHALL authenticate the launch token (`401` when invalid or ended), store `shimReadyAt` idempotently on the durable `Launch` row under both `local` and `remote` access, and SHALL NOT treat the announcement as progress or a lease renewal.

#### Scenario: Announcement persists across restart without resetting stuck timers
- **WHEN** a live launch's shim completes MCP `initialize` and posts `POST /v1/launches/:id/ready`, and the daemon restarts
- **THEN** the response is `200`, `shimReadyAt` remains on the reloaded `Launch` row, `progressAt`, `lastSignal`, and `stuckSince` are unchanged, and a repeated `POST /v1/launches/:id/ready` returns `200` with `recorded: false`

#### Scenario: Stale or wrong token rejected
- **WHEN** `POST /v1/launches/:id/ready` is called with another launch's token or after the launch has been revoked or ended
- **THEN** the response is `401` and `shimReadyAt` is not modified

#### Scenario: Announcement works under remote access
- **WHEN** `orchestrator-mcp-shim` starts with `ORCH_ACCESS=remote` and completes MCP `initialize`
- **THEN** `POST /v1/launches/:id/ready` succeeds with `200` and records `shimReadyAt` on the remote launch

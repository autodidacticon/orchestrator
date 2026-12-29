## ADDED Requirements

### Requirement: Tracker refreshed tool
The server SHALL expose `tracker_refreshed`, taking an optional `failed` flag and an optional `observed` map of issue identity to its observed fields and forwarding to the daemon's `POST /v1/tracker/refreshed` route, returning its response (`unchanged` and `changed`) as a single JSON text block.

#### Scenario: Observations are forwarded
- **WHEN** a client calls `tracker_refreshed` with `observed`
- **THEN** the daemon's answer, with `unchanged`, is returned as one JSON text block

### Requirement: Digest carries the refresh facts
The `wait` digest SHALL carry `trackerRefreshDue`, `trackerReadAt` and `trackerImport` while a refresh is due and `trackerRefreshMs` while the interval is on, and the compact actionable digest SHALL keep them.

#### Scenario: Tool list includes the refresh tool
- **WHEN** a client lists tools
- **THEN** `tracker_refreshed` is present alongside `outbox` and `ack`

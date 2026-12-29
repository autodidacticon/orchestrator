## ADDED Requirements

### Requirement: Tracker refreshed tool
The server SHALL expose `tracker_refreshed`, taking an optional `failed` flag and an optional `observed` map and forwarding to the daemon's `POST /v1/tracker/refreshed` route, returning its response as a single JSON text block. The `wait` digest SHALL carry `trackerRefreshDue`, `trackerReadAt` and `trackerImport` while a refresh is due and `trackerRefreshMs` while the interval is on, and the compact actionable digest SHALL keep them.

#### Scenario: Tool list includes the refresh tool
- **WHEN** a client lists tools
- **THEN** `tracker_refreshed` is present alongside `outbox` and `ack`

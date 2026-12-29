## ADDED Requirements

### Requirement: Tracker refreshed tool
The server SHALL expose `tracker_refreshed`, taking no arguments and forwarding to the daemon's `POST /v1/tracker/refreshed` route, returning its response as a single JSON text block. The `wait` digest SHALL carry `trackerRefreshDue` and `trackerReadAt` while a refresh is due, and the compact actionable digest SHALL keep both.

#### Scenario: Tool list includes the refresh tool
- **WHEN** a client lists tools
- **THEN** `tracker_refreshed` is present alongside `outbox` and `ack`

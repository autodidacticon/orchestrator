## ADDED Requirements

### Requirement: Tracker refresh on an interval
`tracker.refreshMs` SHALL default to 0, and while it is 0 the wait digest SHALL never report a refresh as due. With it above 0 and a tracker recorded, the digest SHALL carry `trackerRefreshDue: true` and `trackerReadAt` (milliseconds) once that long has passed on the daemon's clock since the last tracker read, and an actionable wait SHALL wake then. The daemon SHALL NOT contact a tracker.

#### Scenario: Off by default
- **WHEN** `tracker.refreshMs` is 0 and the tracker was read long ago
- **THEN** the digest has no `trackerRefreshDue`

#### Scenario: Due after the interval
- **WHEN** `tracker.refreshMs` is 60000 and 60000 ms have passed since the tracker was read
- **THEN** the digest has `trackerRefreshDue: true` and the read time, and one millisecond earlier it has neither

### Requirement: The last tracker read
The last tracker read SHALL be the latest of the tracker's recording time, the latest `PUT /v1/graph` that named the tracker (accepted or refused), and the latest `POST /v1/tracker/refreshed`. That route SHALL answer 409 when no tracker is recorded.

#### Scenario: Nothing changed
- **WHEN** a session calls `POST /v1/tracker/refreshed` while a refresh is due
- **THEN** the digest stops reporting it, no import is recorded, and it is due again one interval later

#### Scenario: Closed blocker releases its dependents
- **WHEN** a run is stalled on an open external blocker and an import marks the blocker done
- **THEN** the reload is compatible, the stall ends, the dependents become ready, and the interval restarts

#### Scenario: Refused reload restarts the interval and names its codes
- **WHEN** an import adds a dependency to a started task
- **THEN** the answer has `accepted: false` and `reasonCodes: ["depsChangedStarted"]`, the graph revision is unchanged, and the digest does not report a refresh as due

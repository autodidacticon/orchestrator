## ADDED Requirements

### Requirement: Tracker refresh on an interval
`tracker.refreshMs` SHALL default to 0, and while it is 0 the wait digest SHALL never report a refresh as due. With it above 0 and a tracker recorded with an `importRoot`, the digest SHALL carry `trackerRefreshDue: true` and `trackerReadAt` (milliseconds) once that long has passed on the daemon's clock since the last tracker read, and an actionable wait SHALL wake then. The daemon SHALL NOT contact a tracker.

#### Scenario: Off by default
- **WHEN** `tracker.refreshMs` is 0 and the tracker was read long ago
- **THEN** the digest has no `trackerRefreshDue`

#### Scenario: Due after the interval
- **WHEN** `tracker.refreshMs` is 60000 and 60000 ms have passed since the tracker was read
- **THEN** the digest has `trackerRefreshDue: true` and the read time, and one millisecond earlier it has neither

#### Scenario: A held wait wakes without an event
- **WHEN** an actionable wait is held at the current cursor and the interval passes
- **THEN** it returns with no events and the digest reports the refresh as due

### Requirement: The last tracker read
The read time sets only the cadence. It SHALL be the latest of the tracker's recording time, set by a `PUT /v1/graph` that names the tracker once the graph was read, and the latest `POST /v1/tracker/refreshed` answering `unchanged: true`. A changed answer leaves the refresh due and `failed: true` restarts the interval only. That route SHALL answer 409 with no tracker recorded and 400 for malformed `observed`.

#### Scenario: Nothing changed
- **WHEN** a session calls `POST /v1/tracker/refreshed` while a refresh is due
- **THEN** the digest stops reporting it, no import is recorded, and it is due again one interval later

#### Scenario: Closed blocker releases its dependents
- **WHEN** a run is stalled on an open external blocker and an import marks the blocker done
- **THEN** the reload is compatible, the stall ends, the dependents become ready, and the interval restarts

#### Scenario: Refused reload restarts the interval and names its codes
- **WHEN** an import adds a dependency to a started task
- **THEN** the answer has `accepted: false` and `reasonCodes: ["depsChangedStarted"]`, the graph revision is unchanged, and the digest does not report a refresh as due

### Requirement: A failed refresh restarts the interval only
`POST /v1/tracker/refreshed` with `failed: true` SHALL restart the interval and leave the read time unchanged.

#### Scenario: A failed read restarts the interval only
- **WHEN** a session calls `POST /v1/tracker/refreshed` with `failed: true` while a refresh is due
- **THEN** the digest stops reporting it, `trackerReadAt` is unchanged, and it is due again one interval later

### Requirement: The refresh imports with the original recipe
The recorded tracker SHALL carry `importRoot`, `importOptions` and `observed`, a signature of each issue's observed fields at the last complete read. A `PUT /v1/graph` SHALL keep an `observed` it is given only after the graph write completes.

#### Scenario: Recorded observations
- **WHEN** an import carries `observed`
- **THEN** the recorded tracker keeps its signatures once the graph write completes

### Requirement: The refreshed route compares observations
`POST /v1/tracker/refreshed` SHALL compare the observations it is given with the recorded ones and answer `unchanged`, with `changed` listing the differing identities; it SHALL restart the interval only when nothing differs. A failed import SHALL restore the whole previous record. The digest SHALL report `trackerRefreshMs` while the interval is on, and `trackerImport`, the recorded tracker, while a refresh is due.

#### Scenario: The refresh imports with the original recipe
- **WHEN** the run was imported with root `ENG-1` and options, and a refresh is due
- **THEN** the digest's `trackerImport` carries that `importRoot` and those `importOptions`

#### Scenario: A failed graph write keeps the old checkpoint
- **WHEN** an import with new `observed` values fails to write the graph, or the written graph cannot be read
- **THEN** the recorded tracker, `observed` and `trackerReadAt` keep their previous values (none after a failed first import) and the interval restarts

#### Scenario: No root to import again
- **WHEN** the recorded tracker has no `importRoot`
- **THEN** the digest has neither `trackerRefreshMs` nor `trackerRefreshDue`

#### Scenario: The daemon compares observations
- **WHEN** a session calls `POST /v1/tracker/refreshed` with `observed` that differs in a description, title, label, assignee or blocker, or in an identity
- **THEN** the answer has `unchanged: false` and `changed` names it, and the read time does not move
- **AND** with equal observations, in any array order, the answer has `unchanged: true` and the interval restarts
- **AND** a `failed: true` call leaves `observed` unchanged

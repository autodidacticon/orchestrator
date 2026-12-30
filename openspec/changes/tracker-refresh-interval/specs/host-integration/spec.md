## ADDED Requirements

### Requirement: Run skill looks up every issue of the run
When the digest has `trackerRefreshDue`, the run skill of every host SHALL read one compact list, by the tracker's own identities, of every recorded identity (outside blockers included) and the root's children, following every page and cursor. It SHALL NOT hash or compare. With no `trackerRefreshDue` it SHALL make no tracker read for this purpose.

#### Scenario: Not due
- **WHEN** the digest has no `trackerRefreshDue`
- **THEN** the skill makes no tracker read for the refresh

### Requirement: Run skill sends observations
The skill SHALL send each issue's observation (last-updated value, state, revision, title, description, parent, priority, blockers, labels, assignees, or `absent: true` for an issue the tracker confirms gone) to `tracker_refreshed`.

#### Scenario: Observation without a hash
- **WHEN** a refresh is due
- **THEN** the call carries each issue's fields and no digest computed by the skill

#### Scenario: Nothing newer
- **WHEN** a refresh is due and the daemon answers `unchanged: true` to the observations
- **THEN** the skill made one list call and one `tracker_refreshed` call, and no `import_issues` call or second read

#### Scenario: First refresh after import
- **WHEN** the import skill passed `tracker.observed` from its reads and nothing changed
- **THEN** the first refresh imports nothing

### Requirement: Run skill imports with the original recipe
When `tracker_refreshed` answers `unchanged: false`, the run skill SHALL read the root after the list call and call `import_issues` with the digest's `trackerImport` root and options, and `observed` set to the observations plus those of any issue the root read newly returned, then read a fresh digest. A stalled run whose digest has `trackerRefreshMs` SHALL keep being monitored.

#### Scenario: Stalled run released by a closed blocker
- **WHEN** a run is stalled on an external blocker, refresh is on, and the blocker closes
- **THEN** the skill keeps waiting while it offers the stall choices, imports at the next due refresh, and reads a fresh digest that no longer shows the stall

### Requirement: Run skill treats a failed read as no answer
A failed or incomplete list call, root read or `import_issues` call SHALL end in `tracker_refreshed` with `failed: true` and one report to the user until a refresh succeeds. An identity the tracker confirms is gone SHALL count as a change and not as a failure.

#### Scenario: Root read fails
- **WHEN** the daemon reports a change and the root read fails
- **THEN** the skill calls `tracker_refreshed` with `failed: true` and the next refresh is one interval later

### Requirement: Run skill reports a refused reload once
When a refresh import answers `accepted: false`, the run skill SHALL tell the user once for each distinct set of `reasons` of the run, however the sets alternate, naming each `reasonCodes` entry and the choices the stall rule offers, and SHALL NOT apply the change.

#### Scenario: New blocker on a started task
- **WHEN** a refresh import is refused with `depsChangedStarted`
- **THEN** the skill tells the user once, naming `depsChangedStarted`, and does not tell them again for the same reasons at the next interval

#### Scenario: Refused read of the graph is not a user refusal
- **WHEN** a refresh import answers `accepted: false` with `graphReadFailed`
- **THEN** the skill calls `tracker_refreshed` with `failed: true`, tells the user once and offers no stall choices

#### Scenario: Edit that keeps the timestamp
- **WHEN** an issue's description changes and its last-updated value and state do not, on a tracker with no revision
- **THEN** the daemon reports it changed and the skill imports once

#### Scenario: New outside blocker
- **WHEN** an import adds an outside blocker to an unstarted task and the blocker later closes
- **THEN** its observation is recorded by that import and the next refresh imports and releases the task

#### Scenario: A run's own write
- **WHEN** an observation differs only because this run wrote to the issue
- **THEN** the skill imports once, which changes nothing, and records the new observation

### Requirement: Import sends observations only with refresh on
The import skill of every host SHALL pass `tracker.observed` only when the policy's `refreshMs` is above 0, so an import with refresh off sends the payload it always sent.

#### Scenario: Refresh off
- **WHEN** the policy's `refreshMs` is 0
- **THEN** the import call carries no `tracker.observed`

## ADDED Requirements

### Requirement: Run skill looks up every issue of the run
When the digest has `trackerRefreshDue`, the run skill of every host SHALL read a signature (last-updated value, state, blockers, and the revision or, with none, a content digest) of every recorded identity and of the root's children, in one compact list query by the tracker's own identities, including outside blockers. It SHALL NOT use one capped list. With no `trackerRefreshDue` it SHALL make no tracker read for this purpose.

#### Scenario: Nothing newer
- **WHEN** a refresh is due and every signature equals `trackerImport.observed`
- **THEN** the skill makes the list call and one `tracker_refreshed` call carrying the signatures, and no `import_issues` call

#### Scenario: First refresh after import
- **WHEN** the import skill passed `tracker.observed` from its reads and nothing changed
- **THEN** the first refresh imports nothing

### Requirement: Run skill imports with the original recipe
When a signature differs, is new or is `absent`, the run skill SHALL read the root after the list call and call `import_issues` with the digest's `trackerImport` root and options, and `observed` set to the signatures plus those of any issue the root read newly returned, then read a fresh digest. A stalled run whose digest has `trackerRefreshMs` SHALL keep being monitored.

#### Scenario: Stalled run released by a closed blocker
- **WHEN** a run is stalled on an external blocker, refresh is on, and the blocker closes
- **THEN** the skill keeps waiting while it offers the stall choices, imports at the next due refresh, and reads a fresh digest that no longer shows the stall

### Requirement: Run skill treats a failed read as no answer
A failed or incomplete list call, root read or `import_issues` call SHALL end in `tracker_refreshed` with `failed: true` and one report to the user until a refresh succeeds. An identity the tracker confirms is gone SHALL count as a change and not as a failure.

#### Scenario: Root read fails
- **WHEN** a signature differs and the root read fails
- **THEN** the skill calls `tracker_refreshed` with `failed: true` and the next refresh is one interval later

### Requirement: Run skill reports a refused reload once
When a refresh import answers `accepted: false`, the run skill SHALL tell the user once for each distinct set of `reasons` of the run, however the sets alternate, naming each `reasonCodes` entry and the choices the stall rule offers, and SHALL NOT apply the change.

#### Scenario: New blocker on a started task
- **WHEN** a refresh import is refused with `depsChangedStarted`
- **THEN** the skill tells the user once, naming `depsChangedStarted`, and does not tell them again for the same reasons at the next interval

#### Scenario: Edit that keeps the timestamp
- **WHEN** an issue's description changes and its last-updated value and state do not, on a tracker with no revision
- **THEN** its signature differs and the skill imports once

#### Scenario: New outside blocker
- **WHEN** an import adds an outside blocker to an unstarted task and the blocker later closes
- **THEN** its signature is recorded by that import and the next refresh imports and releases the task

#### Scenario: A run's own write
- **WHEN** a signature differs only because this run wrote to the issue
- **THEN** the skill imports once, which changes nothing, and records the new signature

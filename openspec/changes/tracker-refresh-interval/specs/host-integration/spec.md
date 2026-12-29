## ADDED Requirements

### Requirement: Run skill looks up every issue of the run
When the digest has `trackerRefreshDue`, the run skill of every host SHALL look up each issue of the run by its own id, reading only its last-updated value, verbatim: the root, every task and milestone, and every external blocker, including those in other repositories. It SHALL NOT use one capped list. With no `trackerRefreshDue` it SHALL make no tracker read for this purpose.

#### Scenario: Nothing newer
- **WHEN** a refresh is due and every issue's value equals `trackerImport.observed`
- **THEN** the skill makes the lookups and one `tracker_refreshed` call carrying the values read, and no `import_issues` call

### Requirement: Run skill imports with the original recipe
When a value differs or is missing, the run skill SHALL read the root after the lookups and call `import_issues` with the digest's `trackerImport` root, options and tracker, `observed` replaced by the values read, then read a fresh digest before acting. A lookup that fails SHALL end in `tracker_refreshed` with `failed: true` and one report to the user until a refresh succeeds. A stalled run whose digest has `trackerRefreshMs` SHALL keep being monitored.

#### Scenario: Stalled run released by a closed blocker
- **WHEN** a run is stalled on an external blocker, refresh is on, and the blocker closes
- **THEN** the skill keeps waiting while it offers the stall choices, imports at the next due refresh, and reads a fresh digest that no longer shows the stall

### Requirement: Run skill reports a refused reload once
When a refresh import answers `accepted: false`, the run skill SHALL tell the user once for each distinct set of `reasons` of the run, however the sets alternate, naming each `reasonCodes` entry and the choices the stall rule offers, and SHALL NOT apply the change.

#### Scenario: New blocker on a started task
- **WHEN** a refresh import is refused with `depsChangedStarted`
- **THEN** the skill tells the user once, naming `depsChangedStarted`, and does not tell them again for the same reasons at the next interval

#### Scenario: A run's own write
- **WHEN** a value differs only because this run wrote to the issue
- **THEN** the skill imports once, which changes nothing, and records the new value

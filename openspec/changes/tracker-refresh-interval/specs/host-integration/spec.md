## ADDED Requirements

### Requirement: Run skill refreshes the tracker
When the digest has `trackerRefreshDue`, the run skill of every host SHALL read only each issue's id and last-updated time, ignoring an issue whose time is not later than the skill's own last write to it. With no issue newer than `trackerReadAt` it SHALL call `tracker_refreshed` and import nothing; otherwise it SHALL re-read the root and call `import_issues` with the recorded tracker. With no `trackerRefreshDue` it SHALL make no tracker read for this purpose.

#### Scenario: Nothing newer
- **WHEN** a refresh is due and no issue was updated after `trackerReadAt`
- **THEN** the skill makes one list call and one `tracker_refreshed` call and no `import_issues` call

### Requirement: Run skill reports a refused reload once
When a refresh import answers `accepted: false`, the run skill SHALL tell the user once per distinct set of `reasons`, naming each `reasonCodes` entry and the choices the stall rule offers, and SHALL NOT apply the change.

#### Scenario: New blocker on a started task
- **WHEN** a refresh import is refused with `depsChangedStarted`
- **THEN** the skill tells the user once, naming `depsChangedStarted`, and does not tell them again for the same reasons at the next interval

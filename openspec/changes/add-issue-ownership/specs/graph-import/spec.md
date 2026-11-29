## MODIFIED Requirements

### Requirement: Normalized issue record
Import SHALL accept records of the form `{ id, title, description?, state, blockedBy[], parent?, labels?, priority?, url?, assignees? }` with `state` one of `open`, `inProgress`, `done`, or `cancelled`, plus a `root` id naming the epic or parent. `assignees` SHALL contain nonempty vendor identity strings and SHALL be preserved in the payload when supplied. Records SHALL be validated before mapping and a malformed record SHALL fail the import naming the field.

#### Scenario: Malformed record
- **WHEN** a record lacks `state`
- **THEN** the import fails naming that record and `state`, and nothing is written

### Requirement: Mapping rules
The import SHALL map: every child of the root with state `open` and no assignee other than `tracker.assignee` to a task whose id is the tracker key; every `blockedBy` edge between two tasks to a dependency; and the root to a gated milestone depending on every child.

#### Scenario: Epic with mixed children
- **WHEN** an epic has children A (open), B (open, blocked by A), C (done), and D (open, blocked by X where X is outside the epic)
- **THEN** A and B and D are tasks, B depends on A, C is external with `done: true`, X is external with its done flag from its state, D depends on X, and the epic is a gated milestone depending on A, B, C, and D

#### Scenario: Cancelled child does not hold the milestone
- **WHEN** an epic has children A (open) and K (cancelled)
- **THEN** K is external with `done: true` and `trackerState: cancelled`, and the milestone completes once A is done

#### Scenario: Cancelled blocker does not block
- **WHEN** task B is blocked by K, a child that was cancelled
- **THEN** K is external with `done: true` and B is ready

#### Scenario: In-progress issue is left to its human
- **WHEN** a child is `inProgress`, is not solely assigned to the configured account, and the in-progress rule is default
- **THEN** it is imported as an external node with `done: false` and nothing is scheduled for it

#### Scenario: Selector labels mapped
- **WHEN** an open child carries the labels `Effort:low` and `model:claude-sonnet-5-5`
- **THEN** its task payload has `effort: "low"` and `model: "claude-sonnet-5-5"` and `labels` still lists both labels

#### Scenario: Runner label mapped
- **WHEN** an open child carries the label `Runner:codex`
- **THEN** its task payload has `runner: "codex"` and `labels` still lists the label

#### Scenario: Unrecognised selector label ignored with a note
- **WHEN** an open child KNO-7 carries the label `effort:huge`
- **THEN** its task payload has no `effort`, `labels` still lists the label, and the import summary's `ignoredLabels` contains `{ id: "KNO-7", label: "effort:huge" }`

#### Scenario: Unknown runner kind ignored with a note
- **WHEN** an open child KNO-8 carries the label `runner:bogus`
- **THEN** its task payload has no `runner`, `labels` still lists the label, and the import summary's `ignoredLabels` contains `{ id: "KNO-8", label: "runner:bogus" }`

#### Scenario: Existing owner is respected
- **WHEN** an open child has an assignee other than the configured account, or has an assignee and no account is configured
- **THEN** it is external with `done: false`, `externalCause: ownership`, its full `assignees`, and its id in `assignedAsExternal`

#### Scenario: Target is sole owner
- **WHEN** an open child is assigned only to `tracker.assignee`
- **THEN** it is a task; a GitHub login comparison ignores case

### Requirement: Tracker record
`import_issues` SHALL accept an optional `tracker` of `{ kind: linear | atlassian | github, workspace?, inProgressLabel?, assignee? }` and SHALL pass it to the daemon's `import` route with the mapped graph. The optional `assignee` SHALL be a nonempty concrete vendor identity used to distinguish owned issues from external work; other tracker fields SHALL not alter mapping.

#### Scenario: Tracker recorded at import
- **WHEN** `import_issues` is called with `tracker: { kind: linear, workspace: acme }`
- **THEN** the store holds `tracker` with that kind and workspace, a `tracker.recorded` event is appended, and `status` reports it

#### Scenario: GitHub tracker with a label
- **WHEN** `import_issues` is called with `tracker: { kind: github, workspace: "autodidacticon/kya", inProgressLabel: "in-progress" }`
- **THEN** the store holds the tracker with all three fields, the mapped graph is identical to an import without `tracker`, and the outbox policy reports the label to drainers

#### Scenario: Label refused for other trackers
- **WHEN** `import_issues` is called with `tracker: { kind: linear, inProgressLabel: "x" }`
- **THEN** the import fails naming `inProgressLabel` and nothing is written

#### Scenario: Re-import keeps the record
- **WHEN** the same root is re-imported without `tracker`
- **THEN** the recorded tracker is unchanged

#### Scenario: File import records nothing
- **WHEN** a hand-written graph is imported through `import_graph` in a run with no tracker recorded
- **THEN** no tracker is recorded and `status` reports none

## ADDED Requirements

### Requirement: Owned in-progress issues remain tasks
An in-progress issue solely assigned to `tracker.assignee` SHALL remain a task on import even under the default in-progress policy. Unassigned in-progress issues SHALL follow the configured in-progress policy; issues assigned to anyone else SHALL remain external regardless of that option.

#### Scenario: Re-import own running issue
- **WHEN** an issue started by this run is re-imported as in-progress with only the configured account assigned
- **THEN** it remains a task, allowing a compatible reload without treating the orchestrator's own work as human-owned

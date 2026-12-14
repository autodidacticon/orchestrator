# Graph Import Specification

## Purpose
Mapping normalized tracker issue records into a task graph: the normalized record shape and its validation, the rules that map an epic's children and their blocking relations to tasks, external nodes, and a gated milestone, the extraction of acceptance criteria from issue descriptions, the import outcome returned through the daemon, and the recording of the source tracker at import so that a run can be mirrored back to it.

## Requirements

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

### Requirement: Acceptance criteria from the description
The import SHALL split a description at the first heading matching the configured text, default "Acceptance criteria", case-insensitively. Bullet, numbered, and checklist items under that heading up to the next heading SHALL become the `acceptanceCriteria` array; the text before the heading SHALL become `description`. A description without the heading SHALL yield no criteria, and the import summary SHALL name such tasks as ones that will block at ready.

#### Scenario: Criteria parsed
- **WHEN** a description reads "Do the thing.\n\n## Acceptance criteria\n- [ ] it works\n- documented\n\n## Notes\nignore"
- **THEN** `description` is "Do the thing." and `acceptanceCriteria` is ["it works", "documented"]

#### Scenario: Missing heading reported
- **WHEN** a child has no acceptance-criteria heading
- **THEN** the import succeeds and the summary lists that id under tasks missing criteria

### Requirement: Import outcome
The import SHALL validate the mapped graph with the graph loader, write it through the daemon's `import` route, and return the revision, the reload classification with reasons, counts of tasks, external nodes, and milestones, and the ids missing acceptance criteria. Re-importing the same root SHALL produce a reload that the daemon classifies under the compatibility rules.

#### Scenario: Re-import after a tracker change
- **WHEN** an epic is re-imported after an external blocker was closed in the tracker
- **THEN** the external node's `done` flag becomes true, the reload is compatible, and dependents become ready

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

### Requirement: Priority normalisation
The import SHALL pass a record's `priority` into the task payload unchanged, except that a numeric priority of 0, which Linear uses for no priority, SHALL be omitted so that the task sorts as having no priority.

#### Scenario: Linear no-priority omitted
- **WHEN** a child record has `priority: 0`
- **THEN** the mapped task payload has no `priority`

#### Scenario: Other priorities pass through
- **WHEN** two child records have `priority: 1` and `priority: 4`
- **THEN** the mapped payloads carry `priority` 1 and 4 unchanged

### Requirement: Scope from the description
The import SHALL split a description at the first heading matching the configured scope heading, default "Scope", case-insensitively, with the same splitter as acceptance criteria. Each bullet, numbered, or checklist item under that heading up to the next heading SHALL become one glob in the task's `scope`. `description` SHALL be the text before the first of the criteria and scope headings, in whichever order they appear. A description without the scope heading SHALL yield no `scope`.

#### Scenario: Scope parsed
- **WHEN** a description reads "Do the thing.\n\n## Acceptance criteria\n- it works\n\n## Scope\n- src/api/**\n- package.json"
- **THEN** `description` is "Do the thing.", `acceptanceCriteria` is ["it works"], and `scope` is ["src/api/**", "package.json"]

#### Scenario: Headings in either order
- **WHEN** the scope heading precedes the criteria heading
- **THEN** `description` is the text before the scope heading and both lists are parsed

#### Scenario: No scope heading
- **WHEN** a child's description has no scope heading
- **THEN** the mapped task has no `scope` and the import succeeds

### Requirement: Graph source by store kind
Under `store.kind: sqlite` the graph source SHALL be the run's graph file, unchanged. Under `store.kind: postgres` it SHALL be the store's proposed-graph slot: `PUT /v1/graph` SHALL write the slot and reload at once, and proposal acceptance SHALL read the slot, falling back to the active graph when it is empty. No graph file is read or written.

#### Scenario: Import on a Postgres run
- **WHEN** `PUT /v1/graph` is called on a Postgres run
- **THEN** the document is written to the proposed slot, the reload accepts it, and no graph file exists

### Requirement: Proposed graph slot
The store SHALL keep the proposed graph apart from the accepted snapshot. The snapshot SHALL be written only after a reload passes classification and SHALL be trusted without classification at startup. A document SHALL be evaluated once per write, so an unchanged rejected one is not classified again every tick and a re-sent one is.

#### Scenario: Rejected graph across a restart
- **WHEN** an incompatible graph is sent with `PUT /v1/graph` and the daemon is restarted
- **THEN** the response reports it rejected with reasons, it stays in the proposed slot, and after the restart the active graph is still the previously accepted one

### Requirement: Rejected proposal stays rejected
Under a Postgres store, a stored proposal SHALL be evaluated once per write (its stamp). The reload SHALL record a rejected proposal's stamp and reasons in kv `graph.rejectedStamp`. The store source SHALL NOT evaluate that stamp again, in this daemon or a later one, which still reports it as rejected, so a restart never activates it. A new `PUT /v1/graph` has a new stamp and SHALL be evaluated.

#### Scenario: Compatible later, not activated by a restart
- **WHEN** a proposal is rejected because a task it changes is started, the task later returns to `unstarted`, and the daemon restarts
- **THEN** the active graph is unchanged, no `graph.loaded` event is recorded for the proposal, and the status still reports it as rejected with its reasons

#### Scenario: Sent again
- **WHEN** the same document is sent again after it became compatible
- **THEN** it is evaluated and becomes active

### Requirement: File source re-evaluates a rejected file
With the graph file as the source, a file that differs from the active graph SHALL be evaluated again at every reload. A rejected file therefore becomes active once it is compatible, whether or not the daemon restarted.

#### Scenario: File becomes compatible
- **WHEN** a graph file is rejected because a task it changes is started, and the task later returns to `unstarted`
- **THEN** the next reload makes the file active

### Requirement: Suite reproduction of an import racing a reload

The graph import route SHALL report acceptance of the written revision when a concurrent reload also observes the same graph file. An import with rejection reasons SHALL remain a rejection.

#### Scenario: Import answered not accepted on demand

- **WHEN** a graph import proposes an incompatible change while a scheduler tick also reloads the file
- **THEN** the route reports rejection reasons and the previously accepted graph remains active.

#### Scenario: Concurrent reload observes the same file timestamp

- **WHEN** the graph import route and the scheduler reload the same newly written graph concurrently
- **THEN** the file source exposes only a completed timestamp and revision pair, and the import returns the accepted revision for a compatible graph.

#### Scenario: Operator MCP imports under a ticking daemon

- **WHEN** an operator MCP slice test imports a graph or issues and the answer is `accepted: false` with no reasons
- **THEN** the test counts the import as accepted only once the status tool's `graphRev` equals the answer's `rev`, waiting up to 5 seconds

### Requirement: External nodes from the import
The import SHALL map every `blockedBy` target outside the child set, and every child with state `done`, `cancelled`, or `inProgress`, to an `external` node whose `done` flag is true for state `done` and for state `cancelled` (work that is finished or will never happen; either way nothing waits on it) and false for `inProgress` and for an outside blocker that is still open.

#### Scenario: Open outside blocker
- **WHEN** an open child ENG-5 is blocked by OPS-7, an open issue outside the epic
- **THEN** OPS-7 is an `external` node with `done: false` and ENG-5 depends on it

### Requirement: Node payload fields
Node payloads SHALL carry `title`, `description`, `acceptanceCriteria`, `labels`, `priority`, `url`, and `trackerState`.

#### Scenario: Payload of an open child
- **WHEN** an open child ENG-5 has the label `backend`, `priority: 2`, and `url: https://x/ENG-5`
- **THEN** its task payload has `labels: ["backend"]`, `priority: 2`, `url: "https://x/ENG-5"`, and `trackerState: open`

### Requirement: Selector labels set payload keys
A label `model:<value>` SHALL set the payload's `model` to `<value>`, a label `effort:<value>` SHALL set `effort` to `<value>`, and a label `runner:<value>` SHALL set `runner` to `<value>`, the prefix matched without regard to case, when the value satisfies the model-selection shape rules (for `runner`, one of the runner kinds).

#### Scenario: Effort label with any known effort
- **WHEN** an open child carries the label `effort:ultra`
- **THEN** its task payload has `effort: "ultra"`

### Requirement: Selector labels kept and failures listed
A `model:`, `effort:` or `runner:` label SHALL stay in `labels` whether or not its value satisfies the model-selection shape rules, and a label whose value fails those rules SHALL set nothing and SHALL be listed in the import summary under `ignoredLabels` with its issue id.

#### Scenario: Two failing labels on one issue
- **WHEN** an open child KNO-7 carries the labels `effort:huge` and `MODEL: opus; rm`
- **THEN** its task payload has neither `effort` nor `model`, `labels` still lists both labels, and the import summary's `ignoredLabels` is `[{ id: "KNO-7", label: "effort:huge" }, { id: "KNO-7", label: "MODEL: opus; rm" }]`

### Requirement: Milestone carries the root's criteria
The milestone SHALL carry the root's `description` and `acceptanceCriteria` when the root record has a description, so that a review shows what the milestone must satisfy.

#### Scenario: Root criteria on the milestone
- **WHEN** the root's description reads "The goal.\n\n## Acceptance criteria\n- demo runs\n- docs updated"
- **THEN** the milestone has `description` "The goal." and `acceptanceCriteria` ["demo runs", "docs updated"]

#### Scenario: Root without a description
- **WHEN** the root record has no description
- **THEN** the milestone has no `description`

### Requirement: Configurable in-progress rule
The in-progress rule SHALL be configurable to import issues with state `inProgress` as tasks instead.

#### Scenario: In-progress issue imported as a task
- **WHEN** a child ENG-6 is `inProgress` and the import's `inProgress` option is `task`
- **THEN** ENG-6 is a task and the import summary's `inProgressAsExternal` is empty

### Requirement: GitHub tracker fields
For `github`, `workspace` SHALL be the repository as `owner/repo`, and `inProgressLabel` MAY name the label that stands for the in-progress state; the `inProgressLabel` field SHALL be refused for other kinds.

#### Scenario: Label refused by the import route
- **WHEN** `PUT /v1/graph` is called with `tracker: { kind: linear, inProgressLabel: "x" }`
- **THEN** the response is 400 and no `tracker.recorded` event is appended

### Requirement: Tracker stored at import
When `tracker` is present, the `import` route SHALL record the tracker in the store under the key `tracker` and SHALL append a `tracker.recorded` event; when `tracker` is absent, a previously recorded tracker SHALL remain in force.

#### Scenario: Recorded once, kept by a later import
- **WHEN** `PUT /v1/graph` is called with `tracker: { kind: linear, workspace: acme }` and then again without `tracker`
- **THEN** `status` reports the tracker with kind `linear` and workspace `acme` after both calls, and exactly one `tracker.recorded` event is appended

#### Scenario: Invalid tracker records nothing
- **WHEN** `PUT /v1/graph` is called with `tracker: { kind: jira }`
- **THEN** the response is 400, the recorded tracker is unchanged, and no `tracker.recorded` event is appended

### Requirement: Tracker reported to drainers
`status` and the outbox policy SHALL report the recorded tracker including `inProgressLabel`.

#### Scenario: In-progress label in status and outbox policy
- **WHEN** `PUT /v1/graph` records `tracker: { kind: github, workspace: "acme/app", inProgressLabel: "in-progress" }`
- **THEN** `GET /v1/status` reports `tracker` with all three fields and `GET /v1/outbox` reports `policy.tracker` with kind `github` and `inProgressLabel` `in-progress`

### Requirement: Owned in-progress issues remain tasks
An in-progress issue solely assigned to `tracker.assignee` SHALL remain a task on import even under the default in-progress policy. Unassigned in-progress issues SHALL follow the configured in-progress policy; issues assigned to anyone else SHALL remain external regardless of that option.

#### Scenario: Re-import own running issue
- **WHEN** an issue started by this run is re-imported as in-progress with only the configured account assigned
- **THEN** it remains a task, allowing a compatible reload without treating the orchestrator's own work as human-owned

### Requirement: Exact profile selector label
An import label `profile-policy:exact`, with a case-insensitive prefix, SHALL set `profilePolicy: exact` and remain in labels. It SHALL prohibit pull-profile translation without changing the issue's runner/model/effort selectors. An unsupported value SHALL be an import error naming the issue and label, rather than silently dropping a protection against translation.

#### Scenario: Exact profile imported
- **WHEN** an issue carries `runner:claude-code`, `model:claude-opus-5-5`, `effort:high`, and `profile-policy:exact`
- **THEN** the graph preserves all four labels and carries the three requested selectors plus `profilePolicy: exact`

#### Scenario: Typo cannot weaken exactness
- **WHEN** an issue carries `profile-policy:excat`
- **THEN** the import fails naming the issue and invalid label and the active graph is unchanged

### Requirement: Import preserves the provider request
Import SHALL retain the original recognized runner/model/effort values independently of the operator session's provider and runner mode. It SHALL NOT rewrite the tracker or task payload with a matrix result. Model-equivalence lookup and negotiated pull execution SHALL occur after import; ignored malformed selector labels SHALL remain diagnostics.

#### Scenario: Same issue imported by two hosts
- **WHEN** Claude Code and Codex operators import the same issue carrying valid explicit profile labels
- **THEN** both imports produce identical requested selectors, even when their pull workers later negotiate different execution profiles

#### Scenario: OpenRouter selector is retained whole
- **WHEN** an issue has `runner:opencode`, `model:openrouter/deepseek/deepseek-v4.1-flash-1017`, and `effort:high`
- **THEN** import retains the entire nested model ID, runner, effort, and original labels rather than rejecting the extra slash or replacing the model with a default

#### Scenario: Unsafe nested selector remains a diagnostic
- **WHEN** an issue has a model label containing an empty path segment, traversal, shell syntax, or an inline hash variant
- **THEN** import reports the label as ignored under existing malformed-selector behavior and does not normalize it into a valid execution profile

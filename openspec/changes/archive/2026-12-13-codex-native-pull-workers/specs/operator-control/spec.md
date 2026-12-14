## MODIFIED Requirements

### Requirement: Session attachments: end by ancestry
The daemon SHALL expose `POST /v1/attachments/ended` with `{ pids, reason }`, where `pids` is the posting hook's own pid followed by its ancestors, recording the end of every live attachment without a session identity for which the nearest pid in `pids` that is also in the attachment's chain is the hook's parent or grandparent (`pids[1]` or `pids[2]`). pid 1 SHALL never match.

#### Scenario: End by the hook's parent
- **WHEN** an attachment's chain ends with pid 424242 and a hook posts `{ pids: [777777, 424242], reason: "clear" }`
- **THEN** the response lists the attachment under `ended`, and a post of `{ pids: [555555] }` before it ended nothing

#### Scenario: pid 1 shared
- **WHEN** a hook posts `[H, 1]`, where pid 1 is the only pid after the hook's own
- **THEN** no attachment is ended

### Requirement: Session attachments
The daemon SHALL expose `POST /v1/attachments` with `{ id, pids }`, where `pids` is the registering process's own pid followed by its ancestor pids up to six levels, stopping before pid 1, recording the attachment durably and appending `attachment.started` on first sight (registering a live attachment again SHALL refresh its chain).

#### Scenario: Dead attachment releases its launches
- **WHEN** a worker claimed T2 through an attachment whose first pid has since died
- **THEN** the next reconcile releases T2's launch with `keep`, T2 is `unstarted` with `attempts` unchanged, and the attachment is gone from `status`

#### Scenario: Session end by ancestry
- **WHEN** `POST /v1/attachments/ended` names a pid that is in an attachment's chain but is neither its own pid nor its parent, as the session process is above the launcher and `npx`
- **THEN** the response is immediate, the attachment is recorded as ended, and the next reconcile releases its launch with `keep`

#### Scenario: Unknown attachment flagged
- **WHEN** `status` is called with `x-orch-attachment` naming an attachment that has ended
- **THEN** the response is the current status and carries the header `x-orch-attachment: unknown`

#### Scenario: Attachment without launches
- **WHEN** an attachment that holds no launch ends
- **THEN** nothing is released and the attachment is removed

#### Scenario: OpenCode session end by stdio close
- **WHEN** an OpenCode session ends whose operator server holds an attachment with a claimed launch; OpenCode has no session end event, so no hook posts to `POST /v1/attachments/ended`
- **THEN** OpenCode closes the server's stdio, the server posts the end of its own attachment with reason `sessionEnded`, and the next reconcile releases the launch with `keep` and `attempts` unchanged; were the server killed instead, its dead first pid ends the attachment at the next reconcile

#### Scenario: Codex session end by ancestry
- **WHEN** a legacy ancestry-only end names a shared Codex process and the attachments have Codex session identities
- **THEN** the identified attachments stay live; only a matching session identity or own transport/process end releases their launches

#### Scenario: Nested session end leaves the outer session attached
- **WHEN** an attachment's chain is `[S, L, C, T, 1]` (operator server, launcher, session, terminal) and it holds a claimed launch, and a session nested under a shell inside C ends, so its hook posts `[H, N, B, C, T]` (hook, nested session, shell, C, T)
- **THEN** the attachment stays live and the launch stays claimed; a post of `[H, C, T]` or `[H, P, C, T]` ends it and the next reconcile releases the launch with `keep` and `attempts` unchanged

#### Scenario: Far or init pids end nothing
- **WHEN** `POST /v1/attachments/ended` posts a chain whose only pid shared with an attachment's chain is further up than its third position, or is pid 1
- **THEN** the response lists no ended attachment and the attachment stays live

## ADDED Requirements

### Requirement: Session attachments: Codex identity
Attachment registration SHALL accept optional `session: { host: "codex", id }` and return it with `nativeWorkers: 1`. Status SHALL expose that identity. A live identity SHALL NOT be erased or changed by registration, and an ended attachment SHALL NOT be revived before reconcile releases its claims. Invalid identities SHALL be refused without mutation.

#### Scenario: Distinct threads under one process
- **WHEN** a coordinator and two children register different session IDs with the same Codex ancestor
- **THEN** their identities remain distinct in status and survive a daemon restart

#### Scenario: Registration cannot undo an end
- **WHEN** an ended attachment registers before reconcile
- **THEN** registration is refused and its existing live claim is released with keep at reconcile

### Requirement: Session attachments: end by identity
`POST /v1/attachments/ended` with `session: { host: "codex", id }` SHALL end only attachments with that identity, regardless of shared ancestry. It SHALL NOT fall back to ancestry for an unknown identity. An ancestry-only end SHALL leave identified attachments live. Closing an attachment's own transport or losing its own process SHALL still release its claims with keep.

#### Scenario: Delayed child end
- **WHEN** a delayed end names child A while child B and the coordinator share its process ancestry and hold claims
- **THEN** only A's attachments end and B's and the coordinator's claims stay live

#### Scenario: Coordinator closes
- **WHEN** the coordinator identity ends while it owns two native claims
- **THEN** both claims are released with keep without spending an attempt and unrelated threads stay attached

### Requirement: Native Codex child binding
A coordinator SHALL be able to bind one child thread ID to its locally claimed Codex launch. Binding SHALL require its live identified attachment and matching worker. A child SHALL belong to only one launch, and a launch to only one child. Identical retries SHALL be idempotent; conflicting bindings SHALL be refused. Worker status SHALL include the child and coordinator IDs.

#### Scenario: Fresh child per launch
- **WHEN** a coordinator binds child A to launch L and tries binding A to launch M or child B to L
- **THEN** the first binding is stored durably and both conflicting requests are refused

#### Scenario: Ownership checked
- **WHEN** another attachment or worker attempts to bind or collect a native launch
- **THEN** the request is refused without changing its mapping or usage

# Tracker synchronization

### 2a. Drain the tracker outbox

`status.ownershipPending` lists tasks waiting for assignment; drain these before expecting
claimable work. Use a daemon and drainer version that both support `assign`.

When the latest digest has `outboxReady: true`, call `outbox`. If `policy.enabled` is false or `effects` is empty, skip this section. Each
effect names its `issue` (the tracker key), an optional `url`, and is either
`assign { assignee }`, `setState { state }`, or `comment { body, marker }`. Apply them in `id` order with the
tracker tools in this session, acknowledging each one before the next:

- A Linear project-milestone root (the effect's `url` is a project URL, with `/project/` in
  its path and not `/issue/`): never change the project's state, and never post a comment on
  it, because a project has no workflow state of its own and no comment thread. Answer every
  `setState` effect (`inProgress`, `done`, `cancelled`) with
  `ack { id, result: { applied: false, reason: "<why>" } }` and change nothing in Linear.
  Post only a `comment` whose `body` opens with "Milestone accepted:" or "Milestone rejected:",
  and post it as a project status update on the project the `url` names, with no health value
  (when the tool requires one, keep the project's current health). List the project's recent
  status updates first; if one already contains the effect's `marker`, call
  `ack { id, result: { statusUpdateId } }` with that update's id and do not post again.
  Otherwise post `body`, a blank line, and the `marker` as the last line, then call
  `ack { id, result: { statusUpdateId } }`. Every other `comment` for such a root (the
  ready-for-review comment, a blocked comment, a question) is not an accept or reject decision:
  answer it with `ack { id, result: { applied: false, reason: "<why>" } }` and post nothing.
  When this session has no Linear tool that posts a project status update, answer the accept
  and reject comments with `applied: false` and a reason that says so, and tell the user once.
  Always answer these effects with `ack` and a `result`, never with `error`, which is retried
  and ends in `trackerErrors`; a tracker error while posting a status update is still an
  `error`, as for any effect. The effect's stored status becomes `applied` either way: that is
  the daemon's word for acknowledged, and `result.applied: false` states that nothing was
  changed in the tracker. An effect acknowledged with `applied: false` is counted in neither
  number of the line below. A Linear effect whose `url` is an issue URL follows the rules
  below.
- `assign { assignee }`: this is a prerequisite for task launch. Use the effect's concrete
  `assignee`, not the current session's `me`. Immediately read the issue's current full
  assignee list. Compare GitHub logins case-insensitively; Linear/Jira ids exactly. If any
  assignee differs, preserve all owners, write nothing, and call
  `ack { id, result: { assigned: false, assignees: [<observed ids>], reason: "owned by another account" } }`.
  The same conflict rule applies to GitHub with both the target and another assignee.
  If the requested account is already the sole owner, acknowledge
  `result: { assigned: true, assignees: [<observed id>] }` without writing; this also recovers
  a successful assignment whose acknowledgement was lost. If unassigned, apply only the
  assignment field:
  - Linear: update the issue through the available tool with `assignee: <user id>`
    (`assigneeId` in GraphQL `issueUpdate`).
  - Jira: edit `fields: { assignee: { accountId: <accountId> } }`, or use the dedicated
    assign-issue operation. Do not use display names or the default-assignee sentinel.
  - GitHub: `gh issue edit <url> --add-assignee <login>` or the additive issue-assignees API.
    Never replace the assignee list or remove existing assignees.
  Re-read the full list after the write. A verified sole target gets
  `ack { id, result: { assigned: true, assignees: [<observed id>] } }`. Another owner gets
  the conflict result above; do not undo anyone's assignment. If still unassigned, or if a
  read/write/verification fails, reject with `ack { id, error: "<why>" }` and skip later
  effects for that issue this drain. Never acknowledge assignment as skipped or infer success
  from an HTTP success alone. Exhausted retries block execution; resolve access or ownership
  and `unblock` to check again. An obsolete-request 409 means refetch the outbox; do not retry
  the vendor write for that stale effect. Only task issues receive assignment effects;
  preserve their assignment on completion, cancellation, and failure.
- `setState`: map `state` by state TYPE, never by name. Linear: the team's workflow state of
  type `started` for `inProgress`, `completed` for `done`, `canceled` for `cancelled`. Jira:
  transition to a status in category In Progress or Done; for `cancelled`, a canceled-type
  status when the workflow has one. When the tracker has no canceled-type state, leave the
  status, post a comment saying the task was cancelled, and acknowledge. GitHub (act on the
  effect's `url` with `gh`, never on the `GH-` id):
  `done`: `gh issue close <url> --reason completed`;
  `cancelled`: `gh issue close <url> --reason "not planned"`;
  both followed by `gh issue edit <url> --remove-label <policy.tracker.inProgressLabel>` when
  the policy has a label (a no-op when the issue does not carry it);
  `inProgress`: `gh issue reopen <url>` when the issue is closed, then
  `gh issue edit <url> --add-label <policy.tracker.inProgressLabel>`; when the policy has no
  `inProgressLabel`, call `ack { id, result: { skipped: true } }` and change nothing.
  A milestone root (`GH-M<n>`, the effect's `url` is a milestone): `done` closes the milestone
  with `gh api`; acknowledge `inProgress` as skipped. On success call
  `ack { id, result: { stateId } }` (for GitHub, `{ state }`).
- `comment`: list the issue's recent comments first (GitHub: `gh issue view <url> --comments`
  or the GraphQL `comments` connection). If one already contains the effect's `marker`, call
  `ack { id, result: { commentId } }` with that comment's id and do not post again (a previous
  session posted it and crashed before acknowledging). Otherwise post `body`, a blank line,
  and the `marker` as the last line (GitHub: `gh issue comment <url> --body-file -`), then
  `ack { id, result: { commentId } }`. A GitHub milestone root takes no comments: acknowledge
  the effect as skipped.
- On a tracker error: `ack { id, error: "<message>" }`, then skip the remaining effects for
  that issue in this drain; they come back next time. The daemon retries a rejected effect
  up to its cap and then lists it in `trackerErrors`; when the digest shows `trackerErrors`,
  tell the user once which effects failed and why, and carry on.

Report one line: "tracker: applied N, rejected M". Never paste effect payloads into the
conversation.

### 2b. Relay answers from the tracker

When `digest.trackerAnswersFromComments` is true and the digest lists `openQuestions`: for each
task, list its issue's comments (GitHub: `gh issue view <url> --json comments`, which returns each comment's `id`, `author.login`, `url` and `body`; use `author.login` as the `author` and the `url` as the link; skip a comment whose `isMinimized` is true); ignore any
containing "— orchestrator run"; take the first human comment posted after the latest marked
comment that you have not relayed before; send it with `answer`, passing the comment's `author` (its writer's tracker identity: GitHub login, Linear user id, or Jira accountId) and `commentId`; remember that comment's id so
you never relay it twice. If the daemon answers 403, the author is not in `digest.trackerAnswerAuthors`: the comment is not relayed, and you tell the user once, with the author and the comment's link, that they may relay it by hand with `answer` (no `author`) or add the author to `tracker.answerAuthors`; remember its id like a relayed one, and do not mention that comment again in later progress updates or your final summary. If the daemon answers 409, the task is no longer waiting or blocked
(someone answered first): tell the user and do not retry. Answers typed in this session still
work; the first answer wins.

### 2d. Refresh the tracker

When the digest has `trackerRefreshDue: true` (`tracker.refreshMs` is set, the run has the root it was imported from, and the interval has passed on the daemon's clock since the last read or failed refresh), refresh the tracker once, then read a fresh digest (`wait` with `timeoutMs: 0`) before acting on it. `trackerImport` is the recorded tracker: the `importRoot` and `importOptions` the run was imported with, and `observed`, the daemon's record of what the last complete read showed of each issue, keyed by the tracker's own identity for it. The daemon compares; you never hash or compare anything. When the digest has `trackerRefreshMs` but not `trackerRefreshDue`, a refresh will come: nothing here is needed yet.

An observation of one issue is `{ updated, state, revision, title, description, parent, priority, blockers, labels, assignees }`: the last-updated value, the state, the tracker's revision or entity tag when it returns one, the title and description as the tracker holds them, the parent's identity when the issue is a child of the root, the priority as the import maps it, and the blocker identities, labels and assignees as lists. For an issue the tracker confirms is gone, it is `{ absent: true }`.

1. Read the observation of every key of `trackerImport.observed` and of the root's current children in one compact list query where the tracker has one (Linear: filter by identifiers; GitHub: one search or batched query; Jira: one `key in (...)` search), following every page and every connection's cursor, never one capped list of recent issues, which can miss an old or outside blocker. This covers every external blocker, in other repositories or projects too. The title, description, labels and assignees are part of this read: no tracker revision changes with every edit, so a description-only edit that keeps the timestamp shows only there. Use one lookup per issue only when the tracker has no list form. Keep what you read as `observed`, a map from identity to observation. Also read every `ref` in the digest's `trackerAcceptedBlockers`, the outside issues the operator accepted as a task's prerequisite, which the tracker may not link to the task, and include each in `observed` under its own identity.
2. An identity the tracker confirms is gone, deleted or unreadable to you is `{ absent: true }`; it does not stop the other issues from being compared. A failed call, a timeout or an incomplete page is not an answer: conclude nothing, call `tracker_refreshed` with `failed: true`, tell the user once, until a refresh succeeds, which read failed, and keep monitoring. The daemon retries one interval later and keeps `trackerImport.observed` as it was.
3. Call `tracker_refreshed` with `observed`. When the answer has `unchanged: true`, stop: do not read the root again and do not call `import_issues`. The list in step 1 is the whole cost of an unchanged refresh; it is not a second full import. A change caused by this run's own writes counts as a change, which costs one import that changes nothing.
4. When the answer has `unchanged: false`, read the root as the `import` skill does, after step 1 and never before, and call `import_issues` with `root` set to `trackerImport.importRoot`, `options` set to `trackerImport.importOptions`, and `tracker` set to `trackerImport` with `observed` set to what step 1 read plus, in the same shape, every issue the root read returned that step 1 lacks (such as an outside blocker newly added to a child, which must be checked from the next interval) without overwriting one already in `observed`, so a tracker edit cannot change the run's review gate, scope headings or in-progress policy and an edit made while you read is seen at the next refresh. When reading the root is incomplete, or `import_issues` returns an error instead of an `accepted` answer, call `tracker_refreshed` with `failed: true` and tell the user once. Include the records of every `trackerAcceptedBlockers` ref in the `issues` you pass, so a closed outside issue releases its task; `import_issues` keeps each accepted dependency whether or not the tracker links it. A compatible reload applies as for any re-import: a closed external blocker releases its dependents, and an edited started task gets its `payloadChanged` notice.
5. When the answer has `accepted: false` and `reasonCodes` includes `graphReadFailed`, nothing was refused: the daemon could not read the graph it was sent, and kept its previous record. Call `tracker_refreshed` with `failed: true`, tell the user once that the graph could not be read, and offer no stall choices. For any other `accepted: false` the graph is unchanged: normalize its `reasonCodes` and `reasons` into one sorted set and compare it with every set you already reported in this run; tell the user once for each set not reported before, naming each `reasonCodes` entry (for a new blocker on a started task, `depsChangedStarted`) and the choices the stall rule offers. Never apply the change yourself. A set reported once stays reported: do not name or describe that refusal again in any later message, including the closing summary when you stop the run or it finishes.

When `trackerRefreshDue` is absent, make no tracker read for this purpose.

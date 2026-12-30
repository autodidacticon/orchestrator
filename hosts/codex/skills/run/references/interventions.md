# Run interventions

- **openQuestions** non-empty: for each task, call `status` or `logs` only if you need
  context, then present the question to the user verbatim and wait for their reply. Send the
  reply with `answer`. Do not invent answers to questions that need a human decision. When the
  question's kind is `needsAccess` and it names a command (from `status`, under the task's
  blocked or waiting reason), offer what applies to the asking launch's runner (its `runner`
  in `status.liveLaunches`): for a `codex` launch, changing the sandbox for later launches
  (`configure` with `sandbox`, for example `danger-full-access`); for a `claude-code` launch,
  adding a rule through `configure` (`allowedTools: ["Bash(<command>:*)"]`). Either way say
  that the live agent cannot gain it. Also offer running the command yourself on the agent's
  behalf in its worktree and sending the result with `answer`, which is what unblocks the live
  agent now, or answering with an alternative. Do what the user picks.
- **needsConfig** names `checkCommand`: submitted tasks are held under `verifying` until a
  check command is set. Read [configuration](configuration.md) now; do not call the run slow or stalled.
- **profileHeld** non-empty: tasks are held until their model or effort is set. Follow the
  Worker profile paragraph in [configuration](configuration.md) now; do not call the run slow or stalled.
- **runnerUnavailable** non-empty (`spawn` or `mixed` mode): a task's requested runner is
  provably missing (no adapter, or its executable is in no PATH directory). The task is held
  before launch without an attempt, or its parked launch is not spawned. Show each group's
  runner, model, effort, reason and held count with its `alternatives` (their `selectors`), and
  say that none is applied. Offer the missing-runner alternatives: install or log in to the
  runner, then call `status` with `refreshRunners: true`; apply an alternative the user picks
  by relabelling the issue with its selectors and importing again; or, if the user wants
  translation, switch to `pull` with `pull-equivalent` ([provider configuration](configuration.md)) and start a worker with an
  execution profile. A runner reported `unknown` is never held; a later login failure arrives
  as a normal launch failure.
- **awaitingReview** non-empty: use the `orchestrator-review` skill for each milestone.
- **heldForAccept** non-empty: a green job is held because its diff modifies or deletes a file
  matching `verifier.protectedPaths`; nothing is published and the task stays `submitted`. For
  each entry tell the user the task, that its check passed, and the `files` that held it, then
  wait for the user. On their accept, call `accept_held` with the task and the entry's `holdId`: it publishes, rebased
  and checked again first when the integration head moved meanwhile, and held
  again for another decision when that recheck gives a different protected change. On their reject, call
  `reject_held` with the task, the entry's `holdId` and their reason: the task fails and its next brief carries the
  reason. Do not decide for the user, and do not call the run slow or stalled.
- **finished** true: report the final state (done tasks, milestones) and stop.
- **stalled** true: report `stallRoots` with their reasons. Offer the options that apply:
  `unblock` with an answer, `cancel` with release, `reopen`, or fixing the graph and
  re-importing. Wait for the user; when the digest has `trackerRefreshMs`, keep monitoring with `wait` while you wait, because a due refresh (section 2d) can end the stall, such as a closed external blocker, without an answer.
- **blocked** tasks whose reason is `insufficientSpec`: tell the user which acceptance
  criteria are missing and offer to add them in the tracker and re-import.
- **stuck** non-empty: call `status` and show each stuck task with its `idleMs` and
  `lastSignal` from `liveLaunches`. Offer the user three choices: a nudge with a message
  (send it with `nudge`; the agent sees it on its next inbox call), cancellation (`cancel`),
  or waiting. The daemon fails a launch that stays stuck past `budgets.stuckFailAfterMs`
  and retries it like any other failure; say so. To let a stuck launch keep running, see
  **a launch needs more time** below.
- **a launch needs more time**: whenever you read `status`, compare the `elapsedMs` of each
  running launch in `liveLaunches` with `budgets.maxLaunchMs` (when it is above 0) and tell
  the user when less than 15 minutes remain; offer the same when the user wants a stuck
  launch to keep running. To raise the time budget, offer `configure` with
  `budgets: { maxLaunchMs: <ms> }`; for a stuck launch that has a `pid` in
  `status.liveLaunches`, offer `configure` with `health: { stuckFailAfterMs: <ms> }`
  (`health.stuckFailAfterMs`; `budgets.maxLaunchMs` is the time budget). Values are
  milliseconds, and the daemon applies a change on its next tick. Check that
  `applied` in the answer lists `budgets` or `health`; a launch the daemon was already
  ending can still end. You need not send a `nudge`: the daemon tells each affected worker
  itself, with a `nudge` notice (`source: "config"`) that the worker sees on its next inbox
  call. Once the launch has reported or ended, clear the override with a null leaf (`budgets: { maxLaunchMs: null }`
  or `health: { stuckFailAfterMs: null }`), or the raise stays for every later launch of
  the run. A lowered, cleared or switched-on limit that a live launch is already past is
  refused with a 409 whose `wouldEnd` lists the launches it would end, and nothing is
  applied: show `wouldEnd` to the user, and send the call again with `endLive: true` only
  when the user says so (the next tick then ends those launches, each with an attempt
  spent). A launch held by an `orchestrator-work` loop (listed under `status.workers`,
  no `pid`): the loop follows the new stuck limit from `status` at its next poll, unless
  it was started with `--max-silence-ms`, which keeps that value.
- **proposals** non-empty: agents proposed follow-up tasks or dependencies. A proposal with
  `kind: "dependency"` (read it with the `proposals` tool) is a worker's request that its
  blocked task wait on an existing task or outside issue, not a new task: show its `edge`
  (task, prerequisite, reason) and launch, and on acceptance call `accept_proposal` with the
  proposal id alone, creating no tracker issue. For each other pending proposal (from
  `proposals`), show its title, description, acceptance criteria, and deps, and wait for the
  user's decision. On acceptance in a run imported from a tracker, first create the issue
  with this session's tracker tools: a child of the epic, blocked by the proposing task's
  issue, with the acceptance criteria under the configured heading in its description; then
  call `accept_proposal` with the new issue's key as `nodeId`. GitHub: `gh issue create
  --repo <owner/repo> --parent <root url> --title ... --body-file -` creates the sub-issue;
  add the dependency with the GraphQL mutation `addBlockedBy(input: { issueId, blockingIssueId })`
  (node ids from `gh api graphql`); the `nodeId` is `GH-<new number>`. In a file-based run call
  `accept_proposal` without `nodeId` and report the new node id. On rejection call
  `reject_proposal` with the user's note. Never accept a proposal the user has not approved.
- **pausedReason** is `costBudget`: the run cost reached its ceiling. Report `cost.runUsd`,
  `cost.ceilingUsd`, and `cost.unmeteredLaunches` (launches whose cost is unknown) from `status`, then offer `resume` with `overrideBudget: true`
  (raises the ceiling by one budget) or stopping. Never override the budget unless the user
  says so.
- **deferred** non-zero: ready tasks are held back because their declared scope overlaps a
  task that is running, waiting, submitted, or claimable. Read `deferred` from `status` and
  name each held task with the ids in its `with` list in the progress report ("T3 waits for
  T2's files"); do not call the run slow or stalled. Nothing to do: they launch on the first
  tick after the blocker's work is published.

## 2c. Reopening a task

When the user asks to reopen a done or cancelled task, call `reopen` without `cascade`. If it
succeeds, report `reset`: the task and any milestones that were reset and will be reviewed
again at their next version. If it is refused with `blockers`, those started tasks depend on
it. Tell the user each blocker would be reset (killed if running, dropped if under
verification, reopened if done) and relaunched with a revision brief, and that the
integration branch is never rewritten. Only after the user agrees call `reopen` with
`cascade: true` and show the returned plan. If the refusal names a `publishing` task, wait a
moment and retry.

## 3. Pausing and stopping

`pause` stops new launches while running work finishes; `resume` lifts it. `stop` shuts the
daemon down gracefully: agents keep running and are adopted on the next `start`. Only pass
`reap: true` when the user explicitly wants agents killed.

## 4. When the session ends

Native workers are session-owned: follow the work skill's interrupt/release procedure before
ending the coordinator. They are not guaranteed to survive host shutdown. The scoped end
hook releases this coordinator's claims with keep and leaves unrelated chats alone.

The run's state is durable. The spawned agents keep working without this session. The daemon
exits on its own after `daemon.idleExitMs` (ten minutes by default) with no session attached
and nothing live, records why in the run directory, and comes back on the next tool call;
`runs` shows every run with its daemon's state or last exit. Tell the user they can come back
and use the `orchestrator-run` skill again; nothing is lost. Questions that nobody answers
degrade to blocked after the configured wait and can be answered later with `answer`.

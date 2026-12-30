---
name: run
description: Start the orchestrator for this repository and monitor the run, surfacing agent questions, milestone reviews, completion and stalls. Use when the user wants to run, resume, or watch an orchestrated run.
---

# Run and monitor

The daemon does the work. You are its operator: you keep it running, relay questions to the
user, and hand milestones to the review skill. Keep the conversation small: report digests,
never raw event lists.

## 1. Start

For a Claude session destination, use `/orchestrator:run --destination this-session` with an optional
graph path or JSON options. The plugin mod handles that command, binds the native session and
dispatches workers. If this skill receives that exact command, tell the user that the host did
not load the function hook and wait for an explicit alternative.

For other destinations call `run` once with the requested `destination` (`headless` or
`remote-pool`). For a standalone operator call omit `threadId`. A verified native attachment defaults to
itself and a standalone client defaults to headless. An explicit destination or
`runner.destination` in orchestrator.yaml takes precedence on a new run.

When authoring a new native graph, compare the components that share a contract and can start and finish at the same dependency boundaries. Show one worker covering their checks and separate workers covering each check. Use the read-only `orchestrator-ctl plan-workers <draft.yaml>` preview for small shared-contract work or substantial independent branches. State the basis and expected critical-path saving. Keep submitted graphs, tracker issues, owners and dependencies as supplied.

Pass a supplied graph as its repository-relative `path`, or pass `content` or `nodes`.
To resume, give just the repository or `runId`. Report the destination, its source and
any unavailable reason. When `observing` is true, monitor the owning session's run.
A destination conflict or capability refusal requires an operator choice. Supply
`fallback: "headless"` only when the operator explicitly chooses it. Use `import_graph`
for graph updates. If the graph is missing, ask for its source.

When `run` returns `legacyRouting`, keep the existing consumers. For mixed, report
the claim window and its headless fallback. If a fresh local pull request returns
`destinationRequired`, ask whether to use the native session or a shell pool.
If the daemon returns `destinationProtocolUnsupported`, continue existing workers
and explain that selecting a destination requires a daemon upgrade.
For a session destination, the owning chat drives its native workers. For a pool
destination, monitor the pool. For headless, monitor the daemon.

The following mode controls describe legacy runs managed through `start`.

The runner kind (`config.runnerKind`, from `runner.kind` in `orchestrator.yaml`, `start` or
`configure` with `runnerKind`, or `--set runnerKind=codex`) is `claude-code` by default,
`codex`, or `opencode`. Codex launches are worked only in `spawn` or `mixed` mode, because pull-mode workers
are this session's Claude subagents and claim only `claude-code` launches; so are OpenCode
launches (pull-mode workers for those kinds come from `orchestrator-work --runner <kind>`). So a `start` without `mode` whose runner kind is `codex`
or `opencode` (the `runnerKind` argument, or already in force for the run) starts the daemon in
`spawn` instead of `pull`, and the result's `modeNote` says so; tell the user the daemon runs
the Codex or OpenCode agents headless and you only monitor. When `modeNote` warns that a codex
or opencode run is in `pull` mode, offer `start` with `mode: "spawn"` or `"mixed"`. A task can
also choose its kind (`runner` in its payload, or a `runner:<kind>` label), so one run can hold
several kinds; `status.claimableByKind` counts parked launches per kind.

Tell the user who is executing the work, and report the toolchain in one line: the check
command, the integration branch, and the worker kind, model and effort (`config.runnerKind`,
`config.model` and `config.effort`; the defaults are `claude-opus-5-5` at `medium` for
`claude-code`, `gpt-6-astra` at `medium` for `codex`, and `anthropic/claude-opus-5-5` at
`medium` for `opencode`) with the source of each and, when the
daemon spawns Claude Code agents (`spawn`, or `mixed` after the claim window), the toolchains
whose commands agents may run, for example
"detected: npm test on main; workers claude-opus-5-5 at medium (default); agents may run npm and node".
For a `claude-code` run you may leave the kind out of the line, as above. For a `codex` run name
the kind, the sandbox, and the commit policy (`config.codex.sandbox`, `config.codex.commit`) and
omit the allow-list part, since Codex runs under its sandbox instead of an allow list, for example
"detected: npm test on main; workers codex gpt-6-astra at medium (file); sandbox workspace-write, daemon commits".
For an `opencode` run name the kind, the permission, and the commit policy
(`config.opencode.permission`, `config.opencode.commit`) and omit the allow-list part, for example
"detected: npm test on main; workers opencode anthropic/claude-opus-5-5 at medium (default); permission derived, agent commits".
When this session's subagents work the launches (`pull`), omit the allow-list part: workers
run under this session's own permissions.
When `config.model.applied` is false (a `runnerCommand` without the `{model}` slot), omit the
model part. A task can choose its own model or effort: `model` and `effort` in its payload, or
`model:<name>` and `effort:<level>` labels on its issue; `status.liveLaunches` shows what each
launch runs with (its `runner`, `model`, and `effort`). If `needsConfig` is not empty, resolve
it now (section 1b). Then call `status`. If no graph is loaded, say so and suggest the
`import` skill.

**Worker profile.** The `start` result's `confirmProfile` says whether the profile hold is
on. While it is on, the daemon launches no task whose model or effort would come from a
built-in default, and no worker can claim it. Before a graph is loaded: when
`confirmProfile` is true and `config.model.source` or `config.effort.source` is `default`, ask
the user now which model and effort the workers run with, naming the value shown as one
option; in `spawn` mode skip a key whose `applied` is false. With a graph, read
`status.profiles`, and read it again after every import. Each entry says what a group of
tasks that have not started will run with (`runner`, `model`, `effort`), where each value
comes from (`modelSource`, `effortSource`: `task`, `argument`, `file`, or `default`), and how
many tasks it covers (`tasks`); tell the user every entry in one line. An entry with
`held: true` is not launched: ask the user for the keys in `missing`, naming the entry's
value as one option. Apply the answer with `configure`: `model` and `effort` for the kind in
force, or the `claude`, `codex`, or `opencode` object for another kind. Do this also when the
user accepts the value shown, so that its source becomes `argument`. Never choose the profile
from the model of this session, and never without the user's answer. A lasting choice is
`model` and `effort` under `runner.claude`, `runner.codex`, or `runner.opencode` in
`orchestrator.yaml`; `runner.confirmProfile: false` there turns the profile hold off.

The configuration keys for the runner kinds, in `orchestrator.yaml`: `runner.kind`
(`claude-code`, `codex`, or `opencode`); `runner.claude.*` (`model`, `effort`, `commit`, `allowedTools`,
`deriveTools`); `runner.codex.*` (`model`, `effort` up to `ultra`, `sandbox`: `read-only`,
`workspace-write` (the default), or `danger-full-access`, and `commit`: `daemon` by default,
`agent` under `danger-full-access`); `runner.opencode.*` (`model` as a `provider/model` id,
`effort` up to `max`, `commit`: `agent` by default, `permission`: `derived` (the default) or
`allow`, and `dataDir`: `shared` (the default) or `launch`); and `budgets.prices`, the per-model token prices
(`{ <model>: { inputPerMTok, outputPerMTok, cachedInputPerMTok? } }`, USD per million tokens) that turn Codex token
counts into cost. A Codex launch without a price for its model counts in
`cost.unpricedLaunches` and its cost stays unknown, so `budgets.maxRunCostUsd` cannot stop it;
mention this when a codex run has a cost budget and no price.

A launch that ended with no usage recorded counts in `cost.unmeteredLaunches` (the digest's
`unmeteredLaunches`). Its cost is unknown and outside `cost.runUsd`, so `budgets.maxRunCostUsd`
cannot stop it. When the run has a cost budget and the count is above 0, name the count whenever
you report the run cost.

## 1b. Resolve what detection could not

When `needsConfig` names `checkCommand`, in the `start` result or in a later `wait` digest,
submitted work is held under `verifying` until a check command is set: no attempt is spent and
the sealed work is kept, but nothing is published. Never leave it unresolved while a task is
`submitted` without having asked the user. Look for the test command in `CLAUDE.md`, the
README, and the manifests in the repository root (`package.json` scripts, `Makefile` targets,
and their counterparts). When one is stated unambiguously, call `configure` with `checkCommand`
and tell the user the command and where you found it ("set checkCommand to `make check` from
CLAUDE.md"). Otherwise propose your best reading, or say you found none, and call `configure`
only with what the user confirms. `configure` also takes `capacity`, `allowedTools` (rules
appended to the derived list for spawned Claude Code agents, such as `Bash(docker:*)`),
`runnerCommand`, `runnerKind` (`claude-code`, `codex`, or `opencode`), `model` and `effort` (the worker
defaults of the kind in force, or of `runnerKind` in the same call, for launches prepared from
then on; effort is `low`, `medium`, `high`, `xhigh`, or `max`, and `ultra` is codex-only),
`codex` and `opencode` (`{ model, effort }` for that kind whichever kind is in force), `sandbox` (the codex
sandbox), `networkAccess` (`codex.networkAccess`, `true` or `false`, for launches spawned or
claimed after the change; it widens what a Codex worker can reach, so set it only when the user
says so), `permission` and `dataDir` (the opencode leaves), and `commit` (`agent` or `daemon`, the commit policy of the kind in force); a null clears an override so the value falls back
to the file, detection, or the default. The integration branch is start-only: pass `integrationBranch` to `start` before
the run holds any launch; a running daemon refuses it.

## 1a. Work the run with session subagents

When the mode in force is `pull` or `mixed` and the run can hold `claude-code` launches, run
the bundled workflow before the first `wait`. Do not start it for a codex-default run or an opencode-default run
(`config.runnerKind` is `codex` or `opencode`) unless the graph has tasks with `runner: claude-code` or
`status.claimableByKind["claude-code"]` is above 0: the workers claim only `claude-code`
launches, so they would find nothing and stop. Use a worker count no larger than the run's
`capacity` (from `status`), usually 2 to 4, and a run tag such as `work-1`:

Read `workflows/work.js` from the plugin directory (`<plugin dir>/workflows/work.js`) and pass
its whole text inline as the Workflow tool's `script` input, with these `args`:

```
Workflow({ script: "<the whole text of <plugin dir>/workflows/work.js>", args: { workers: 2, runTag: "work-1", capacity: <status.config.capacity.value> } })
```

Pass the script inline: the Workflow tool loads a `scriptPath` only from the working directory, a
directory added with `/add-dir` (or `--add-dir`), or a path it returned earlier in the session, and
the plugin lives outside those, so `scriptPath` with the plugin path is refused. Use
`scriptPath: "<plugin dir>/workflows/work.js"` with the same `args` only when the plugin directory
has been added with `/add-dir`. After one inline run the Workflow tool returns a saved script path;
a re-run with the same run tag may pass that path as `scriptPath`.

Each worker loop runs a cheap claimer agent (`claude-haiku-5-5` at `low` by default; pass
`claimModel` and `claimEffort` only when the user asks otherwise) that claims a launch, polling
up to three times with 90-second waits when nothing is claimable, then runs a worker subagent
on its brief in the prepared worktree with the launch's model and effort, reports through the
worker tools, and claims again. A loop ends when the daemon's work verdict for `claude-code`
(`workByKind["claude-code"].verdict` in the `wait` digest) is `finished`, `stalled` or `human`;
on any other verdict (`claim`, `standby`, `paused`, `idle`) it runs another claimer. Agents are labelled `claim
<workerId>` and `work <workerId> <taskId>`. Workers edit files in worktrees under the run
directory, outside the repository, so an `acceptEdits` session prompts for each file there
unless it was started with `--add-dir ~/.orchestrator`. The workflow runs in the background; do
not wait for its completion notice, monitor with `wait` (section 2). When the workflow has ended while launches are still claimable (a question was
answered after it stopped, or a task was retried), re-run it with the same run tag: a worker
with the same id claims its launch back. In `spawn` mode run no workflow; the daemon's agents
do the work and you only monitor.

Launches worked by this session's subagents record no usage with the daemon: the workflow posts
none, so once each ends it counts in `cost.unmeteredLaunches` and its cost is outside
`budgets.maxRunCostUsd`.

In a `pull` run whose `runner.profileEquivalence.mode` is `pull-equivalent` (section 1c), and
only when the user gives the workers' execution profile, add `executionProfile` and `claimKey`
to the `args`, for example `args: { workers: 2, runTag: "work-1", capacity: <capacity>,
claimKey: "<16 to 240 characters, new for this run>", executionProfile: { protocol: 1, runner:
"claude-code", inventory: [...] } }`. The workers then also take tasks that ask for `codex` or
`opencode` when the matrix maps them to a model in the inventory, each translated launch shows
one `profile warning` line before its worker starts, and each loop stops on its own preview
verdict instead of `workByKind["claude-code"]`. So the codex-default and opencode-default
exception above does not apply to such a workflow. Without a profile the workers claim only
`claude-code` launches, exactly.

## 1c. Provider profile equivalence

`runner.profileEquivalence` is off by default, and then nothing in this section applies: every
claim is exact and every spawn runs the task's own profile. Turn it on only when the user asks
for tasks to run on another provider. Never turn it on, and never relabel tasks, because this
session's provider differs from the runners the issues ask for: attaching a session changes
nothing.

- **Spawn preservation.** `spawn` and `mixed` runs never translate. Each task runs the runner,
  model and effort it asks for, whichever provider operates the run.
- **Pull substitution.** On the user's request, in a `pull` run, set the complete policy with
  `configure { profileEquivalence: { mode: "pull-equivalent", matrix: "coding-v1",
  allowLossyEffort: false, allowedTargets: [{ runner: "claude-code", provider: "anthropic" },
  { runner: "codex", provider: "openai" }] } }`. It replaces the whole policy (`null` clears the
  override), and an invalid policy is refused naming its field. An OpenCode target also needs
  `servingProvider` and `endpointPolicy` in its `allowedTargets` entry, a matching
  `endpointPolicies` entry and a selected `targets` cell (see the README). Set it before the import when
  you can: a launch parked before the policy stays exact-only (`legacyLaunch`).
  `config.profileEquivalence` in `status` reports the policy in force and its digest. Workers
  then take tasks that ask for another runner when the matrix maps them to a model they
  declare; the task's labels are not changed. Show the user each new entry of
  `status.substitutionWarnings` (task, requested and effective profile): a translation is the
  policy working, not a failure.
- **Execution profiles and model inventory.** Only a worker given an execution profile
  negotiates. For this session's workflow, pass `executionProfile` (runner `claude-code`) and a
  `claimKey` (16 to 240 characters, new for each workflow run) in its `args` (section 1a); the
  Codex/OpenCode work loop takes `--execution-profile FILE`, and the remote worker loop
  `ORCH_WORKER_EXECUTION_PROFILE`. The inventory lists the models and effort levels that worker is
  configured and authorized to run; OpenCode entries also name the serving route and its
  endpoint policy. The inventory narrows what a worker takes and never widens
  `allowedTargets`. Ask the user for the profile; never build it from this session's model or
  the claimer's. Setup and examples are in the plugin's README.md, "Provider profile
  equivalence".
- **Exact tasks.** A task labelled `profile-policy:exact` keeps its profile in every mode; an
  alternate worker's preview names it `exact-policy`, and a matching worker takes it.
- **Ineligible work.** A worker that cannot map a task is not given it. The task stays
  available to other workers and no attempt is spent. The worker's preview names the reason
  (`incompatible`), such as `missing-cell`, `unsupported-effort` or `lossy-effort-disallowed`.
  Report it, and change the policy only on the user's word.

## 2. Monitor loop

Loop on `wait` with `afterSeq` set to the `seq` returned by the previous call (omit it the
first time). Use `until` to wait for what matters: `question` when there is nothing else to
do, otherwise `any`. Each call returns within ninety seconds; call it again until the run
ends. After each return: first drain the tracker outbox (section 2a), then relay comment
answers (section 2b), then refresh the tracker when the digest has `trackerRefreshDue` (section 2d), then act on the digest:

- **openQuestions** non-empty: for each task, call `status` or `logs` only if you need
  context, then present the question to the user verbatim and wait for their reply. Send the
  reply with `answer`. Do not invent answers to questions that need a human decision. When the
  question's kind is `needsAccess` and it names a command (from `status`, under the task's
  blocked or waiting reason), offer three things: changing the configuration so launches
  prepared afterwards can run it, saying that the live agent cannot gain the change; running
  the command yourself on the agent's behalf in its worktree and sending the result with
  `answer`, which is what unblocks the live agent now; or answering with an alternative. The
  configuration change depends on the launch's kind (its `runner` in `status.liveLaunches`):
  for `claude-code`, a rule through `configure` (`allowedTools: ["Bash(<command>:*)"]`); for
  `codex`, a wider `sandbox` through `configure` (`workspace-write` from `read-only`, else
  `danger-full-access`, only when the user accepts it); for `opencode`, whose `permission: derived` rejects a command
  outside the derived rules automatically, `configure` with `permission: "allow"`, which lets
  every later opencode launch run any command. Do what the user picks.
- **needsConfig** names `checkCommand`: submitted tasks are held under `verifying` until a
  check command is set. Follow section 1b now; do not call the run slow or stalled.
- **profileHeld** non-empty: tasks are held until their model or effort is set. Follow the
  Worker profile paragraph of section 1 now; do not call the run slow or stalled.
- **runnerUnavailable** non-empty (`spawn` or `mixed` mode): a task's requested runner is
  provably missing (no adapter, or its executable is in no PATH directory). The task is held
  before launch without an attempt, or its parked launch is not spawned. Show each group's
  runner, model, effort, reason and held count with its `alternatives` (their `selectors`), and
  say that none is applied. Offer the missing-runner alternatives: install or log in to the
  runner, then call `status` with `refreshRunners: true`; apply an alternative the user picks
  by relabelling the issue with its selectors and importing again; or, if the user wants
  translation, switch to `pull` with `pull-equivalent` (section 1c) and start a worker with an
  execution profile. A runner reported `unknown` is never held; a later login failure arrives
  as a normal launch failure.
- **awaitingReview** non-empty: invoke the `review` skill for each milestone.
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
  spent). A launch held by this session's workers has no `pid` and is bound by its
  lease, `leaseTtlMs`, which is a start-time key: raising a stuck limit does not help it.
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

Between actions, give the user a one-line progress note: running, waiting, done counts, and
the deferred tasks with their blockers when there are any.

### 2a. Drain the tracker outbox

`status.ownershipPending` lists tasks waiting for assignment; drain these before expecting
claimable work. Use a daemon and drainer version that both support `assign`.

Call `outbox`. If `policy.enabled` is false or `effects` is empty, skip this section. Each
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

When `policy.answersFromComments` is true and the digest lists `openQuestions`: for each
task, list its issue's comments (GitHub: `gh issue view <url> --json comments`, which returns each comment's `id`, `author.login`, `url` and `body`; use `author.login` as the `author` and the `url` as the link; skip a comment whose `isMinimized` is true); ignore any
containing "— orchestrator run"; take the first
human comment posted after the latest marked comment that you have not relayed before; send it with `answer`, passing the comment's `author` (its writer's tracker identity: GitHub login, Linear user id, or Jira accountId) and `commentId`; remember that comment's id so you never relay it twice. If the daemon answers 403, the author is not in `policy.answerAuthors`: the comment is not
relayed, and you tell the user once, with the author and the comment's link, that they may relay
it by hand with `answer` (no `author`) or add the author to `tracker.answerAuthors`; remember its
id like a relayed one, and do not mention that comment again in later progress updates or your final summary. If the daemon answers 409, the task is no longer waiting or blocked (someone answered first): tell the
user and do not retry. Answers typed in this session still work; the first answer wins.

## 2c. Reopening a task

When the user asks to reopen a done or cancelled task, call `reopen` without `cascade`. If it
succeeds, report `reset`: the task and any milestones that were reset and will be reviewed
again at their next version. If it is refused with `blockers`, those started tasks depend on
it. Tell the user each blocker would be reset (killed if running, dropped if under
verification, reopened if done) and relaunched with a revision brief, and that the
integration branch is never rewritten. Only after the user agrees call `reopen` with
`cascade: true` and show the returned plan. If the refusal names a `publishing` task, wait a
moment and retry.

### 2d. Refresh the tracker

When the digest has `trackerRefreshDue: true` (`tracker.refreshMs` is set, the run has the root it was imported from, and the interval has passed on the daemon's clock since the last read or failed refresh), refresh the tracker once, then read a fresh digest (`wait` with `timeoutMs: 0`) before acting on it. `trackerImport` is the recorded tracker: the `importRoot` and `importOptions` the run was imported with, and `observed`, the daemon's record of what the last complete read showed of each issue, keyed by the tracker's own identity for it. The daemon compares; you never hash or compare anything. When the digest has `trackerRefreshMs` but not `trackerRefreshDue`, a refresh will come: nothing here is needed yet.

An observation of one issue is `{ updated, state, revision, title, description, parent, priority, blockers, labels, assignees }`: the last-updated value, the state, the tracker's revision or entity tag when it returns one, the title and description as the tracker holds them, the parent's identity when the issue is a child of the root, the priority as the import maps it, and the blocker identities, labels and assignees as lists. For an issue the tracker confirms is gone, it is `{ absent: true }`.

1. Read the observation of every key of `trackerImport.observed` and of the root's current children in one compact list query where the tracker has one (Linear: filter by identifiers; GitHub: one search or batched query; Jira: one `key in (...)` search), following every page and every connection's cursor, never one capped list of recent issues, which can miss an old or outside blocker. This covers every external blocker, in other repositories or projects too. The title, description, labels and assignees are part of this read: no tracker revision changes with every edit, so a description-only edit that keeps the timestamp shows only there. Use one lookup per issue only when the tracker has no list form. Keep what you read as `observed`, a map from identity to observation. Also read every `ref` in the digest's `trackerAcceptedBlockers`, the outside issues the operator accepted as a task's prerequisite, which the tracker may not link to the task, and include each in `observed` under its own identity.
2. An identity the tracker confirms is gone, deleted or unreadable to you is `{ absent: true }`; it does not stop the other issues from being compared. A failed call, a timeout or an incomplete page is not an answer: conclude nothing, call `tracker_refreshed` with `failed: true`, tell the user once, until a refresh succeeds, which read failed, and keep monitoring. The daemon retries one interval later and keeps `trackerImport.observed` as it was.
3. Call `tracker_refreshed` with `observed`. When the answer has `unchanged: true`, stop: do not read the root again and do not call `import_issues`. The list in step 1 is the whole cost of an unchanged refresh; it is not a second full import. A change caused by this run's own writes counts as a change, which costs one import that changes nothing.
4. When the answer has `unchanged: false`, read the root as the `import` skill does, after step 1 and never before, and call `import_issues` with `root` set to `trackerImport.importRoot`, `options` set to `trackerImport.importOptions`, and `tracker` set to `trackerImport` with `observed` set to what step 1 read plus, in the same shape, every issue the root read returned that step 1 lacks (such as an outside blocker newly added to a child, which must be checked from the next interval) without overwriting one already in `observed`, so a tracker edit cannot change the run's review gate, scope headings or in-progress policy and an edit made while you read is seen at the next refresh. When reading the root is incomplete, or `import_issues` returns an error instead of an `accepted` answer, call `tracker_refreshed` with `failed: true` and tell the user once. Include the records of every `trackerAcceptedBlockers` ref in the `issues` you pass, so a closed outside issue releases its task; `import_issues` keeps each accepted dependency whether or not the tracker links it. A compatible reload applies as for any re-import: a closed external blocker releases its dependents, and an edited started task gets its `payloadChanged` notice.
5. When the answer has `accepted: false` and `reasonCodes` includes `graphReadFailed`, nothing was refused: the daemon could not read the graph it was sent, and kept its previous record. Call `tracker_refreshed` with `failed: true`, tell the user once that the graph could not be read, and offer no stall choices. For any other `accepted: false` the graph is unchanged: normalize its `reasonCodes` and `reasons` into one sorted set and compare it with every set you already reported in this run; tell the user once for each set not reported before, naming each `reasonCodes` entry (for a new blocker on a started task, `depsChangedStarted`) and the choices the stall rule offers. Never apply the change yourself. A set reported once stays reported: do not name or describe that refusal again in any later message, including the closing summary when you stop the run or it finishes.

When `trackerRefreshDue` is absent, make no tracker read for this purpose.

## 3. Pausing and stopping

`pause` stops new launches while running work finishes; `resume` lifts it. `stop` shuts the
daemon down gracefully: agents keep running and are adopted on the next `start`. Only pass
`reap: true` when the user explicitly wants agents killed.

## 4. When the session ends

The run's state is durable. A launch held by one of this session's workers is handed back
when the session ends, with its branch kept and any uncommitted work committed on it; the
next launch is briefed to continue from that branch, and no attempt is spent. Parked
launches wait for the next worker. The daemon exits on its own after `daemon.idleExitMs`
(ten minutes by default) with no session attached and nothing live, records why in the run
directory, and comes back on the next tool call; `runs` shows every run with its daemon's
state or last exit. Tell the user they can come back and use the `run` skill again; nothing
is lost. Questions that nobody answers degrade to blocked after the configured wait and can be
answered later with `answer`.

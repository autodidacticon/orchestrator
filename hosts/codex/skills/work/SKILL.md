---
name: orchestrator-work
description: Work an orchestrator pull or mixed run with visible native Codex subagents in this chat, one fresh child per launch. Use when the user asks for visible workers, Claude Code pull-mode parity, or additional Codex workers.
---

# Work with visible Codex workers

You are the coordinator. Use native collaboration tools to spawn and monitor children in
this chat. The daemon owns task state, verifies submissions and publishes integration
commits. Read `../run/SKILL.md` for configuration, questions, tracker synchronization and
milestone review. Operator tools are `mcp__orchestrator_operator__<tool>`.

Pass `repo`, set to the absolute path of this session's working directory, on every
operator tool call, including calls in child prompts. Keep that repository fixed even
though each child works in a different launch worktree. Never print launch tokens or the
claim's environment in progress reports.

## Prepare

1. Check that native spawn, wait/list, message and interrupt tools are available. Read the
   current chat's `CODEX_THREAD_ID` using a shell command. Save it for `attach_session`
   after starting or finding the daemon in step 2.
   Do not guess identity from process ancestry or reuse a parent's ID in a child server.
   A missing tool, absent ID, rejected approval or incompatible daemon means no native
   claims: explain the prerequisite and offer the existing shell loop or spawn mode.
   Upgrade daemon, operator server and Codex SessionEnd hook together. See the Codex README.
2. Read `status`. Start the daemon if needed following the run skill. This skill is an
   explicit request to work natively: use `start { mode: "pull", runnerKind: "codex" }`
   for a new unconfigured run. Preserve a configured or running pull/mixed mode. If a
   running run is in spawn, switch only as requested by the user; never replace work
   another session holds. Call `attach_session` with the saved `threadId` and `repo`;
   require `nativeWorkers: 1` and the same returned session ID before claiming.
3. Resolve profile holds and `needsConfig` as the run skill describes. Confirm the available
   native models/efforts from the current spawn tool. The claim's resolved `model` and
   `effort` are authoritative, including task overrides. Never silently substitute a model.
4. Bound the worker count by the user's requested count (default daemon capacity), daemon
   capacity, and currently free native collaboration slots. Count this chat's existing
   children and other workers already holding the run. Do not assume an unlimited host
   pool. If the host gives no slot limit, launch incrementally and stop on its limit error;
   release any unstarted claim with `keep: true`.
5. Native children inherit this session's sandbox and tool permissions, not the daemon's
   Codex CLI settings. Their claimed worktrees must be writable under that policy. Prefer
   daemon commits, especially when linked-worktree Git metadata is protected. Do not change
   sandbox or network access implicitly. No standalone worker shell is needed.

## Claim and launch

Keep a table: task ID, launch ID, unique worker ID, child ID, model/effort and observed state
(starting, working, waiting, submitted, done, failed, released). Report changes concisely.
Use a unique run tag plus a monotone launch counter for worker IDs; never reuse a worker ID
while its previous launch is active.

For each free slot:

1. For an exact claim, call `claim { workerId, runner: "codex", access: "local", native: true, brief: false }`.
   The coordinator owns the claim; the child must never call `claim` or change runner mode.
   A 404 means consult `workByKind.codex.verdict`, not that the whole run is finished.
2. Validate the returned runner, worktree, briefPath, model, effort and lease. If the host
   cannot honor the profile or the claim lacks required data, call `release` with
   `keep: true` and the concrete reason, and surface it. Do not repeatedly claim that task
   until the prerequisite changes.
3. Spawn exactly one fresh native child, named for task and launch, using `fork_turns: "none"`
   (or the host's equivalent fresh context), `model: claim.model`, and
   `reasoning_effort: claim.effort`. Pass the prompt below with explicit claim values.
   Never follow up a completed child to execute another launch. Messages to a live child
   may deliver notices; resuming a completed child would invalidate whole-thread usage.
4. Keep the native task handle separate from the child thread UUID: some Desktop hosts
   return only a task handle from spawn. Obtain the UUID from the spawn result when present,
   otherwise wait for that child's first message reporting its own `CODEX_THREAD_ID`.
   Never use a task name as the UUID or guess it from ancestry. Immediately call
   `launch_bind_child { launchId, workerId, childId }`, then acknowledge the successful
   binding to the still-running child with a message that does not start a new turn.
   The child must wait for this acknowledgement before edits or submission, preventing a
   fast child from finishing before its launch is bound. If identity is unavailable after
   60 seconds, or spawning/binding fails, interrupt any child that was started, wait until
   it stops, then release with `keep: true`. Keep a pending cleanup entry if interruption
   fails and do not launch replacement work into that worktree.

### Negotiated native claims

When the user requests provider equivalence, use the run skill's policy setup before admission.
Use the authorized Codex execution profile, never this chat's model. Confirm the native spawn tool
supports the inventory's models and efforts. A native claim without a profile stays exact.
Spawn and mixed runs never translate, and `profile-policy:exact` preserves the issue's request.

1. After `attach_session`, call `claims_preview` with workerId, local access, runner codex and
   the executionProfile. Use this worker's verdict and eligible tasks, including tasks whose
   requested runner is Claude Code. Follow its recovery record first when a reply was lost.
2. For `claimWith: negotiated` or a pending/held negotiated binding, use one private random
   claimKey per worker (16–240 characters). Retain it for retries. Call `claim` with
   `native: true`, the same executionProfile, workerId, access and runner, and the claimKey,
   graphRev and policyDigest. Keep the key in the coordinator. On 202, wait retryAfterMs and
   repeat the identical claim on the same attachment. On stale revisions preview again. For an
   exact candidate use the exact native claim. A refusal or pending receipt cannot start a child.
3. On 200 verify the native coordinator, effective runner, model and effort. Surface the binding's
   translation warning once before spawning. Use the effective model and effort in the fresh
   visible child, then bind, renew, submit and collect usage as above.

### Child prompt

Fill every placeholder; send credentials only to the assigned child, not in visible summaries.

> You are worker <workerId> for task <taskId>, launch <launchId>. Work only this launch in
> <worktree>. Repository for every operator tool is <repo>. Your launch token is <token>.
> Read <briefPath> and repository instructions (AGENTS.md; CLAUDE.md only if no AGENTS.md).
> Do not claim, spawn further children, switch modes or work another task.
>
> First read your own `CODEX_THREAD_ID` and send it to the coordinator with your task and
> launch IDs, without credentials. Stay in this turn and wait for the coordinator's
> successful binding acknowledgement before edits or submission. Use bounded native
> waits for its message; if no acknowledgement arrives within 60 seconds, report the
> missing binding and finish without edits. Never substitute the parent's ID or a task
> handle for your UUID.
>
> Before editing, create then remove a uniquely named empty probe file inside <worktree>.
> If write access is denied, report the exact path and denial to the coordinator and finish
> without edits; the coordinator releases with keep. Do not widen permissions or work in
> the main checkout. Respect commitPolicy <commitPolicy>; for daemon commits do not run git
> add/commit. If agent commits are required but Git metadata is denied, stop and report it.
>
> Call launch_heartbeat with repo, launchId, token and meaningful progress, and poll
> launch_inbox between steps and while long commands run in the background. The coordinator's
> operator server renews the lease automatically; renewal is not progress. Honor config and
> nudge notices. On 401, revoked/cancelled notice or coordinator interruption, stop commands
> and edits immediately. Never continue on a lost lease or retry with another token.
>
> When a human decision is needed, call launch_block with seq 2, kind needsDecision (or
> needsAccess for a permission question), message and options, and
> tell the coordinator which question was opened. Keep polling the same question until its
> answer arrives; do not exit or manufacture an answer. A long-poll timeout is not revocation.
> The coordinator surfaces it in the current chat and calls answer. Include pending claim
> context <pending, or none> when resuming interrupted work.
>
> Implement the brief and validate its acceptance criteria. Submit through launch_report
> with kind submit, seq 1, a concise summary and acceptance evidence for every criterion; use
> noChanges only with evidence that the criteria already hold. A final message is not a
> submission. If a tool call times out, retry idempotently rather than write a fallback
> report file. On an actual rejected submission, explain the rejection to the coordinator.
> After accepted submission, finish with task/launch, evidence and report outcome. Do not
> take another task. The daemon verifies and publishes; do not declare integration complete.

## Coordinate until settled

Interleave native child waits with operator `wait` (use at most 15 seconds while children
are live). Read status after child completion and on meaningful events. The durable
`status.workers[].native` mapping supports recovery after compaction; never start a duplicate
child for an already bound launch. On a lost local child handle, inspect native child state
before deciding whether to interrupt/release.

- On `openQuestions`, surface the actual question, wait for the human reply and call `answer`.
  Keep other workers running and retain this coordinator's MCP attachment during the wait.
  Answer through the daemon; messaging a child is not an answer. A blocked/released task
  can be answered later and gets a fresh child when it is admitted again.
- On `awaitingReview`, use `orchestrator-review` against the current integration SHA and
  review version. Do not accept a milestone just because children returned final messages.
  Resolve profile and verifier configuration holds using the run skill.
- On native child completion, call `launch_usage { launchId, workerId }`. The server reads
  runtime history, checks identities/model, requires one completed turn and posts once.
  Retry `pending` with short bounded waits (up to 30 seconds). Keep unresolved collection
  in the table for another pass; report `unmetered` with its reason, never supply guessed
  counts or zero. Parent/coordinator tokens are not charged to launches. Mention unpriced
  and unmetered work alongside any cost budget, as the run skill requires.
- Check daemon task/launch status independently of usage and child prose. Submitted work
  waits for verification. A stopped/failed child whose task is still running or waiting
  must be released with `keep: true`, preserving work without spending an attempt. Prevent
  an immediate retry loop on permission/profile/setup failures; report the needed remedy.
- If a launch is revoked, cancelled, released or superseded, interrupt its child and stop
  its commands before starting replacement work. On user-requested interruption, interrupt
  owned children, wait for them to stop, and release still-held launches with keep. `pause`
  prevents new claims and lets existing work finish; it does not mean cancel.
- Follow `workByKind.codex.verdict`: `claim` fills free slots; `standby` waits through
  preparation/verification/dependencies; `human` handles questions/reviews; `paused` surfaces
  the reason; `idle` means no current Codex work (other kinds may still progress); `stalled`
  reports the roots; `finished` settles remaining children/usage then reports completion.
  A missing verdict means incompatible daemon: stop claiming and explain the upgrade.
  With an execution profile, use this worker's preview verdict for the next claim. A translated
  launch must bind to Codex before you spawn its child.

Stay with the interactive run until it finishes or needs the user's decision. Do not
promise unattended operation after the chat or app closes. Ending this coordinator's
session, closing its MCP transport or losing its process releases its claims with keep.
Ending a child affects only that child's attachment. Ancestry-only hooks cannot revoke
identified Codex attachments. For work that must outlive the host, use the documented
shell worker or daemon spawn mode explicitly.

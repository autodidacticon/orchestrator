---
name: orchestrator-work
description: Work the current chat's selected this-session destination in bounded batches of visible native Codex children, one fresh child per launch.
---

# Work with visible Codex children

Use the run skill to select or resume `this-session` in the owning chat. Pass the same absolute repository path on every operator tool call. If the user explicitly works an existing pull/mixed run without a selected destination, follow the [legacy pull instructions](references/legacy-pull.md). Selected destinations require the batch protocol.

## Receive and spawn

Call `mcp__orchestrator_operator__codex_ready_batch` with the local run's repository and capacity (up to 16, bounded by daemon capacity and native slots available for this run). Supply the authorized executionProfile when enabled. The server identifies this chat from the host metadata on the MCP request or the per-chat server environment. An incompatible server must be updated before working a selected native destination.

For each returned entry, invoke native `spawn_agent` once with its exact `name` as task_name, `fork_turns: "none"`, its model, and its effort as reasoning_effort. Deliver only this child's launchId, private bootstrap reference and repository in the prompt below. Never publish a private reference in progress, logs or summaries. A failed or ambiguous spawn response must go through daemon reconciliation. Never replay the spawn or reuse the child. The daemon fences startup failures, allocates replacement worktrees, renews bound leases and collects verified child usage.

When dependencies will unlock more work, one outstanding receive with waitMs can cover the transition during this active turn. End the turn on timeout. Do not periodically wake the parent or respond to routine child completion or progress. After an idle or unloaded chat is explicitly resumed, receive again in that same chat. Work stays queued through the disconnected interval. Use the run/review skills for questions, review and human decisions on the operator path.

## Fresh child prompt

> Work only launch <launchId> in repo <repo>. First call codex_bootstrap with repo, launchId and private bootstrap <bootstrap>. The tool uses the issuing child's host-provided thread identity; retry a pending startup response in this turn. Stop on denial. Only after successful binding, read the returned briefPath and repository instructions (AGENTS.md first). Work only in the returned launch worktree. Probe write access there before editing, honor commitPolicy, and use launch_block for access or human decisions. Never widen permissions or use another checkout. Read the private launch token from the worktree brief. Use launch_heartbeat and launch_inbox for progress and notices. Stop on revocation. Submit launch_report seq 1 with evidence for each criterion, then finish. Do not claim additional work, contact the parent, reuse this thread or launch other workers.

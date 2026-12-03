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

Instantiate the following prompt with the three values from the entry, JSON-escaping each substituted string. Pass the callable examples through to the child.

> Your first tool action is this functions.exec invocation (direct MCP clients invoke the named tool with the same arguments):
>
>     const launch = {repo: "<repo>", launchId: "<launchId>"};
>     const result = await tools.mcp__orchestrator_operator__codex_bootstrap({...launch, bootstrap: "<bootstrap>"});
>     text(result.content);
>
> Invoke it directly without listing tools. The host supplies your thread identity. Retry a pending result in this turn. Stop on denial or revocation. After binding, follow nativeBrief, or read briefPath if nativeBrief is absent. Read repository instructions (AGENTS.md first), work only in the returned worktree, probe write access there, and honor commitPolicy.
>
> Use repo and launchId on every lifecycle call. In functions.exec the names below are methods of tools.mcp__orchestrator_operator__* (for example tools.mcp__orchestrator_operator__launch_report). launch_heartbeat adds {progress}, launch_inbox takes the launch identifiers alone, and launch_report adds {kind: "submit", seq: 1, summary: "changes made", tests: ["command and result"], acceptance: [{criterion: "1", evidence: "verification for criterion 1"}]} with one entry for every criterion. Use your bound identity. If the installed server requires a token, extract only the token field from the private worktree brief inside the calling tool invocation and pass it without displaying it. Check notices after long steps and honor the brief's lease schedule. Discover only an individual operation when additional fields are needed, including launch_block for access or human decisions. Stop on revocation. Finish upon accepted submission. Do not claim more work, contact the parent, reuse this thread or launch other workers.

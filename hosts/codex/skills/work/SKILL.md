---
name: orchestrator-work
description: Work the current chat's selected this-session destination in bounded batches of visible native Codex children, one fresh child per launch.
---

# Work with visible Codex children

Use the run skill to select or resume `this-session` in the owning chat. Pass the same absolute repository path on every operator tool call. If the user explicitly works an existing pull/mixed run without a selected destination, follow the [legacy pull instructions](references/legacy-pull.md). Selected destinations require the batch protocol.

## Direct batch invocation

In the chat that owns the selected Codex `this-session` destination, make the authenticated ready-batch call your **first dispatch action**. When these instructions are already supplied, invoke the call directly without rereading the skill or enumerating tools. In a direct MCP client call `mcp__orchestrator_operator__codex_ready_batch` with the same arguments. In `functions.exec` use:

```js
const result = await tools.mcp__orchestrator_operator__codex_ready_batch({repo: "<repo>", capacity: 1});
text(result.content);
```

Replace `"<repo>"` with the JSON-escaped absolute path of the selected repository. Replace `1` with the available capacity for this run, bounded by 16, daemon capacity and free native child slots. With no free capacity, defer the receive. Add `executionProfile` with the authorized profile object when enabled. For a bounded wait add `waitMs` in milliseconds. The server authenticates the calling chat from host metadata or its per-chat environment. Stop on denial. An incompatible server must be updated before working a selected native destination.

Spawn only entries in a successful batch. An empty batch authorizes zero spawns. For each entry, invoke native `spawn_agent` once with its exact `name` as task_name, `fork_turns: "none"`, its model, and its effort as reasoning_effort when supplied. Instantiate the full Fresh child prompt below with this entry's launchId and private bootstrap reference and the repository used in the call. Never publish a private reference in progress, logs or summaries. A failed or ambiguous spawn response must go through daemon reconciliation. Never replay the spawn or reuse the child. The daemon fences startup failures, allocates replacement worktrees, renews bound leases and collects verified child usage.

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
> Use repo and launchId on every lifecycle call. In functions.exec the names below are methods of tools.mcp__orchestrator_operator__* (for example tools.mcp__orchestrator_operator__launch_report). launch_heartbeat adds {progress}, launch_inbox takes the launch identifiers alone, and launch_report adds {kind: "submit", seq: 1, summary: "changes made", tests: ["command and result"], acceptance: [{criterion: "1", evidence: "verification for criterion 1"}]} with one entry for every criterion. Use your bound identity. If the installed server requires a token, extract only the token field from the private worktree brief inside the calling tool invocation and pass it without displaying it. Check notices after long steps and honor the brief's lease schedule. Discover only an individual operation when additional fields are needed, including launch_block for access or human decisions and launch_prerequisite when the task cannot proceed until another task or an outside issue is done. Stop on revocation. Finish upon accepted submission. Do not claim more work, contact the parent, reuse this thread or launch other workers.

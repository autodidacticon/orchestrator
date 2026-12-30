## Why

A worker that finds its task first needs another task or an outside issue could only return free-text follow-ups or block with a question. A started task cannot gain a dependency (`depsChangedStarted`), so the discovery stayed outside the graph, and the task kept its slot and scope while it waited.

## What Changes

- Add a `prerequisite` agent operation (MCP tools `prerequisite` and `launch_prerequisite`). It names a task of the graph or an outside issue and says why.
- The launch's work is sealed as for a submit. The task becomes `blocked` with the new kind `needsPrerequisite` naming the prerequisite, so its lease, capacity and scope are released; no attempt is spent; the sealed commit rides in an `interrupted` carry so the resumed brief names the branch.
- A pending `dependency` proposal records the edge with its provenance (the task, the launch, the prerequisite and the worker's reason). Accepting it commits the dependency to the active graph together with the approval, makes an outside issue an open external node, leaves the editable graph input unchanged (every load derives the edge from the accepted proposal), and returns the task to `unstarted`, so it waits for the prerequisite and then resumes from its branch. Rejecting it leaves the task blocked.

## Impact

- Capabilities: `agent-protocol` (ADDED `Prerequisite found`); `operator-control` (ADDED `Dependency proposals`).
- Code: `src/state/{status,store,transitions}.ts`, `src/loop/orchestrator.ts`, `src/operator/{routes,mcp-server}.ts`, `src/agent/{api,mcp-shim,server}.ts`, `src/brief/compose.ts`, `src/toolchain/tools.ts`, `src/health/progress.ts`.
- Tests: `test/slice/prerequisite.test.ts`.

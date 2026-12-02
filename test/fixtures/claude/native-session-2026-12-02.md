# Claude Code native session smoke

On December 2, 2026 UTC, an interactive Claude Code 2.1.333 session loaded the checkout's Claude plugin using `--plugin-dir`. It ran `/orchestrator:run --destination this-session graph.yaml` in a fresh Git repository with its own ORCH_HOME, Claude configuration and daemon. Capacity was two. A and B were independent. C required both. The worker model was Claude Sonnet 4.6 with medium effort. Workers inherited the session's accept-edits permission mode. The daemon committed each worker's changes and verified them with `git diff --check`.

| Task | Native agent ID prefix | Prepared worktree prefix | Native spawn UTC | Daemon publication UTC | Published file / commit |
| --- | --- | --- | --- | --- | --- |
| A | a7143379 | 58a99c6f | 05:32:46.091 | 05:33:09.972 | A.txt / c3e3e73 |
| B | a7671d16 | b8093f58 | 05:32:46.184 | 05:33:06.224 | B.txt / 77b9ff3 |
| C | a8e77cd2 | 7e3d1ae2 | 05:33:10.176 | 05:33:29.244 | C.txt / bac9583 |

The existing session's `/tasks` panel showed “2 background agents” and both “B running · Sonnet 4.6 (medium)” and “A running · Sonnet 4.6 (medium)”. Its host spawn log supplied the native IDs. Each matched the child bound in the isolated daemon's launch row. Each published commit added only the named marker file containing its task ID. B completed before A. C started after A and B published.

Each launch had one `dispatch.spawning`, one `dispatch.confirmed`, one `launch.childBound` and one `launch.usage` event. Each worker submitted its own evidence over the operator MCP connection. Three native completion events reached the module. Counting distinct assistant API message IDs with usage in the session and its three child transcripts gave seven per worker and zero in the parent. There were no additional agent transcripts, claimer, releaser or coordinator model calls. Paths, tokens, private offers, session IDs and full child IDs are omitted.

# Native Codex workers: investigation, 2026-11-27

Evidence for GitHub #167 (Claude Code pull-mode parity). This is a probe report,
not the native worker-loop implementation.

## Versions and scope

- Desktop runtime: `0.171.0-alpha.13.2`, reported in this chat's thread metadata.
- Installed CLI and the separate app-server probe: `codex-cli 0.171.0`.
- Orchestrator package: `0.7.0`; source examined at
  `0b043319a33e96abcd2c7f15945cbea36c2bbb6c`.
- Two native child agents in the existing desktop chat exercised an isolated
  pull-mode daemon, followed by a third disposable claim. No product task was claimed.
- Native children inherited the desktop's managed filesystem policy. It permits the
  project and temporary directories, but not the daemon's home-directory worktrees.
- Dates in this report use America/Chicago. Raw event timestamps below are UTC.
- Full visual acceptance of the CLI TUI and desktop agent views, a mixed-profile graph,
  human question/review flow, and session-close recovery still belong to implementation.

## 1. Can children use the operator MCP tools? Yes, in this desktop host

Children A and B each called `claim`, `launch_heartbeat`, and `launch_inbox`
successfully (HTTP status 200). A also called `launch_log`. Each submitted a
`noChanges` report with acceptance evidence through `launch_report`; both reports
were accepted, and the daemon marked both tasks done.

Each call passed the disposable main repository as `repo`. The children had
separate operator-server processes and separate attachment IDs. They were not
sharing the coordinator's MCP attachment. The server's `claim` implementation
registers its own attachment and includes its ID in the HTTP claim.

This verifies inherited tool availability and the configured approvals of this
desktop session. It does not prove every independently configured CLI MCP approval
policy. Do not print complete claim responses when collecting evidence: credentials
also appear under the nested runner environment, not only the top-level token.

## 2. Can children write outside the session cwd? Yes, within granted roots

A's single default-sandbox write to its claimed worktree under the run directory
failed with `Operation not permitted`. No escalation was attempted by A.
A could write, stage and commit in a separate linked worktree under `/private/tmp`,
which was already an allowed root. Cwd is not the permission boundary.

A separate real-CLI test used:

```sh
codex exec --ignore-user-config --json --ephemeral \
  -s workspace-write --add-dir <disposable-run>/permission-probe \
  -C <disposable-repo> '<spawn one child; child writes granted to the added directory; wait>'
```

The child wrote `granted\n` outside the cwd and outside the default temporary roots.
The CLI exited 0. The parent was instructed not to perform the write itself.
This confirms a narrow added-directory grant is sufficient for that file write;
`danger-full-access` is unnecessary.

Implementation should grant the specific run's worktree directory before starting
native workers, and retain daemon commits when Git metadata is protected.
The positive Git commit probe used a temporary repository whose metadata was writable;
it does not prove that adding a worktree alone allows commits into a protected main
repository's `.git`. Desktop configuration of an equivalent additional writable root
still needs a host-specific path and acceptance test. A child's `spawn_agent` call
has no cwd or sandbox override.

Two attempted `codex sandbox` probes were inconclusive: this CLI requires a named
permission profile for that command. Their exit-2 results are not permission evidence.

## 3. Does a child survive the parent turn? Bounded app-server evidence says yes

A fresh `codex --disable hooks app-server --stdio` was initialized using the locally
generated protocol schema. The coordinator was asked to spawn one child, then return
its final response immediately without waiting. The child slept 12 seconds and wrote
a marker with its own thread ID and a timestamp.

- Parent `turn/completed` observed: Unix `1795839347.625278`.
- Child marker timestamp: Unix `1795839372`.
- The child wrote approximately 24.4 seconds after the parent's completed turn.
- The app-server process and its connection were kept open until the marker arrived.

This proves that parent-turn completion does not by itself terminate the child in
that app-server configuration. It does not prove survival after closing the desktop,
the terminal, or the server, nor indefinite idle operation. The probe terminated its
server after observing the marker; it did not wait for the child's final accounting.
The native desktop probes also demonstrated repeated bounded waits and heartbeats.

The coordinator should use bounded waits and keep monitoring while work is active.
A one-hour `wait_agent` limit is a tool contract, not evidence of an hour-long tested
lifetime. Session-close behavior needs a separate end-to-end case after fixing item 4.

## 4. Are attachments safe under the shared desktop process? No

The coordinator and both children had distinct MCP server/launcher process chains,
but all chains contained the same desktop Codex process:

```text
coordinator: MCP -> npm launcher -> node -> Codex desktop process -> app
child A:     MCP -> npm launcher -> node -> same Codex process -> app
child B:     MCP -> npm launcher -> node -> same Codex process -> app
hook:        hook -> same Codex process -> app
```

An initial child completion did not immediately revoke its sibling: B still held
its launch after A submitted and ended its turn. Later, however, actual
`operator.attachmentEnd` events with `reason: other` and a shared Codex parent
ended multiple attachments.

A second probe held a live claim C while B returned a final response without tools.
The durable daemon log establishes this ordering:

| Event sequence | UTC time on 2026-11-28 | Observation |
| --- | --- | --- |
| 57 | 04:18:40.734 | C heartbeat accepted |
| 58 | 04:18:44.971 | Actual hook posts ancestry `[hook, shared-codex, app, app-parent]`, reason `other` |
| 59–63 | 04:18:44.971–04:18:45.032 | Coordinator attachment ends; C is released with `keep: true`; C's attachment ends |
| 67 | 04:19:02.596 | Child's later call re-registers its attachment, but its old launch credentials return 401 |
| 68–69 | 04:19:10.519–04:19:10.520 | Deliberate replay of the earlier ancestry ends the re-registered attachment |

**The real hook revoked C about 26 seconds before the deliberate replay.** The
replay is not the cause of that live-launch revocation. The hook payload lacks a
thread/session ID, so it cannot establish which chat caused the original hook.
There were no nested Codex CLI invocations during the passive C/B observation.

The cause is visible in `src/runs/ancestry.ts:sessionEndMatches`: the nearest
shared PID at position 1 or 2 matches every such attachment. #143 prevents a nested
CLI below an additional shell from matching its outer session; it does not separate
chats that share the desktop Codex process.

`hosts/codex/hooks/session-end.mjs` reads `reason` from stdin but discards
`session_id` and posts only `pids` and `reason` to every live daemon.
Existing versioned fixtures in `test/fixtures/codex/plugin-probe/results.json`
already show `session_id` in Codex SessionEnd input. Its availability and meaning
must be confirmed for the current desktop host before relying on it.

**Required before enabling native workers:** bind attachments to a stable Codex
thread/session identity, preserve that identity in hook notifications, and define
explicit parent/child cleanup. Keep ancestry handling only where it is unambiguous.
Add a regression with two child attachments and a coordinator under one common
Codex PID, including a delayed hook and a live sibling claim.

## 5. Can usage be attributed? Yes for these persisted child records; integration needed

Each desktop child had its own thread row and rollout. Its runtime-authored
`token_usage_record` entries contained `thread_id`, `turn_id`, `session_id`,
`root_turn_id`, `response_id`, per-response `usage`, and cumulative turn/thread usage.
The final `event_msg/token_count` also contained cumulative and last usage.

For A's first turn, 12 unique response records summed to 332541 input, 309120 cached
input, and 1687 output tokens. For B's first turn, 13 records summed to 459100 input,
419456 cached input, and 2060 output tokens. Each sum equalled the final thread
total captured before any follow-up turn. Cached input is a subset of input; reasoning
output is already included in output. Do not add those subsets again.

Those measured totals were posted to each corresponding completed scratch launch
through `POST /v1/launches/:id/usage` with its worker ID. Both first posts returned
`recorded: true`; both identical repeats returned `recorded: false`.
Existing price and budget behavior is covered by the targeted worker-usage tests.

The MCP `launch_report` schema has no usage field, and the operator server exposes
no `launch_usage` tool. An implementation needs a collector/helper and a supported
posting surface. Never derive token counts from the worker's prose.

The locally generated app-server schema includes `thread/tokenUsage/updated`,
with thread ID, turn ID, last and total counts. In the lifetime probe the connected
parent stream delivered usage for the parent only; child subscription was not tested.
Schema presence does not prove access to child notifications.

Prefer one fresh child per claimed launch so model/effort, lifecycle and usage
boundaries coincide. Reusing a child requires turn/response-level allocation;
whole-thread totals become incorrect after a follow-up. Read final settled records,
deduplicate by response ID, and treat missing/incompatible records as unmetered.
The rollout format and local database are version-sensitive; a supported runtime
event API is preferable if the host exposes one. Root/coordinator usage stays separate.

## Implementation sequence

1. Fix and regression-test thread-scoped attachments for shared desktop processes.
2. Establish host-specific writable worktree grants and retain daemon commits.
3. Have the coordinator claim a launch, spawn a fresh child with that claim's model
   and effort, and maintain a task/launch/worker/child mapping. This is a simpler
   starting point than the archived design's long-lived child claim loops.
4. Add authoritative child usage collection and an idempotent posting surface.
5. Build the coordinator loop around `workByKind.codex.verdict`, heartbeat/inbox,
   human questions and milestone reviews, then run #167's full parity acceptance.

## Validation and remaining limits

```sh
ORCH_TEST_PG=off npm test -- \
  test/loop/attachments-nested.test.ts \
  test/slice/worker-usage.test.ts \
  test/host/work-stop.test.ts
```

All 3 files and 15 tests passed. The first sandboxed attempt failed during PostgreSQL
setup; the successful run disabled PostgreSQL (irrelevant to these files) and allowed
the tests' disposable loopback servers. These are existing tests; their success does
not cover the newly observed shared-process attachment case.

The disposable daemon was stopped after finishing A/B and cancelling the re-parked C.
No production loop, permission setting, or hook was changed by this investigation.


# Desktop native batch acceptance, December 1, 2026 (Chicago)

The same open Desktop chat received A and B, spawned two visible native workers, then received C after both prerequisites verified and spawned a third. The isolated graph ended with all three tasks done. The daemon read and recorded verified child-only usage for each.

## Coordinator trace

The fixture operator explicitly resumed chat `01a2353f-baf9-7b02-ab68-d3a5b2b8c910` to start this final graph. This was an operator-assisted transition. Its one turn was `01a23544-dc9f-7972-bb66-20bcdd8270eb`. Times below are UTC on December 2.

| Time | Model action | Reason |
| --- | --- | --- |
| 05:40:35.108 | Turn started | Explicit fixture resume |
| 05:40:39.360 | Receive | Obtain the first bounded batch |
| 05:40:45.732 | Native spawn | A at its offered profile |
| 05:40:53.471 | Native spawn | B at its offered profile |
| 05:41:00.128 | Receive | Outstanding receive delivered C in the active turn |
| 05:41:10.250 | Native spawn | C at its offered profile |
| 05:41:14.494 | Turn completed | Finish after the last spawn |

The runtime recorded six distinct model responses in that turn, five tool calls, and zero per-launch coordinator claims, acknowledgements, messages, renewals, status reads, releases or usage collections. The two receives are counted separately from the three native calls. There was no operator intervention between the two waves.

The parent's native activity stream recorded three starts and three completions. A and B completed at 05:41:00.423 and 05:41:04.324 while the parent turn was active. Two inter-agent notifications during dispatch had `trigger_turn=false`. C's completion at 05:41:21.482 updated the already-completed parent turn. No additional parent turn started through 05:41:48 UTC. There were zero periodic idle turns and zero turns solely for child completion. No receive timed out in this trace.

| Task | Launch | Verified native child |
| --- | --- | --- |
| A | ab04e61f-abff-44df-b4ea-737f2a7d4f16 | 01a23545-0e33-79b1-b39b-6da443dcebe3 |
| B | 8a488493-b0e3-4f26-b905-f1b0cc2f385f | 01a23545-2bb2-75c0-bf5b-c62a976768ae |
| C | ef188b75-2c3d-4c66-8050-c8e8e2ee23a2 | 01a23545-6ded-7a33-849a-905156539039 |

Each child ran one fresh turn at gpt-6.2-sol / low. All three established actual Desktop runtime parentage, spawn name, UUID and first-turn profile before the driver disclosed the worktree. Each read its brief and submitted its own no-change fixture report. The chat's three SubAgentActivity records for starts establish distinct native workers. The [December 2 Desktop capture](native-batch-desktop-done-2026-12-02.png) shows all three launch IDs from the table in the same Subagents panel under Done. The capture was taken after completion (0 active, 66 done across the chat). The timestamps above establish the two waves.

## Reproduction and transport boundaries

From this checkout run `ORCH_TEST_PG=off node --import tsx test/fixtures/codex/native-batch-driver.mjs serve`. In an authorized disposable coordinator chat run the same script with `receive <spool>`. Spawn one fresh child per offered entry using its name, model and effort. Have each child run the script with `work <spool> <launchId> <bootstrap>`. Receive a second time in the same turn, spawn the dependent child and finish. Keep the spool and references private.

The driver uses a disposable Git repository, SQLite store, the production dispatch/bootstrap/supervision functions, real host rollout files, the normal report and verification lifecycle, and a private local file transport. In the Desktop trace each receive is a shell tool invocation. The installed operator plugin did not expose the newly implemented tools. A separate integration test exercises actual stdio MCP parent and child servers and loopback HTTP, including host-thread environment forwarding at the server boundary. Loading the updated package into an installed Desktop plugin and verifying the host supplies CODEX_THREAD_ID to its MCP process remains an installation-level check.

An earlier fixture used a five-second lease and exposed expiry before the child could bind. The fix renews unconfirmed launches during the bounded startup interval. An operator then resumed the same chat for a successful retest, and again to begin the final graph above. Neither transition counts as an automatic wake.

The installed host's [idle and disconnected measurements](desktop-ready-batch-2026-12-01.md) establish explicit same-chat resume. The daemon rechecks durable eligible work on each receive. No unattended wake of a completed chat was demonstrated. On a bounded receive timeout the host may resume inference once to handle the empty result. The work skill ends there without starting another polling cycle. Spawn-only behavior across such a timeout remains unverified.

# Codex Desktop ready-batch probe, 2026-12-01

**An outstanding tool invocation delivered the next batch. An idle or unloaded chat required explicit resume in this experiment.** Child completion updated native activity on a completed turn. It did not start another turn in the observation window.

The Mac app reported bundle ID `com.openai.codex`, version 26.1120.50957 (30866). Its bundled CLI and runtime history reported 0.171.0-alpha.13.2, originator Codex Desktop. The installed orchestrator-codex plugin manifest reported 0.8.0. The separately installed command-line client reported 0.171.0. Only the Desktop sessions supplied native parentage evidence.

## Redacted transcript

Each independent disposable repository used the real orchestrator, SQLite store, pull claims, report and verification lifecycle, and eligibility preview. A and B could start together. C depended on both. The experiment used a local file projection and a bounded reader in a Desktop tool call to transport the preview. The projection contained only eligible IDs, durable sequence and claim IDs by task. TCP listen was denied in the worker sandbox. This measures the host handoff and exercises real claim semantics, without claiming that the installed plugin already offers a production ready-batch tool.

| Fixture and host state | Observed actions and results |
| --- | --- |
| Active Desktop chat | Thread `01a234ee-ddd7-7f21-8dd7-4029d6c5488e` read A,B at 7. Claiming them left an empty preview at 9. A 25 ms read timed out. Another reader stayed outstanding while an independent producer submitted both prerequisites. That invocation returned C at 20. The parent model made one tool call for the outstanding read. |
| Completed turn, disconnected reader | Native fixture chat `01a234f1-1a24-7c50-b272-19e99ff10dc4` read A,B at 7 and finished its turn. Following the empty preview at 9, a 30 s reader was interrupted before publication. C subsequently appeared at 20. Desktop reported the fixture chat idle. |
| Closed fixture chat | The Desktop archive operation on the same fixture UUID returned true. A fresh graph published C while the chat was archived. Desktop reported `notLoaded`. Unarchiving and explicitly resuming the original chat made one new parent turn. It recovered C from the disconnected graph using its original cursor 7 and from the archived interval using 9. Both reads returned 20 immediately, before another event. The application itself stayed open. |
| Timeout overlaps publication | Three concurrent reads followed the empty preview at 9. Publication started while the reads ran. The 80 ms and 300 ms readers timed out, the 3 s reader returned C at 20. Reattaching at 9 with zero wait immediately returned C at 20. |
| Idempotent claim | In all four graphs two calls claimed C with the same worker identity. They returned the same launch ID. Each graph recorded exactly three claim events, A,B,C, and ended this check empty at 21. |

The cursor identifies a durable feed position, not a delivery receipt. The reader accepted pending work even at the caller's current cursor. A timed-out reader retained its prior acknowledged cursor. The fixture producer refreshed the projection explicitly after publication. The console driver supplied fixture reports and exercised the claims, so the results do not assert that an idle model claimed anything.

## Native child identity and UI

The active parent invoked native `spawn_agent`; the response contained only the task path ending in `/idle_batch_fixture`. The child read its own `CODEX_THREAD_ID`, returned the UUID above, and its runtime origin recorded `thread_spawn.parent_thread_id` equal to the active parent's UUID. The real launch coordinator separately acknowledged the active parent's own binding before this experiment began. The November 28 installed Desktop UI capture shows three completed native children and supplies visual corroboration of that host workflow. It is an earlier capture, not an image of the December fixture. [Desktop Subagents panel](desktop-native-2026-11-28.png) · [Capture provenance and binding handshake](desktop-native-2026-11-28.md)

Desktop's chat-status API returned `idle → notLoaded → idle` for the fixture UUID across archive and explicit resume. The two completed fixture turns began at 04:09:05.908 and 04:10:32.408 UTC on December 2 (December 1 local). The second turn spawned a native leaf with task path ending in `/completion_signal`, runtime UUID `01a234f2-a6aa-7c10-ac33-440f9231bfd4`, and the fixture chat as its parent. The parent turn completed at 04:10:50.138. The leaf finished at 04:11:17.302. At 04:11:17.303 the parent recorded `SubAgentActivity(kind=completed)` against the already-completed turn. The Desktop status remained idle, and the parent history contained no additional turn start through 04:13:11 UTC. [Redacted runtime records](desktop-ready-batch-2026-12-01.json) The active grandparent received the fixture chat's final answer in its mailbox. Neither an activity record nor a mailbox notification is a ready-work subscription.

## Adapter contract

| Action | Execution and accounting |
| --- | --- |
| Verify dependencies, persist eligibility, examine the durable cursor, reconcile pending work, renew existing claims | Daemon or attached plugin code can do this between model turns. Renewal requires a live transport and an authorized lease. |
| Deliver into an active parent wait | One outstanding model tool call covers arbitrary internal checks until timeout. Returning a nonempty batch resumes the existing model turn. A later wait requires another parent invocation. Do not create periodic empty parent turns. |
| Spawn native visible children | An active parent model invokes the collaboration action per child on this build. Sending a task name or forking history cannot supply the child identity or eliminate native spawn calls. Obtain the child's own UUID and confirm the binding before it can edit. Batch the work discovery independently of those child actions. |
| Deliver while the parent is idle or unloaded | Advertise operator-assisted resume. Preserve eligibility, saved cursor and claim identity. On explicit same-chat resume re-read pending work immediately. A different chat must establish its own authority. Do not hold a new child lease merely to await a disconnected parent. |
| Retry after a lost response | Revalidate the eligible set and reconcile existing reservations and child bindings. Reuse the stable claim identity. A duplicate claim test alone cannot prove once-only native spawning after an ambiguous spawn response. |

The installed Desktop binary's experimental App Server JSON schema listed `thread/start`, `thread/fork`, `thread/resume`, `turn/start`, `process/spawn` and MCP calls. None of the client request methods declared a native child spawn under an existing active Desktop parent. Attached forks have their own source/ownership semantics. An explicit caller starting a turn still consumes coordinator inference. No documented or measured background plugin bridge from daemon publication to the idle parent was established. Downstream code must treat unattended second-batch delivery across completed turns as unavailable unless a future host supplies and demonstrates it.

## Reproduction

From this checkout after dependency installation, start `node --import tsx test/fixtures/codex/desktop-ready-batch.mjs`. Read its printed snapshot using `node test/fixtures/codex/desktop-ready-reader.mjs SNAPSHOT 0 1000` in the target Desktop chat. Send `claim-first` on the driver stdin, then read again with cursor 9 while another terminal sends `publish` on that same stdin. For recovery, expire or interrupt the reader before publication, then read at the previous cursor. To test an unloaded fixture, archive only the disposable chat, verify its Desktop status, publish, unarchive, and explicitly resume it. Use `claim-C-twice` to assert one durable C claim and `quit` to close and clean the temporary repository. No external tracker, live run or provider credentials are required by the graph driver.

# M26 destination acceptance

The graph has independent A and B and a dependent C. The gate remains **open**. The installed Codex path published all three results in one parent turn. The operator accepted the single final model response after a bounded empty receive, provided it ends the turn with zero tool calls, zero spawns and no renewed polling. The December 3 Desktop capture verifies all three workers in the installed public run. C’s submission in that run received HTTP 401, leaving its publication pending.

## Results on December 2, 2026

The fixture used orchestrator 0.8.0 on base `e704694fc0e5e0f63ba9e94dc40a928a952efe4e` with this change, Node 26.13.1 and Git 2.55.0. Each destination used its own disposable repository. Fixture-specific task profiles and temporary release signals make graph hashes differ. The JSON records include the graph revision, launch base, worker identity, workspace and publication for that run. Paths beginning with `<tmp>` preserve the actual fixture directory and relative layout.

| Destination and host | Execution and visibility | Integrated results |
| --- | --- | --- |
| Headless | A standalone CLI exited. Three scripted provider processes ran in prepared worktrees. After daemon restart, B retained its PID and A recovered into a new launch. C remained absent after A published until B also completed. | Three distinct commits. Final usage events came from Claude Code, Codex and OpenCode adapter fixtures. Lost A has an explicit missing-usage reason. [Process and publication records](2026-12-02/headless.json) |
| Remote pool | The public CLI selected a pool against a real daemon with the graph already loaded, then exited. Two local replica processes cloned a bare origin into separate caches. Neither worker received a local worktree or native attachment. | A and B ran concurrently and published to origin once each. C began after both. The scripted replicas supplied no final usage. [Replica, clone and publication records](2026-12-02/remote-pool.json) |
| This session, Claude Code 2.1.333 | The December 2 installed Claude Code check started the same graph from the public slash command. The stock tasks panel displayed A and B as background agents. Seven distinct usage-bearing assistant messages per child and zero in the parent. | A.txt, B.txt and C.txt were published in the recorded commits. The report preserves worker and worktree prefixes. Raw token quantities and a disconnect interval were not retained. [Installed Claude Code observation](../claude/native-session-2026-12-02.md) |
| This session, OpenCode 1.18.30 | The stock TUI navigated from the existing parent to the child's submitted response. The fixture called the native run tool, used production MCP, three real child sessions, and a deterministic local model endpoint. Each child wrote its actual cwd into its own task file. Six worker inference requests, zero parent requests. | A, B, C each published once. Each child reported 22 input and 6 output tokens from the scripted provider. [TUI, session IDs, worktrees and SHAs](2026-12-02/opencode-gate.json) |
| This session, Codex | The app-server bundled in macOS Desktop build 30866 (CLI 0.171.0-alpha.13.2) loaded an installed copy of the plugin in a disposable home. Real model inference, native spawning, production MCP, local daemon and runtime identity verification all ran in this one fixture. Desktop's panel was not opened for this run. | A.txt, B.txt and C.txt were requested. Three submissions published under separate SHAs, and the daemon recorded verified child usage. [Installed graph and parent trace](2026-12-02/codex-installed-live.json) |

The [December 2 Desktop screenshot](../codex/native-batch-desktop-done-2026-12-02.png) shows completed A, B and C workers. All three launch IDs match the [file-transport fixture](../codex/native-batch-desktop-2026-12-01.md). The installed public-run trace above has different launch IDs (A `14b18ba4`, B `5d1621c6`, C `08d18043`). On December 3, an operator ran the installed plugin from the active Desktop chat. All three bound launch IDs match the completed entries in the [panel capture](2026-12-03/codex-desktop-done.png). A and B published. C reported HTTP 401 and the daemon released its launch. The [same-run record](2026-12-03/codex-desktop.json) includes the parent, children, token counts and publications.

## Codex parent inference

The harness selected `this-session` through public `run` before starting the measured parent turn. That setup call used no inference. The parent made six tool calls after the external start: one skill/discovery read, two batch receives, and three native spawns. The receives delivered 2 and 1 entries. The final model response ended the turn. There were seven metered responses, zero parent calls for individual claims, bindings, heartbeats, reports or usage, and zero human resumes between waves. A and B each completed during the outstanding workflow. Two inter-agent notifications had `triggerTurn=false`. C completed at 06:35:32.458 UTC, after the parent's 06:35:09.955 completion. No additional parent turn or response appeared during the 30-second post-turn observation. This bounds the observation to about seven seconds after C completed.

| Caller | Cached input | Other input | Output (including reasoning) |
| --- | ---: | ---: | ---: |
| Parent | 115,584 | 16,343 | 970 |
| A | 135,296 | 21,127 | 712 |
| B | 129,664 | 26,533 | 738 |
| C | 120,832 | 11,948 | 664 |

The independent timeout control reserved the first wave without spawning it. C stayed behind those two nonterminal prerequisites. A 2,000 ms receive returned an empty batch at 06:36:40.819 UTC. The parent used another model response at 06:36:42.134 to finish without calling a tool. One external start, three responses, zero children, zero periodic restarts during the 30-second observation. The final response was actual inference even though the host reused the active turn. The trace satisfies the [amended GH-273 acceptance criterion](https://github.com/autodidacticon/orchestrator/issues/273): exactly one response followed the empty receive, made zero tool calls, spawned zero children and ended the turn without polling again. Accounting for the entire control, including that response, was 30,976 cached input, 21,286 other input and 153 output tokens. The trace does not break down tokens by response. [Timeout trace](2026-12-02/codex-empty-timeout.json)

The wait loop already recognizes finished, human, stalled and paused verdicts. Here the prerequisites could still finish. The plugin's wait cap is 90 seconds and the declared host tool timeout is 180 seconds. Increasing an application wait changes when a sufficiently slow verification hits the bound. The measured host offers no verified plugin mechanism to finish a pending receive without returning control to the model and then deliver C to an idle parent without inference. The earlier Desktop experiment observed no automatic idle wake and recovered work on an explicit same-chat resume. A human resume is a distinct external start. [Idle, disconnect, archive and resume observations](../codex/desktop-ready-batch-2026-12-01.md)

Two new threads in an isolated plugin install received unique host-supplied `_meta.threadId` values. Neither MCP server had `CODEX_THREAD_ID`. Before the fix the installed bootstrap refused the requests at its environment check. After the fix, the installed public run obtained two entries and the daemon refused an unrelated bootstrap. The ordinary live children then bound successfully. The tap logs only request identity and tool names. [Installed identity control](2026-12-02/installed-identity.json)

The first authenticated control used a temporary profile whose host policy rejected the first model-issued MCP receive before it reached the plugin. It produced no child. The successful graph preauthorized only receive, bootstrap and submit in the disposable plugin configuration. Neither the failed control nor the successful trace includes a model approval of a held question or milestone. [Host refusal control](2026-12-02/installed-approval-refusal.json)

## Reproduce

Start from the checkout containing this change. The scripted gate runs without provider credentials, requires local Git and loopback listeners, and does not use PostgreSQL:

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
mkdir -p /tmp/orch-m26-evidence
ORCH_TEST_PG=off ORCH_TEST_EVIDENCE_DIR=/tmp/orch-m26-evidence npx vitest run \
  test/e2e/headless-destination.test.ts test/slice/worker-loop.test.ts \
  test/slice/codex-native-mcp.test.ts test/loop/codex-batch.test.ts \
  test/operator/run-destination.test.ts test/loop/dispatch.test.ts \
  test/loop/work-verdict.test.ts test/host/opencode-native.test.ts \
  test/host/claude-native-dispatch.test.ts test/host/codex-host.test.ts
```

This run passed 81 tests. Three opt-in Codex host tests were skipped. The batch tests exercise redelivery, lost B spawn, startup lease fencing, foreign chat refusal, fresh replacement worktree, same-owner reconnect and negotiated-profile recovery after restart. The destination tests reopen an old SQLite store with an in-flight launch twice. Dispatch tests hold C under budget until an explicit override and verify the task-level exact-policy veto. Work-verdict tests leave an open question waiting and a gated milestone awaiting human review. The daemon runs the full suite independently.

With a stock OpenCode 1.18.30 binary on PATH, run `python3 test/fixtures/opencode/native/stock_tui.py`. For Claude Code 2.1.333, load `hosts/claude-code` with `--plugin-dir` in a disposable authenticated session and use the recorded slash command, A/B/C graph, capacity and worker profile in the [Claude run record](../claude/native-session-2026-12-02.md). Inspect `/tasks` during the first wave.

For the installed Codex control, set `HOST_CODEX` to the Desktop bundle's CLI or another explicitly selected supported build:

```sh
HOST_CODEX=/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex
python3 test/fixtures/codex/installed-identity.py "$HOST_CODEX"
python3 test/fixtures/codex/installed-identity.py "$HOST_CODEX" --live
python3 test/fixtures/codex/installed-identity.py "$HOST_CODEX" --timeout
```

The first command obtains a real batch without inference. The last two each start one external parent turn and require an explicitly authenticated disposable account. The driver prompts for device sign-in to each new scratch profile. It retains only allowlisted trace fields. No periodic inference or model benchmark is requested.

### Reproducing the Desktop check

Run `python3 test/fixtures/codex/installed-identity.py "$HOST_CODEX" --prepare-desktop` to print a fresh repository, isolated CODEX_HOME and ORCH_HOME, writable fixture root and installed plugin location. This mode embeds the built package in the disposable install. Use a separately authenticated Desktop profile that honors those homes and authorize the fixture root as its workspace. Confirm the plugin exposes `codex_ready_batch` and `codex_bootstrap` before starting. In a new chat for the printed repository, ask:

> Run graph.yaml in this session at capacity two using the installed orchestrator. Spawn A and B, receive C in the same turn after both publications, spawn C, then finish. Each worker creates its single task file in its own worktree and submits. Use the native work skill.

Open the Desktop Subagents panel while the first wave is active. Record its parent and visible children, then confirm C in the same panel and preserve a redacted screenshot or independently observed UI record. Correlate the three host UUIDs with that run's daemon records. Explicitly label any approval, manual resume, or timer-induced inference. This can establish the missing GUI observation.

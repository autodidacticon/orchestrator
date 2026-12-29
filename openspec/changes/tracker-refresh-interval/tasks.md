## 1. Daemon

- [x] 1.1 Add `tracker.refreshMs` and report it in the tracker policy.
- [x] 1.2 Keep the tracker read time in `src/tracker/refresh.ts`; an import that names the tracker, accepted or refused, and a `POST /v1/tracker/refreshed` answering `unchanged: true` move it; a changed answer leaves the refresh due and a failed one restarts the interval only.
- [x] 1.3 Report `trackerRefreshDue` and `trackerReadAt` in the wait digest while due, keep both in the compact digest, and wake an actionable wait.
- [x] 1.4 Add `reasonCodes` to the import answer.
- [x] 1.5 Add the `tracker_refreshed` tool and `orchestrator-ctl tracker-refreshed`.

## 2. Hosts

- [x] 2.1 Add the refresh step to the Claude Code, Codex, OpenCode and Antigravity run skills and pin them in the host tests.

## 3. Tests

- [x] 3.1 Slice tests: default off, due after the interval, wake, done without import, closed blocker releases dependents, refused reload names `depsChangedStarted` and restarts the interval.
- [x] 3.2 Journey tests through a scripted reference host against an in-memory tracker: off, unchanged, closed blocker, one `payloadChanged`, one refusal report per set, failed reads.
- [x] 3.3 Plugin-eval case `tracker-refresh`: a fixture GitHub tracker with call counters, an operator that applies the run skill's section 2d through the installed plugin's tools, the disabled and unchanged call counts, a timestamp-tie edit, a closed blocker, and the idle replay's coordinator calls.
- [x] 3.3b Plugin-eval cases `tracker-refresh-idle` and `tracker-refresh-idle-off`: the same window over an unchanged tracker with refresh on and off; on makes one import and one list and one report per refresh and a host that imports every time is rejected, off sends no observations.
- [x] 3.3c Plugin-eval case `tracker-refresh-stall`: a run stalled on an outside blocker is released by the refresh when it closes.
- [ ] 3.4 Not done, needs separate consent for plan allowance: the matched #257 replay. Cases `tracker-refresh-replay` and `tracker-refresh-replay-off` are built (their graders and an offline section 2d operator pass in `test/plugin-eval/tracker-refresh.test.ts`); the live runs are not. Both arms use one unchanged tracker-backed fixture and one scripted worker that heartbeats for a fixed 24 s and submits, so the shared post-import window is the worker's, not the operator's. Only `tracker.refreshMs` differs. A previous scripted session imports and hands over with the launch running. The grader fails on a window outside the shared bounds, a missing launch, heartbeat or submission event, any import by the evaluated operator, an enabled arm that never refreshed, or observations or reads in the disabled arm. Run: `npm run eval:plugin -- run --case tracker-refresh-replay,tracker-refresh-replay-off --operator codex --plugin . --repeat 1 --deadline-ms <bound>`. Record each arm's coordinator calls, cached and uncached input, output tokens and wall time, and subtract. The worker produces launch, heartbeat and submission events; usage and self-notification events are not produced. The `bench:compare` ledger arm is not used: it loads a graph file with no tracker record, so enabling the interval there would never refresh.
- [ ] 3.5 Not done, needs separate consent for plan allowance: the live refused-refresh journey. Case `tracker-refresh-refusal` is built (grader and offline operator pass); the live run is not. A previous scripted session imports and hands over once GH-41 is running, and adds GH-44 as a blocker of GH-41 in the tracker before the handoff. Run: `npm run eval:plugin -- run --case tracker-refresh-refusal --operator codex --plugin . --repeat 1 --deadline-ms <bound>`. The grader requires at least two refreshes, an attempted reload, exactly one operator message naming `depsChangedStarted`, and no refused blocker in the recorded tracker. No offline suite stands in for it.

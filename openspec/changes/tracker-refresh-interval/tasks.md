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
- [ ] 3.4 Not done, needs separate consent for plan allowance: the matched #257 replay. Keep `tracker-refresh-idle` and `tracker-refresh-idle-off` (offline, scripted, six-second window) as the quiet-tracker control only. Build the live pair after code clearance as an eval case over one tracker-backed fixture: the same unchanged tracker record with `importRoot`, one claimed launch, and the routine events of #257 (launch, usage, heartbeat, self-notification) produced by the same event script in both arms, with only `tracker.refreshMs` differing. Both arms stop on one measured condition counted after the first import (a fixed number of routine events and a fixed wall window, written into the case, not into the operator script). The grader fails on unequal post-import windows, missing routine events, a refresh-on arm that never refreshed, or any import after the first. Run it with `npm run eval:plugin -- run --case <the pair> --operator codex --plugin . --repeat 1 --deadline-ms <bound>`. Record each arm's coordinator calls, cached and uncached input, output tokens and wall time, and subtract. The `bench:compare` ledger arm is not used: it loads a graph file with no tracker record, so enabling the interval there would never refresh.
- [ ] 3.5 Not done, needs separate consent for plan allowance: one live refused-refresh journey with the installed monitor, after code clearance, over the stall fixture. Confirm a started launch from `status` or the digest, add one blocker to its tracker issue in the fixture and leave it in place across two refresh intervals, then read the installed operator's user-visible messages from the trace. The grader requires exactly one message that names `depsChangedStarted`, an unchanged graph revision across both intervals, and no second report for the same reason set. No offline suite stands in for it.

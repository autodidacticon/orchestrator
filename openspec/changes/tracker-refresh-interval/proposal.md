## Why

A run reads its tracker issues once, at import. An outside blocker that closes, an issue that is cancelled or edited, and a new blocking link all wait until the user asks for a re-import (GitHub issue #289). The reload already does the right thing; only its trigger is missing, and the daemon never contacts a tracker, so the trigger has to come from the session's run skill.

## What Changes

- Add `tracker.refreshMs`, 0 by default, which keeps today's behavior.
- With it set, the wait digest reports `trackerRefreshDue` (and `trackerReadAt`) once that long has passed on the daemon's clock since the last tracker read: the last import that carried the tracker, or the last `tracker_refreshed` call that answered `unchanged: true`. A changed answer leaves the refresh due, and a failed one restarts the interval only. An actionable wait wakes when it becomes due.
- Add the `tracker_refreshed` tool, the `POST /v1/tracker/refreshed` route and `orchestrator-ctl tracker-refreshed`: the session sends each issue's observed fields, the daemon compares them with the recorded ones and answers `unchanged`, and the interval restarts when nothing differs.
- An import answer carries `reasonCodes` beside `reasons`, so a refused reload can be reported by code (`depsChangedStarted`).
- The run skill of every host, when the digest says a refresh is due, reads one compact list of every recorded issue and the root's children (last-updated value, state, revision, title, description, blockers, labels, assignees) and sends it to `tracker_refreshed`; on `unchanged: true` it stops, otherwise it re-reads the root and calls `import_issues`. It never hashes or compares. A refused reload is reported to the user once per distinct set of reasons and never applied.

Rejected: letting the daemon read the tracker (tracker-sync forbids it), and webhooks (they need a reachable endpoint and can be missed).

## Capabilities

### Modified Capabilities
- `tracker-sync`: the refresh interval, the digest fact and the read time.
- `operator-mcp`: the `tracker_refreshed` tool.
- `host-integration`: the run skill's refresh step.

## Impact

`src/config.ts`, `src/tracker/refresh.ts`, `src/operator/routes.ts`, `src/operator/mcp-server.ts`, `src/operator/mcp-client.ts`, `src/operator/cli.ts`, `src/loop/orchestrator.ts` (reload reason codes), the four host run skills and their tests.

An issue the run itself wrote to (a state change or a comment) gets a new last-updated time, so a refresh after the run's own writes can cost one import of an unchanged graph, which the daemon classifies as a compatible reload with no change. The daemon compares observations only, and the tracker offers no way to tell the run's own write from another edit.

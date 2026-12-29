## Why

A run reads its tracker issues once, at import. An outside blocker that closes, an issue that is cancelled or edited, and a new blocking link all wait until the user asks for a re-import (GitHub issue #289). The reload already does the right thing; only its trigger is missing, and the daemon never contacts a tracker, so the trigger has to come from the session's run skill.

## What Changes

- Add `tracker.refreshMs`, 0 by default, which keeps today's behavior.
- With it set, the wait digest reports `trackerRefreshDue` (and `trackerReadAt`) once that long has passed on the daemon's clock since the last tracker read: the last import that carried the tracker, or the last `tracker_refreshed` call. An actionable wait wakes when it becomes due.
- Add the `tracker_refreshed` tool, the `POST /v1/tracker/refreshed` route and `orchestrator-ctl tracker-refreshed`: the session says a due refresh found every issue's signature unchanged, and the daemon keeps the values, and the interval restarts.
- An import answer carries `reasonCodes` beside `reasons`, so a refused reload can be reported by code (`depsChangedStarted`).
- The run skill of every host, when the digest says a refresh is due, reads one compact signature list (last-updated value, state, blockers, revision); with none different from the recorded values it calls `tracker_refreshed`, otherwise it re-reads the root and calls `import_issues`. A refused reload is reported to the user once per distinct set of reasons and never applied.

Rejected: letting the daemon read the tracker (tracker-sync forbids it), and webhooks (they need a reachable endpoint and can be missed).

## Capabilities

### Modified Capabilities
- `tracker-sync`: the refresh interval, the digest fact and the read time.
- `operator-mcp`: the `tracker_refreshed` tool.
- `host-integration`: the run skill's refresh step.

## Impact

`src/config.ts`, `src/tracker/refresh.ts`, `src/operator/routes.ts`, `src/operator/mcp-server.ts`, `src/operator/mcp-client.ts`, `src/operator/cli.ts`, `src/loop/orchestrator.ts` (reload reason codes), the four host run skills and their tests.

An issue the run itself wrote to (a state change or a comment) gets a new last-updated time, so a refresh after the run's own writes can cost one import of an unchanged graph, which the daemon classifies as a compatible reload with no change. The skill does not skip it: it compares signatures only.

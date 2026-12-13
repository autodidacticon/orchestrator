# Graph import and rejection

Load a task waiting on an external dependency and verify that a malformed replacement leaves the accepted graph intact.

## Sub-features

- `graph-accept` loads a valid dependency graph.
- `graph-reject` reports a self-dependency to the operator.
- `graph-status` checks the active revision, waiting task and saved file after rejection.

## How to get to it (user POV)

Submit a graph with `PUT /v1/graph` and inspect it with `GET /v1/status`. Both routes use the same daemon URL.

## Driving it with control-app

**Preconditions** Use the helper's [fresh SQLite daemon](core-smoke.md). Keep `UPSTREAM` unfinished so no worker needs to claim a task.

```sh
.agents/skills/verify-app/scripts/smoke.py graph-import
```

- **Import.** The helper calls `control-app.py --worktree http` with `PUT /v1/graph` and `{"nodes":[{"id":"UPSTREAM","kind":"external","done":false},{"id":"LOCAL","deps":["UPSTREAM"]}]}`. Expect 200, `accepted` true and equal `rev` and `active` values.
- **Reject.** Send `{"nodes":[{"id":"BAD","deps":["BAD"]}]}` to the same route. Expect HTTP 400 and error code `selfLoop`.
- **Read back.** The status field `graphRev` must still match the first revision and `byStatus.unstarted` must contain `LOCAL`. Compare that revision to `observations.savedGraphSha256` in the sweep record. The helper hashes the saved `graph.yaml` before cleanup.

## Gotchas

A stalled run is expected while `UPSTREAM` is unfinished. The persisted file check is specific to SQLite. Postgres stores the graph in the database and needs its own proof.

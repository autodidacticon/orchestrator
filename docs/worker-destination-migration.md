# Choosing a worker destination

Start or resume with `orchestrator-ctl run --repo /path/to/repo --path graph.yaml` or the host's `run` tool. Supply the graph on the first invocation. A repeat call resumes the recorded run. Use `--destination headless` for daemon processes, `this-session` for the verified native coordinator, or `remote-pool` for a worker pool. A remote pool requires remote workspace access and an origin for publication. Verifier placement is configured separately.

## Compatibility table

The same mapping applies to a YAML `runner.mode`, a stored `runner.mode` override, and a deprecated `mode` argument to `run`.

| Legacy setting | New or empty run | Run with existing work |
| --- | --- | --- |
| `spawn` | `headless` | Held and running launches keep their process and lease behavior. |
| `pull` with remote access | `remote-pool` | Workers keep their claims, including clients using the original claim API. |
| `pull` with local access | Choose `this-session` for the native coordinator. To use `remote-pool`, configure remote workspace access and publication first. | Resume without a destination. Both original client types remain eligible. |
| `mixed` with local access | A deliberate legacy request retains the configured claim window. | Claims and the existing headless timer continue racing for each parked launch. A successful claim keeps its worker. |

| Interface | Start or resume | Deprecated compatibility interface |
| --- | --- | --- |
| YAML | `runner.destination: remote-pool` | `runner.mode: pull` |
| Run store | Selection and session owner are persisted together. | The stored mode takes precedence over the file mode. Active legacy runs record compatibility metadata separately from exclusive selections. |
| CLI | `orchestrator-ctl run --destination remote-pool` | `run --mode pull`, `mode pull` |
| MCP | `run { destination: "remote-pool" }` | `run { mode: "pull" }`, legacy daemon control `start { mode: "pull" }` |
| HTTP | `POST /v1/run {"repo":"/srv/repo","runId":"…","destination":"remote-pool"}` | The same POST accepts `mode`. `PUT /v1/runner {"mode":"pull"}` remains a mode control. |

For a new selection, a destination argument takes precedence over the file destination. With neither, an attached native session selects itself and a standalone client selects headless after legacy choices have been considered. If both fields name a policy, their scheduler requirements must agree. A conflicting old and new field in YAML fails validation. A contradictory run request returns HTTP 409 before graph import. A resumed destination keeps its owner. To use another destination, start a separate run.

An adopted legacy policy appears in the `legacyRouting` field of the run response and status. A mixed run reports its claim window in milliseconds. For an exclusive session or pool, a parked launch waits for its selected consumer. The explicit session setup option `fallback: "headless"` applies only if the requested session is unavailable during initial selection. It never starts a timer on an exclusive launch.

Older workers can continue using their claim, heartbeat and report endpoints for eligible launches. When the daemon predates `POST /v1/run`, the new client reports `destinationProtocolUnsupported`. Continue that run with the existing daemon and workers. Upgrade the daemon before selecting a destination. Operator controls and worker programs remain available during migration.

See the [routing diagram](diagrams/worker-destinations.md) and the [run contract](../openspec/changes/run-worker-destination/specs/operator-control/spec.md) and [dispatch requirements](../openspec/changes/dispatch-graph-ready-launches/specs/destination-dispatch/spec.md).

## Why

M6 review v1 (8f9e14b) found a fault in the local Codex/OpenCode work loop (`hosts/codex/bin/work.mjs`, `orchestrator-work`) on a daemon with API tokens (GH-244). The loop claims with `ORCH_WORKER_TOKEN`, but it read `GET /v1/status` with `ORCH_OPERATOR_TOKEN`, so a missing or stale operator token got 401. The loop then made three mistakes:

- It read the failed status as "this worker no longer holds the launch".
- It counted a child that exited without a report as `started`, a success.
- It reset its failure count and claimed again. The daemon handed back the launch the worker still held, and the loop ran it again.

In the review, one held launch started 50 times in 2.5 seconds with `--max-failures 1`. Idle loops also spun: the operator-only event stream answered 401 at once, and the loop retried after 250 ms.

## What Changes

- **Status credential.** `work.mjs` sends `ORCH_WORKER_TOKEN` on `GET /v1/status` when it is set, and `ORCH_OPERATOR_TOKEN` only when it is not. Worker routes keep the worker token, and every other route, including `GET /v1/events`, keeps the operator token. The daemon's route classes do not change: status still takes either token, and the event stream stays operator-only.
- **Ownership has three states.** After the agent exits, the loop reads ownership as `held`, `gone` or `unknown`:
  - A status read that fails (non-200, or the daemon unreachable) is retried up to three times with a short backoff, and is then `unknown`. It is never `gone`.
  - A 200 whose body is unusable is also `unknown`. The client reads a non-JSON body as `{}`, and a usable body needs a `workers` array and a `byStatus` object. The watcher reads such a body as `running`, never as `ended`.
  - A launch that is `unknown` is released anyway, and the daemon's answer settles it: 200 means it was held (the usual outcome). A 409 means it is gone only with `Orchestrator.release`'s not-held reason. Any other answer gives the new outcome `unconfirmed`.
  - `unconfirmed` counts toward `--max-failures`, and the loop waits a poll interval after it.
- **A launch is never run twice.** The loop remembers every launch id it has run. A claim that hands one back is released with keep and is not run; its outcome is `repeated`, which counts as a failure.
- **No throws.** The usage post and the release can no longer throw out of a launch.
- **Idle waiting.** When the event stream answers 401 or 403, the loop logs it once and waits `--poll-ms` between claims from then on. A status the loop cannot read while idle also waits `--poll-ms`.
- **Bad claims stop the loop.** A claim answered 400 or 401 stops the loop, as it already does in `orchestrator-worker`.
- **Docs.** The work loop's credential behaviour is documented in `README.md` and `docs/claims-preview.md`.

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `host-integration`: adds "Work loop credentials and launch ownership".

## Impact

- `hosts/codex/bin/work.mjs`: `authHeaders(route, env)`, `ownershipOf`, `OWNERSHIP_READS`, `OWNERSHIP_BACKOFF_MS`, and the new outcomes `unconfirmed` and `repeated`.
- `test/host/work-auth.test.ts`: new regression tests through the real loop and daemon.
- Nothing changes for token-free (laptop) runs, for the negotiated path, or for the daemon.

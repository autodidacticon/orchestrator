## Why

Every operator and worker route of the API answers any caller. In a cluster every pod that reaches the Service, a worker's agent included, can operate the run, set `runnerCommand` and `checkCommand`, claim launches and verify jobs, and post verify results. The M5 review also found that `POST /v1/verify/claims` hands the job token back to any caller that names a verifier id holding a job, and verifier ids are public pod names (GH-34).

## What Changes

- The daemon reads two static tokens from its environment, supplied from Secrets: `ORCH_OPERATOR_TOKEN` and `ORCH_WORKER_TOKEN`. Every route gets a class when it is registered (`ApiServer.addRoute`, default `operator`): worker routes (`/v1/claims`, a launch's `release` and `usage`, `/v1/verify/*`) need the worker token, every other operator route the operator token, `GET /v1/status` either. Agent routes keep the per-launch bearer, and `/healthz` and `/readyz` stay open. A missing or wrong token, or the other class's token, answers 401 before the body is read. With neither token set (laptop mode) every route answers as before.
- The verify job token moves from `Authorization` to `X-Orch-Job-Token`, since `Authorization` now carries the worker token on those routes.
- A verify claim may carry a `claimKey`; the daemon stores its SHA-256 hash on the claim. A repeated claim gets the job and its token back only with the same key; the verifier id alone gets 409 `claimNotOwned`, with no token and nothing written. The verifier loop sends one random key per loop, so a claim its HTTP client re-sends after a lost answer still gets its job.
- Every secret comparison (class tokens, launch token, job token, claim key) is constant time over SHA-256 digests.
- A lifecycle probe answered 401 marks the daemon `unauthorized`: `startDaemon` and `reviveDaemon` throw `DaemonUnauthorizedError` naming `ORCH_OPERATOR_TOKEN` instead of starting a second daemon.
- `orchestrator-ctl`, the operator MCP server, the lifecycle helpers, the session hooks of the three hosts and the Codex `orchestrator-work` bin send the operator token, or the worker token on a worker route. `orchestrator-worker` and `orchestrator-verifier` send `ORCH_WORKER_TOKEN`, and a claim answered 401 ends them with exit 1.
- `ORCH_OPERATOR_TOKEN` and `ORCH_WORKER_TOKEN` are removed from every child environment (agents, check commands, git hooks) on every store kind.
- `deploy/README.md` gains "API authentication", which shows the Secret and the `secretKeyRef` patches. The reference manifests stay token-free.

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `operator-control`: API authentication, its route classes, constant-time comparison, clients, and deploy notes (ADDED).
- `operator-mcp`: credentials of the MCP server (ADDED).
- `worker-pool`: the worker token and a claim answered 401 (ADDED).
- `agent-protocol`: no API credentials in an agent's environment (ADDED).
- `verifier-pool`: the claim key, a repeated claim bound to it, the job token header, and the loop's worker token (MODIFIED "Verifier loop", "Verifier loop: claim answers and waits", "Verifier heartbeat", "Verify claim", "Verify claim: repeated claim", "Verify job token").
- `cluster-runtime`: the deploy notes and the verifier environment no longer point at the hardening milestone (MODIFIED "Deploy notes state who the layout is for", "Verifier Deployment: environment").

## Impact

- Code: new `src/agent/auth.ts`; `src/agent/server.ts` (route classes, 401 before dispatch), `src/operator/routes.ts` and `src/verify/routes.ts` (classes, job token header), `src/verify/claims.ts` (claim key, constant-time job token), `src/loop/orchestrator.ts` (constant-time launch token), `src/state/store.ts` (`verifier.keyHash`), `src/main.ts` (tokens from the environment, start warnings), `src/runs/childEnv.ts`, `src/worker/http.ts`, `src/worker/loop.ts`, `src/verifier/loop.ts`, `src/verifier/heartbeat.ts`, `src/operator/cli.ts`, `src/operator/mcp-server.ts`, `src/runs/lifecycle.ts`, `hosts/*/hooks/session-{start,end}.mjs`, `hosts/codex/bin/work.mjs`.
- Tests: new `test/slice/auth.test.ts`; additions to `test/loop/verify-claims.test.ts`, `test/verifier/loop.test.ts`, `test/worker/loop.test.ts`, `test/runs/child-env.test.ts`, `test/runs/lifecycle.test.ts`, and token-on runs of the real loops in `test/slice/worker-loop.test.ts` and `test/slice/verifier-loop.test.ts`; `test/slice/verify-routes.test.ts` and `test/slice/remote-verifier.test.ts` send the job token in its new header; `test/slice/harness.ts` takes `tokens`.
- Docs: `deploy/README.md`, `README.md`.
- Not in this change: refusing to start a non-loopback daemon without tokens, a separate verifier token, the Secret in the reference manifests and smoke test, and binding a repeated worker claim (`/v1/claims`, idempotent per worker id) to a key. Each is a follow-up.

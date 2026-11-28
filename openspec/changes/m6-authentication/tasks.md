## 1. Daemon

- [x] 1.1 `src/agent/auth.ts`: `tokensFromEnv`, `authEnabled`, `secretEquals`, `secretHash`, `secretMatchesHash`, `authorized`, `isWorkerRoute`, `clientAuthHeaders`, `CREDENTIAL_VARS`
- [x] 1.2 `src/agent/server.ts`: `addRoute` takes the route's classes (default `operator`); `dispatch` answers 401 before reading the body; the agent routes are `agent`
- [x] 1.3 `src/operator/routes.ts`: probes `open`, status `operator`+`worker`, claims, release and usage `worker`, renew `agent`
- [x] 1.4 `src/verify/routes.ts`: four `worker` routes; the job token from `X-Orch-Job-Token`
- [x] 1.5 `src/verify/claims.ts`: `claimKey` (16 to 256 characters), `verifier.keyHash`, 409 `claimNotOwned`, constant-time job token
- [x] 1.6 `src/loop/orchestrator.ts`: constant-time launch token
- [x] 1.7 `src/main.ts`: tokens from the environment; warnings for a non-loopback bind with no token and for one token alone
- [x] 1.8 `src/runs/childEnv.ts`: `withoutStore` removes `ORCH_OPERATOR_TOKEN` and `ORCH_WORKER_TOKEN` always

## 2. Clients

- [x] 2.1 `src/worker/http.ts`: `credential` option; a launch token replaces it, a job token goes in `X-Orch-Job-Token`
- [x] 2.2 `src/worker/loop.ts`, `src/verifier/loop.ts`, `src/verifier/heartbeat.ts`: `ORCH_WORKER_TOKEN`, the verifier's `claimKey`, exit 1 on a claim answered 401
- [x] 2.3 `src/operator/cli.ts`, `src/operator/mcp-server.ts`, `src/runs/lifecycle.ts`: `clientAuthHeaders`
- [x] 2.4 `hosts/*/hooks/session-start.mjs`, `hosts/*/hooks/session-end.mjs`, `hosts/codex/bin/work.mjs`: the same rule inline
- [x] 2.5 `src/runs/lifecycle.ts`: `DaemonUnauthorizedError`; `daemonState` reports `unauthorized`; every helper takes the caller's environment

## 3. Tests

- [x] 3.1 `test/slice/auth.test.ts`: operator and worker routes without, with wrong and with the other class's token; agent routes, probes and status; laptop mode; one token alone; MCP client and ctl; an unclassed route; the helpers
- [x] 3.2 `test/loop/verify-claims.test.ts`: a repeated claim with the verifier id alone or a wrong key; a claim made without a key; malformed keys
- [x] 3.3 `test/verifier/loop.test.ts`, `test/worker/loop.test.ts`: the worker token on the loops' calls, 401 exits 1, the job token header, one claim key per loop
- [x] 3.4 `test/runs/child-env.test.ts`: the credentials removed with withholding on and off
- [x] 3.5 `test/slice/verify-routes.test.ts`, `test/slice/remote-verifier.test.ts`: the job token in `X-Orch-Job-Token`
- [x] 3.6 `test/slice/worker-loop.test.ts`, `test/slice/verifier-loop.test.ts`: the real loops against a daemon with tokens; the agent's and the check's environment hold neither token; `test/runs/lifecycle.test.ts`: start, probe and stop with tokens, `DaemonUnauthorizedError` without

## 4. Docs

- [x] 4.1 `deploy/README.md`: "Who this layout is for" rewritten, new "API authentication" with the Secret and the `secretKeyRef` patches, "The verifiers" updated
- [x] 4.2 `README.md`: the container paragraph and a new "API authentication" paragraph under Behaviour; child processes lose the tokens

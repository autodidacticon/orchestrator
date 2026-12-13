## 1. Drain on SIGTERM

- [x] 1.1 `ApiServer.beginDrain`, `drain(timeoutMs)`, `park(req)`; a request reaching a draining server is not started; responses in flight carry `connection: close`
- [x] 1.2 `agentCall` `onWait` parks a `block` waiting for its answer; `GET /v1/events?wait=` ends its wait on drain
- [x] 1.3 `src/main.ts`: drain up to 5 s from the signal around `orch.stop`, then close
- [x] 1.4 `test/agent/server.test.ts` (drained, parked, bound, idle), `test/slice/drain.test.ts` (a waiting block over the real API) and `test/slice/container.test.ts` (a real daemon under SIGTERM)

## 2. Manifests

- [x] 2.1 Requests and limits on every container of the three Deployments; the daemon's startup, liveness and readiness timings
- [x] 2.2 `deploy/base/pdb.yaml`
- [x] 2.3 `deploy/base/networkpolicy.yaml`; `deploy/overlays/kind/networkpolicy.yaml`
- [x] 2.4 `test/host/deploy.test.ts`: rendered kinds, resources and probes, the PDB, each policy

## 3. Notes and checks

- [x] 3.1 `deploy/README.md` (probe timings, "Resources", "Disruption budget", "Network policies", "Daemon shutdown", "Who this layout is for") and `README.md` "Running on Kubernetes"
- [x] 3.2 `openspec validate m6-kubernetes-operations --strict`
- [x] 3.3 `npm run typecheck`, `npm test` and `bash deploy/smoke.sh --fresh`

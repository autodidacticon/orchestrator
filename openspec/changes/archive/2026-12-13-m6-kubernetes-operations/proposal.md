## Why

The reference manifests run, but not yet as an operator would keep them (#39). No container declares resources, so the scheduler cannot place the pods with any guarantee and a runaway check can take a node; the daemon's probes have default timings and no startup allowance; nothing stops a `kubectl drain` from evicting the one daemon pod mid-run; every pod in the cluster reaches the daemon's API, and a worker pod (which runs an agent with every tool allowed) can reach anything; and a SIGTERM closes the API server with `closeAllConnections()`, cutting a report or claim that is being answered.

## What Changes

- `deploy/base/deployment.yaml`, `worker.yaml`, `verifier.yaml`: requests and limits on every container (the daemon's `clone` init container included). The daemon gets a startup probe on `/healthz` (5 s period, 60 failures) and explicit liveness (`/healthz`, 10 s, 6 failures) and readiness (`/readyz`, 5 s, 3 failures) timings; liveness never reads `/readyz`.
- New `deploy/base/pdb.yaml`: PodDisruptionBudget `orchestrator`, `minAvailable: 1`, `unhealthyPodEvictionPolicy: AlwaysAllow`.
- New `deploy/base/networkpolicy.yaml`: `orchestrator-ingress` (daemon ingress only from worker and verifier pods on 8080) and `orchestrator-worker-egress` (worker egress only to the cluster DNS, the daemon on 8080, and public addresses on TCP 443 and 22: origin and the model API).
- New `deploy/overlays/kind/networkpolicy.yaml`: worker egress to `git-origin` on 9418, and daemon ingress from the smoke script's `orchestrator-smoke-worker` pods.
- `src/agent/server.ts`: `beginDrain`, `drain(timeoutMs)` and `park(req)`. `src/main.ts`: the signalled shutdown drains the API for up to 5 s from the signal (inside its 8 s limit) before the server closes. A `block` waiting for its answer is parked; `GET /v1/events?wait=` answers early.
- `deploy/README.md`: probe timings, "Resources", "Disruption budget", "Network policies" (the runbook of required allowances and operational access) and "Daemon shutdown"; "Who this layout is for" corrected. `README.md` "Running on Kubernetes" updated.

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `cluster-runtime`: MODIFIED "Reference manifests" and "Deploy notes state who the layout is for"; ADDED "Resources", "Resources: daemon probe timings", "Daemon disruption budget", "Network policies", "Network policies: worker egress", "Network policies: kind overlay", "Network policies: deploy notes" and "Network policies: operational access".
- `operator-control`: ADDED "Container mode: in-flight requests drained", "Container mode: drain and long waits" and "Container mode: drain bound".

## Impact

- Files: `deploy/base/{kustomization.yaml,deployment.yaml,worker.yaml,verifier.yaml,pdb.yaml,networkpolicy.yaml}`, `deploy/overlays/kind/{kustomization.yaml,networkpolicy.yaml}`, `src/agent/server.ts`, `src/loop/orchestrator.ts` (the `onWait` hook of `agentCall`), `src/operator/routes.ts` (the events long poll), `src/main.ts`, `deploy/README.md`, `README.md`.
- Tests: `test/host/deploy.test.ts`, `test/agent/server.test.ts`, `test/slice/drain.test.ts`, `test/slice/container.test.ts`.
- `deploy/smoke.sh` is unchanged; it runs against the policies on kind, whose kindnet enforces NetworkPolicy.
- A NetworkPolicy cannot name a host: origin and the model API are public addresses on 443 and 22, and a private origin needs a policy of the deployment's own.

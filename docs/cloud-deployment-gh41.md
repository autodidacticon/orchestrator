# GH-41 live cloud acceptance

On November 30, 2026 (US Central), the operator ran the M3, M5 and M6 checks on GKE Standard. Two scripted CPU workers submitted remote launches. An independent verifier accepted both passing tasks and blocked the deliberate failure. The Git relay forwarded writes only for the fixture integration branch and its task launch branches in `autodidacticon/orchestrator`. Verifier scratch refs stayed on the relay's private persistent disk. The workers used no model key. The fixture used fixed replica counts with KEDA disabled. [Provisioning record](https://github.com/autodidacticon/orchestrator/issues/256)

## Deployment and network

| Observation | Live result |
| --- | --- |
| Cluster | `m14-gke-run`, project `orchestrator-516405`, zone `us-central1-a`. Both Spot nodes reported Ready on `v1.36.4-gke.2377000`. |
| Release | `orchestrator` in `orch`, chart `0.1.0`, app version `0.8.0`. Helm reported revision 2 deployed. CloudNativePG ran 1.30.2, Traefik v3.8.0 and cert-manager v1.21.3. |
| Final values | With the cloud example and run override, Helm lint passed (one chart), Helm template rendered ten resources, and Kubernetes accepted all ten in a server-side dry run. |
| Artifact Registry | Both images used tag `e3427d7e5348` under `us-central1-docker.pkg.dev/orchestrator-516405/m14-gke-run`. Tagged digest for `orchestrator` was `sha256:b617adfeb0dffe6be2606adc51b9431f61062181e653a895d2939021cfa096f0`. For `orchestrator-worker-claude` it was `sha256:bf5625e064ea7f0c59ddbcfacdf66653368e0adede3b7e6152201bbeb92f7e19`. |
| Workloads and storage | The daemon, verifier and relay each reported 1/1 available, the workers 2/2. CloudNativePG reported 2/2 Ready with primary `orchestrator-postgres-1`. Both 10 GiB database claims and the 1 GiB relay claim bound to `standard-rwo`. |
| TLS and API authentication | The `orchestrator-tls` certificate reported Ready. HTTPS health on `m14.34-27-8-225.sslip.io` returned 200. An operator route returned 401 without a token, 401 with the worker token and 200 with the operator token. Plain HTTP returned 404. |
| NetworkPolicy | An unrelated pod resolved the daemon Service and timed out connecting. A worker reached daemon health (200), GitHub (200), Artifact Registry (401) and the model endpoint (405). The last two statuses establish connectivity. |
| Probes and identity | The daemon pod declared startup, readiness and liveness probes. It received the operator and worker token references. The worker and verifier pods each referenced only the worker API token. |
| Disruption budget | The daemon budget reported one minimum available and zero allowed disruptions with one replica. |

## M3 and M6 publication

The fixture graph revision was `cf985f7213c98448f9071d009d6f5a84fae2429087edc4ccf7223e147aa4fe31`. Worker pods ending in `jwd9h` and `l2qz7` both claimed and submitted launches. The first logged one accepted report each for GKE14-A and GKE14-B. The second worked on the negative control.

`deploy/smoke.sh --origin` checked GitHub and ended with `smoke: ok`. It found the following launch refs, and verified the matching `Orchestrator-Task` and `Orchestrator-Launch` trailers on integration branch `m14-gke-validation-20261130`.

| Task | GitHub launch refs under `refs/heads/task/` | Accepted launch | Integration commit |
| --- | --- | --- | --- |
| GKE14-A | `GKE14-A/l1`, `GKE14-A/l2` | `a08befbc-9bfd-452c-84f4-b69596ea854c` | `697c1033b89dde79beb5bec3d3e1aac80a3e9c7f` |
| GKE14-B | `GKE14-B/l1` | `b787d2ae-7029-4e2e-8425-31f960b69328` | `4d8f3224c379a52299da56fff9f7a9f0d62151c0` (final tip) |

The accepted A and B launch branches pointed to `8c81559607a921191505b22b17be2a020ab0832c` and `f7eb8f73811d8355889198d52bce99306a87d1db`, respectively. GitHub also showed all four negative-control launch branches.

## M5 independent verification

Verifier pod `orchestrator-verifier-8677fc48bf-js4qx` ran the fixture check below. It logged exit 0 for A and B. The daemon recorded `verified` at event sequences 42 and 73.

```sh
sleep 5 && test -f package.json && ! grep -q '^[-] GKE14-FAIL by worker' README.md
```

GKE14-FAIL's first two attempts conflicted during integration. The next two reached the check and exited 1. The daemon recorded `checkFailed` at sequences 101 and 121 for launches `8e953767-d513-496c-ad4c-c882b592b269` and `cda1d2c0-8c14-435e-9e8b-c6a0bd9cb6bb`. At sequence 123, A and B were done, FAIL was blocked and no launch was claimable. Across 287 process samples per pod, the sampler counted 112 matching process observations in the verifier and zero in the daemon.

## Recovery

- **Daemon deletion during the run.** With workers parked, A and FAIL were claimable and B was unstarted at event sequence 10. After deletion, the daemon UID changed from `6dc1f202-0bb0-400d-8318-d2de7abf4308` to `557b858a-b73c-460f-b586-40462e8c339c`. The replacement recovered the same graph revision and task states from Postgres at sequence 11.
- **Worker deletion during a launch.** Worker `m14-drain` held A on launch `409dc575-1d2b-43ff-8605-b0625ae60f60`. On termination the worker received HTTP 200 for release. Event 15 recorded `podTerminating`, `kept: true` and head `25547b44dea5f590a559dce64311270294e57017`. The replacement checked out that exact head on `task/GKE14-A/l2` and completed A. The GitHub integration tip retained the drain marker `m14-preserved-work` alongside the A and B markers.
- **Idle Spot interruption.** Kubernetes recorded imminent node shutdown for the relay and worker pods on the affected node before graph submission. The relay and daemon recovered, both database instances became Ready, and repeat HTTPS and authentication checks returned the same statuses.

After the fixture reached its terminal states, the operator scaled the workers to zero, observed zero remaining worker pods and uninstalled the Helm release. The operator revoked the temporary GitHub deploy key and deleted eight run-owned refs using their expected commit hashes. A second GitHub inventory confirmed the key was absent and zero matching refs remained.

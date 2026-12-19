## ADDED Requirements

### Requirement: Remote signed-in `orchestrator-worker` `agy` execution and chart runner kind list
`orchestrator-worker` (`ORCH_ACCESS=remote`, `ORCH_WORKER_RUNNER=agy`) SHALL execute remote `agy` claims in prepared clones on a signed-in host using `<clone>_zz_agy/<launchId>` and `<clone>_agy_state/<launchId>`, and the Helm chart `autoscaling.worker.runners` validation list SHALL include `agy` while keeping container/KEDA `GEMINI_API_KEY` worker images out of scope (`unverified`).

#### Scenario: Remote `orchestrator-worker` runs `agy` in a clone and chart accepts `agy` in `autoscaling.worker.runners`
- **WHEN** `orchestrator-worker` claims a remote `agy` launch or `helm template` renders `autoscaling.worker.runners` containing `agy`
- **THEN** `orchestrator-worker` registers the remote shim (`ORCH_ACCESS=remote`) via `<clone>_zz_agy/<launchId>`, parses and posts `agy` usage, cleans up external scratch directories, and `helm template` accepts `agy` as a valid runner kind

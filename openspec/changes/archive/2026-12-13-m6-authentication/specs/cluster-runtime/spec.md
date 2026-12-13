## MODIFIED Requirements

### Requirement: Deploy notes state who the layout is for

`deploy/README.md` SHALL state, in a section before the image section, that the reference manifests are a single-user preview on kind, which routes read the launch token and which the verify job token, that the manifests set no API token, who reaches the API, and that the Service is not to be exposed. It SHALL point to "API authentication" for turning the tokens on.

#### Scenario: A reader looks for the API's exposure

- **WHEN** a reader opens `deploy/README.md`
- **THEN** a section before "Daemon image" says the layout is a single-user preview on kind; that the six routes a worker calls read the launch token and the verify job routes under `/v1/verify/` (`heartbeat`, `result` and `release`) read the job token from `X-Orch-Job-Token`; that the reference manifests set no API token, so until a deployment adds them any pod that reaches the API, a worker's agent included, can operate the run, claim a verify job and post its result; that under `verifier.mode: local` the check command runs as the daemon's user beside the store URL file, and under `remote` in a verifier pod that mounts no Secret; that a NetworkPolicy admits only pods labelled as workers or verifiers to the API, that a label is not a credential, that every user who may port-forward into namespace `orch` reaches the API, and that without a network plugin enforcing NetworkPolicy every pod in the cluster does; that the Service must not be exposed through an Ingress, a NodePort or a LoadBalancer; and that "API authentication" describes how to supply the tokens from Secrets

### Requirement: Verifier Deployment: environment
The container `verifier` SHALL set `POD_NAME` from the Downward API's `metadata.name`, `ORCH_API` to the daemon Service URL `http://orchestrator.orch.svc:8080`, and `ORCH_VERIFIER_CACHE=/var/cache/orchestrator`, mounted from an `emptyDir`. Its environment SHALL hold no `envFrom`, no variable read from a Secret, no `DATABASE_URL` or `DATABASE_URL_FILE`, no name starting with `PG`, and in the base no `ORCH_VERIFIER_BACKOFF_MAX_MS`.

#### Scenario: Environment of the rendered container
- **WHEN** `test/host/deploy.test.ts` reads the container `verifier` of either render
- **THEN** `POD_NAME` comes from `metadata.name`, `ORCH_API` equals the URL built from the Service's name, namespace and port, an `emptyDir` is mounted at `ORCH_VERIFIER_CACHE` (`/var/cache/orchestrator`), and there is no `envFrom`, no `secretKeyRef`, no database variable and no `PG*` name

#### Scenario: No token in M5
- **WHEN** a verifier pod of the reference manifests claims a verify job
- **THEN** it sends `POST /v1/verify/claims` with no `Authorization` header, which the daemon of the same manifests accepts because it sets no token; a deployment that sets `ORCH_WORKER_TOKEN` on the daemon adds the same variable from a Secret to the verifier container, as "API authentication" in `deploy/README.md` shows

## ADDED Requirements

### Requirement: Git credentials
Git SHALL authenticate to an SSH origin with a key mounted from a Secret as a file, through `GIT_SSH_COMMAND` naming that file; no deployment SHALL put a key's contents in a container's environment. The component `deploy/components/git-ssh` SHALL add this to the daemon, its clone initContainer, the worker and the verifier Deployments.

#### Scenario: Key mounted, never in the environment
- **WHEN** `test/host/deploy.test.ts` renders `deploy/overlays/ssh-origin` (the base with the component)
- **THEN** each of the four containers mounts a key Secret at `/var/run/secrets/orchestrator/git`, and no container has an `env` entry read from a Secret

### Requirement: Git credentials: separate identities
The component SHALL mount a different Secret per identity: `orchestrator-git-daemon` for the daemon and its initContainer, through `GIT_SSH_COMMAND`; `orchestrator-git-worker` for the workers and `orchestrator-git-verifier` for the verifiers, through `ORCH_GIT_SSH_KEY_FILE` and `ORCH_GIT_KNOWN_HOSTS_FILE`. The base and the kind overlay SHALL mount no git key.

#### Scenario: Three identities
- **WHEN** the test reads the rendered Deployments
- **THEN** the daemon and its initContainer mount `orchestrator-git-daemon` and set `GIT_SSH_COMMAND` to the strict `ssh -i` command for it, the worker mounts `orchestrator-git-worker`, the verifier `orchestrator-git-verifier`, and neither sets `GIT_SSH_COMMAND`

### Requirement: Git credentials: deploy notes
`deploy/README.md` "Git credentials" SHALL state which refs each identity may update on origin (the daemon: the integration branch and the milestone tags; a worker: launch branches only; a verifier: `refs/verify/*` only), that origin enforces this and the orchestrator does not, how to check that a worker key cannot push the integration branch, and that a mounted key is readable by any process of the container's user.

#### Scenario: Notes present
- **WHEN** a reader opens `deploy/README.md`
- **THEN** a section "Git credentials" names the three Secrets, the refs each may update, the check of a refused push with the worker key, and the same-user caveat

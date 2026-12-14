## MODIFIED Requirements

### Requirement: Smoke test options
Besides `--dry-run`, `deploy/smoke.sh` SHALL accept four options: `--fresh`, `--break`, `--real-agent` and `--origin` (see "Smoke origin mode"). `--fresh` saves the current kubectl context, deletes and recreates the kind cluster `KIND_CLUSTER` before the first step, and restores the saved context. Any other argument, or any other `--break` value, SHALL exit 2 with usage.

#### Scenario: Breaking the claim assertion
- **WHEN** `deploy/smoke.sh --break pvc` runs against a cluster
- **THEN** it prints `smoke: FAIL: drill: the daemon pod mounts no volume claim` and exits 1, and the Deployment carries no `data-smoke-break` volume afterwards

#### Scenario: Breaking the claimable set
- **WHEN** `deploy/smoke.sh --break claimable` runs against a cluster
- **THEN** it prints `smoke: FAIL: drill: claimable set unchanged (API)` and exits 1

#### Scenario: Breaking the restart reason
- **WHEN** `deploy/smoke.sh --break restart` runs against a cluster
- **THEN** `pg-restart: the daemon container restarted` passes, and the script prints `smoke: FAIL: pg-restart: the daemon exited because its Postgres session was lost` and exits 1

#### Scenario: Unknown break
- **WHEN** `deploy/smoke.sh --break nothing` runs
- **THEN** it prints usage to stderr and exits 2

#### Scenario: Refused key file
- **WHEN** `deploy/smoke.sh --real-agent` runs without a value, with a path that does not exist, or with a file under the repository root, with every tool stubbed out
- **THEN** it exits 2 with one line on stderr, and no tool was called

## ADDED Requirements

### Requirement: GitHub origin overlay
`deploy/overlays/github` SHALL render the base with the `git-ssh` component. It SHALL reference the key Secrets `orchestrator-git-daemon`, `orchestrator-git-worker` and `orchestrator-git-verifier` and render no Secret.

#### Scenario: Secrets referenced, not rendered
- **WHEN** `kubectl kustomize deploy/overlays/github` renders
- **THEN** the daemon (and its `clone` init container), the workers and the verifiers mount their own key Secret as in `deploy/overlays/ssh-origin`, and no `Secret` resource is in the output

### Requirement: GitHub origin overlay: configuration
The github overlay's `orchestrator.yaml` SHALL replace the base file and repeat every base key. It SHALL add `runner.access: remote`, `verifier.mode: remote` and `git.originUrl`, an SSH URL on `github.com`. The `clone` init container's `REPO_URL` SHALL equal `git.originUrl`.

#### Scenario: One URL selects the repository
- **WHEN** the overlay's config and Deployment are read
- **THEN** `git.originUrl` equals `REPO_URL`, `git.workerOriginUrl` is unset, and apart from `runner.access`, `verifier.mode` and `git.originUrl`, the config equals the base file

### Requirement: GitHub origin overlay: no secret values
The github overlay SHALL commit `known_hosts` with only GitHub's public SSH host keys. No file in the overlay SHALL hold a private key.

#### Scenario: Only public host keys
- **WHEN** the overlay's files are read
- **THEN** `known_hosts` holds `github.com` ed25519, ECDSA and RSA host keys, and no file contains `PRIVATE KEY`

### Requirement: GitHub origin deploy notes
`deploy/README.md` SHALL document a GitHub origin. The notes SHALL cover the key pairs and which identities are write deploy keys. They SHALL show how to create the three Secrets from key files kept outside the repository, using the committed `known_hosts`, and how to check that file against GitHub's published fingerprints.

#### Scenario: Setting up the Secrets
- **WHEN** an operator follows the notes
- **THEN** they create `orchestrator-git-daemon`, `orchestrator-git-worker` and `orchestrator-git-verifier` with `kubectl create secret generic --type=kubernetes.io/ssh-auth`, and no key value enters the repository

### Requirement: GitHub origin deploy notes: branch protection
The GitHub notes SHALL explain how the daemon publishes: a fast-forward push with `--force-with-lease` under its own identity, with no pull request. They SHALL list the rules that refuse that push: required pull requests, status checks or signed commits, and restricted updates. They SHALL say that the task is blocked after `git.pushRefusalLimit` refusals.

#### Scenario: Required pull requests on main
- **WHEN** an operator reads the notes for a repository whose `main` requires pull requests
- **THEN** they find that the daemon's push is refused and the task is eventually blocked with kind `pushRefused`

### Requirement: GitHub origin deploy notes: two ways through
The GitHub notes SHALL give two ways to use a protected repository. One, in an organization only, is a team holding only the daemon's machine user on the bypass list, since a bypass list takes no single user or deploy key. The other is a staging `integrationBranch`, made the repository's default branch (the clone creates only that one), merged into the protected branch by pull request. The notes SHALL tell operators to verify the worker and verifier keys are refused.

#### Scenario: Choosing a way through
- **WHEN** an operator cannot let the daemon push to `main`
- **THEN** the notes tell them to bypass with a team holding only the daemon's machine user, or to set `integrationBranch` to a staging branch that is the repository's default branch, and then to run the "Check it" pushes

### Requirement: Smoke origin checks
After block B, `deploy/smoke.sh` SHALL read origin with `git ls-remote origin`, run by the daemon container's git in its clone. `M6: git ls-remote finds a launch branch on origin for every task` SHALL require a `refs/heads/task/<task>/l<n>` for each of `SMOKE`, `SMOKE-PARKED`, `SMOKE-M3-A` and `SMOKE-M3-B`.

#### Scenario: Dry run order
- **WHEN** `deploy/smoke.sh --dry-run` runs with every tool stubbed out
- **THEN** both origin checks are listed with their commands after block B's assertion and before the M5 probe starts

#### Scenario: A task with no launch branch
- **WHEN** origin has no `refs/heads/task/<task>/l<n>` for one of the tasks
- **THEN** the check prints `<task>: (no launch branch)` and the script fails at that check with exit 1

### Requirement: Smoke origin checks: trailer commits
`M6: origin's integration branch carries an Orchestrator-Task trailer commit for every task` SHALL take the integration branch's tip from `git ls-remote`. It SHALL require, on that tip's first-parent history, a commit with an `Orchestrator-Task` trailer for each task, and that commit SHALL have a non-empty `Orchestrator-Launch` trailer.

#### Scenario: A commit without its launch trailer
- **WHEN** a task's trailer commit has no `Orchestrator-Launch` trailer
- **THEN** the check prints the commit with `Orchestrator-Launch: (none)` and fails

### Requirement: Smoke origin mode
`deploy/smoke.sh --origin <git url>` SHALL run only the origin checks, against that remote. It SHALL run no cluster step and no finished-run check. It SHALL read with the caller's git credentials from a scratch bare repository, fetching the integration branch into it, and remove that repository on exit.

#### Scenario: Dry run of the origin mode
- **WHEN** `deploy/smoke.sh --dry-run --origin git@github.com:example/repo.git` runs with every tool stubbed out
- **THEN** it lists only `origin_scratch`, `origin_reachable`, `origin_launch_branches` and `origin_trailer_commits`, each check followed by its skip line, calls no tool, and exits 0

#### Scenario: A remote with every task published
- **WHEN** `--origin` names a repository with a launch branch and a trailer commit on the integration branch for every task of `ORIGIN_TASKS`
- **THEN** the three checks pass and the script ends with `smoke: ok`

### Requirement: Smoke origin mode: missing setup
Under `--origin`, the script SHALL first assert `origin: git ls-remote reads <url> and its refs/heads/<branch>`. When that check fails, it SHALL name the missing setup: a credential that can read the repository and the host key, or the integration branch. The URL SHALL be printed without its user information.

#### Scenario: No credential
- **WHEN** `--origin` names a remote that `git ls-remote` cannot read
- **THEN** the check prints the missing setup and fails with exit 1

### Requirement: Smoke origin mode: arguments
Under `--origin`, `ORIGIN_TASKS` (default: the four smoke tasks) and `ORIGIN_BRANCH` (default `main`) SHALL set what to look for. Without `--origin` they SHALL change nothing. `--origin` without a URL, or with `--fresh`, `--break` or `--real-agent`, SHALL exit 2.

#### Scenario: A cluster argument with --origin
- **WHEN** `deploy/smoke.sh --origin <url> --fresh` runs
- **THEN** it prints usage and exits 2

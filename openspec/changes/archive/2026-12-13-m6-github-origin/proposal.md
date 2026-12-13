## Why

The only origin a cluster has run against is the kind overlay's in-cluster `git://` server (#38). Three things were missing for a real GitHub repository:

- A deployment configuration that names the repository and uses the SSH deploy keys of GH-36.
- A smoke check that reads origin as a remote is read: are the launch branches there, and does the integration branch carry the trailer commits?
- Notes on GitHub's branch protection. The daemon publishes by a direct push to the integration branch, and a required-pull-request rule refuses that push.

## What Changes

- New `deploy/overlays/github`:
  - It is the base plus `components/git-ssh`. It references the Secrets `orchestrator-git-daemon`, `orchestrator-git-worker` and `orchestrator-git-verifier` and renders none of them.
  - Its own `orchestrator.yaml` sets `runner.access: remote`, `verifier.mode: remote` and `git.originUrl`.
  - A patch sets `REPO_URL` to the same placeholder SSH URL as `git.originUrl`.
  - It commits `known_hosts` with GitHub's published public host keys, checked against `https://api.github.com/meta`.
- `deploy/smoke.sh`:
  - Two named M6 checks after block B: `M6: git ls-remote finds a launch branch on origin for every task` and `M6: origin's integration branch carries an Orchestrator-Task trailer commit for every task`. They read origin with `git ls-remote origin` from the daemon container's clone, with the daemon's credentials.
  - A new option, `--origin <git url>`, runs only those checks, after a reachability check, against a remote outside any cluster. It uses the caller's own git credentials, reads into a scratch bare repository, and runs no cluster step.
  - Under `--origin`, `ORIGIN_TASKS` and `ORIGIN_BRANCH` set the tasks and the integration branch to look for.
- `deploy/README.md`:
  - A new "A GitHub origin" section: setup, Secret creation, the host key check, and branch protection (which rules refuse the daemon's push, the machine-user bypass, the staging integration branch).
  - The smoke test section describes the M6 checks and `--origin`.

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `cluster-runtime`: MODIFIED "Smoke test options" (four options, `--origin` added); ADDED "GitHub origin overlay" (with ": configuration" and ": no secret values"), "GitHub origin deploy notes" (with ": branch protection" and ": two ways through"), "Smoke origin checks" (with ": trailer commits") and "Smoke origin mode" (with ": missing setup" and ": arguments").
- `integration-pipeline`: ADDED "Publication is a direct push" and "Publication refused by branch protection". These are remote notes: what a protected origin sees, and how its refusal surfaces.

## Impact

- Files: `deploy/overlays/github/{kustomization.yaml,orchestrator.yaml,known_hosts}`, `deploy/smoke.sh`, `deploy/README.md`.
- Tests: `test/host/deploy.test.ts` (the github overlay), `test/host/smoke.test.ts` (dry-run order and arguments; `--origin` run for real against local bare repositories).
- No source change: the daemon, worker and verifier already take `git.originUrl` and SSH keys as files.
- No live GitHub run has been made. It needs a scratch GitHub repository, the three keys registered on it, and a cluster that can reach GitHub. `deploy/smoke.sh --origin` names the setup that is missing when it cannot read the remote.
- A staging `integrationBranch` must be the repository's default branch, because the `clone` init container runs a plain `git clone`.

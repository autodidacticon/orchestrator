## Why

Spawned agents, the check and prepare commands, every git subprocess (with the project hooks it runs) and the children of the worker and verifier loops inherited the parent's whole `process.env`, less a few store and client names. Any credential the daemon or a loop holds (a cloud key, an operator token, a model key, a git credential) therefore reached repository code. The check command is repository code run on every submission, so it must not see model or operator credentials at all. Git authentication over SSH had no defined route, and nothing kept a worker's git identity apart from the daemon's, so a worker could push the integration branch (GH-36).

## What Changes

- `src/runs/childEnv.ts` gains three allowlists, one per kind of child:
  - `runner`: agents.
  - `verifier`: check and prepare commands.
  - `git`: every git subprocess.
- Each list is a built-in list (`DEFAULT_ENV_ALLOW`) plus configured names. An entry is a name or a `*` pattern.
- `allowedEnv(channel)` picks the allowed variables from the parent environment. The verifier channel also drops every name in `CHECK_DENIED_ENV` (model API, operator and git credentials), even a name its configuration lists.
- The isolation keys and `withoutStore` still apply after the pick, so withholding wins over an allowlist.
- New file keys, all read at start:
  - `runner.env`, `verifier.env` and `git.env` (default `[]`, validated).
  - `git.sshKeyFile` and `git.knownHostsFile`. With a key file set, every git subprocess gets `GIT_SSH_COMMAND='ssh -i <file> -o IdentitiesOnly=yes [-o UserKnownHostsFile=<file> -o StrictHostKeyChecking=yes]'`. The key's contents are never in an environment.
- `src/main.ts` calls `setEnvPolicy` once, after the configuration resolves and before anything spawns.
- Each spawn site now uses its allowlist instead of `process.env`:
  - `SubprocessRunner.spawn` (every runner kind).
  - `runCheck` through `childEnv` (the check, the prepare command and the verifier pod's check).
  - `gitEnv` (the git wrapper, plain and bounded).
  - The worker loop's `agentEnv`, `gitOut` in `src/worker/clone.ts` and the scripted agent.
- The worker and verifier loops read `ORCH_RUNNER_ENV`, `ORCH_VERIFIER_ENV`, `ORCH_GIT_ENV`, `ORCH_GIT_SSH_KEY_FILE` and `ORCH_GIT_KNOWN_HOSTS_FILE`. A malformed list is a refused setting (exit 2).
- The worker passes its key's `GIT_SSH_COMMAND` to its agent and to the shim's `mcp.json` env, so the shim's report can push the launch branch.
- Deployment:
  - New component `deploy/components/git-ssh` mounts a separate Secret per identity at `/var/run/secrets/orchestrator/git` (mode 0400): `orchestrator-git-daemon` (daemon and clone initContainer, via `GIT_SSH_COMMAND`), `orchestrator-git-worker` and `orchestrator-git-verifier` (via `ORCH_GIT_SSH_KEY_FILE`).
  - The example overlay `deploy/overlays/ssh-origin` uses it.
  - `deploy/README.md` "Git credentials" states which refs each identity may update, that origin must enforce it, and how to check it.

## Capabilities

### New Capabilities

### Modified Capabilities
- `agent-protocol`: MODIFIED "Agent environment", "Agent environment: withheld store variables", "Agent environment: store variables passed without withholding"; ADDED "Agent environment allowlist" and "Agent environment allowlist: built-in list".
- `integration-pipeline`: MODIFIED "Check environment", "Check environment without withholding"; ADDED "Check environment allowlist", "Check environment: no credentials", "Check environment: verifier pods", "Git environment allowlist", "Git environment allowlist: built-in list", "Git SSH key file".
- `state-backend`: MODIFIED "No store URL in child environments" (scenarios name the allowlists), "Database variables when not withholding", "Withholding follows the store", "Database URL variables withheld from children" and "Libpq variables withheld from children" (scenarios name the allowlists).
- `cluster-runtime`: ADDED "Git credentials", "Git credentials: separate identities", "Git credentials: deploy notes".
- `worker-pool`: MODIFIED "Agent command: environment and wait"; ADDED "Worker environment allowlists", "Worker git key".
- `verifier-pool`: ADDED "Verifier environment allowlists".

## Impact

- Breaking for users whose agents or checks relied on an inherited variable outside the built-in lists (a proxy setting, a private registry URL, a project's own `DATABASE_URL` on SQLite). They now name it in `runner.env`, `verifier.env` or `git.env`. On startup the daemon logs one `child environment allowlists` line with the configured names.
- A check that needs a token (for example `NPM_TOKEN` for a private registry) cannot get it through `verifier.env`: `*_TOKEN` is denied. This is deliberate. Such a check needs a credential file in the image, or a prepare step outside the orchestrator.
- Not changed:
  - The host work loops (`hosts/*/bin/work.mjs`). They run as the user's own session and build the agent's environment themselves.
  - The operator CLI's `lifecycle` spawn of the daemon. It passes the user's environment to the daemon on purpose.
  - The read-only `git rev-parse` lookups in `src/runs/runDir.ts`.
- A mounted key is still readable by any process of the container's user, including the check and the agent. The separate identities, and origin's per-ref restrictions, are what keep a worker from pushing the integration branch.

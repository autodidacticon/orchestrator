## MODIFIED Requirements

### Requirement: Agent command: environment and wait
The agent command SHALL run through `/bin/sh -c` in the clone with the loop's environment filtered by the runner allowlist ("Worker environment allowlists"), plus `ORCH_API`, `ORCH_LAUNCH_ID`, `ORCH_TOKEN`, `ORCH_RETRY_WINDOW_MS`, `ORCH_TASK_ID` and `ORCH_WORKTREE` (the clone), and without the store's connection variables; the loop SHALL wait for the agent command to exit.

#### Scenario: Agent sees its launch
- **WHEN** a command agent records its working directory and its `ORCH_LAUNCH_ID` and `ORCH_WORKTREE`
- **THEN** the working directory and `ORCH_WORKTREE` are the clone, and `ORCH_LAUNCH_ID` is the launch it was started for

## ADDED Requirements

### Requirement: Worker environment allowlists
The worker loop SHALL give its agent only the variables of its own environment that the built-in runner list or `ORCH_RUNNER_ENV` names, and its git commands only those the built-in git list or `ORCH_GIT_ENV` names. Each setting is a list of names or `*` patterns separated by commas or white space; a malformed entry is a refused setting (exit 2).

#### Scenario: Sentinel not inherited
- **WHEN** the loop's environment holds an unrelated secret and `ORCH_RUNNER_ENV=ORCH_TEST_RUNNER_ONLY` with that variable set
- **THEN** the agent's environment holds `ORCH_TEST_RUNNER_ONLY`, `ORCH_TOKEN` and `ORCH_WORKTREE`, and not the secret

#### Scenario: Malformed list
- **WHEN** `ORCH_RUNNER_ENV` is `A=b`
- **THEN** the loop refuses its settings with an error naming `ORCH_RUNNER_ENV`

### Requirement: Worker git key
With `ORCH_GIT_SSH_KEY_FILE` set, the worker loop SHALL give its git commands, its agent and the shim's `env` in `.orchestrator/mcp.json` `GIT_SSH_COMMAND` naming that file (with `ORCH_GIT_KNOWN_HOSTS_FILE` as in specs/integration-pipeline "Git SSH key file"), so the shim's report can push the launch branch. Without it the agent gets no `GIT_SSH_COMMAND`.

#### Scenario: Worker key reaches the agent
- **WHEN** `ORCH_GIT_SSH_KEY_FILE=/var/run/secrets/orchestrator/git/ssh-privatekey`
- **THEN** the agent's `GIT_SSH_COMMAND` is `ssh -i '/var/run/secrets/orchestrator/git/ssh-privatekey' -o IdentitiesOnly=yes`

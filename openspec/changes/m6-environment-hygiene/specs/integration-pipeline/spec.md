## MODIFIED Requirements

### Requirement: Check environment
The check command SHALL run with the same isolation as a spawned agent and its own allowlist ("Check environment allowlist"), with the git identity variables added, `ORCH_HOME` replaced by a directory inside the run's data directory, and `ORCH_URL`, `ORCH_REPO`, `ORCH_DATA_DIR` and `ORCH_RUN_ID` removed on every store kind. Repository code run by the check SHALL NOT be able to discover or stop any daemon of the user's through the run directory layout.

#### Scenario: Check sees an isolated home
- **WHEN** the check command is `echo "$ORCH_HOME" > home.txt && test -z "$ORCH_URL"`
- **THEN** the check passes and the recorded path is inside the run's data directory

#### Scenario: Check sees no store URL
- **WHEN** the check command is `env > check.env` on a daemon that withholds, whose environment holds `DATABASE_URL` and another variable set to the store URL, `DATABASE_URL_FILE`, and every name in `LIBPQ_VARS` with `PGPASSWORD` set, and `verifier.env` names all of them
- **THEN** `check.env` has none of those variables, not the password and not the `PGPASSWORD` value, so check output stored in job rows cannot carry them

#### Scenario: Check on a SQLite run keeps the project's database variables
- **WHEN** the check command is `env > check.env` on a daemon with a SQLite store and no Postgres input, whose environment holds `DATABASE_URL`, `APP_DATABASE` set to the same value, `DATABASE_URL_FILE`, `PGHOST` and `PGPASSWORD`, and `verifier.env` names them
- **THEN** `check.env` holds each of them with its value, has no `ORCH_URL` or `ORCH_RUN_ID` line, and its `ORCH_HOME` is inside the run directory

#### Scenario: Unrelated secret not inherited
- **WHEN** the daemon's environment holds a variable no allowlist names and the check command prints its environment
- **THEN** the output has neither the name nor its value

### Requirement: Check environment without withholding
While the daemon does not withhold (a SQLite store with no Postgres input), `DATABASE_URL`, `DATABASE_URL_FILE`, every libpq connection variable named in `LIBPQ_VARS` and every variable whose value is the resolved store URL SHALL reach the check unchanged when `verifier.env` names them, so a project's check can keep its own database variables, and SHALL NOT reach it otherwise.

#### Scenario: SQLite store written in the file
- **WHEN** the daemon's file sets `store.kind: sqlite` and `verifier.env: [DATABASE_URL]`, its environment holds `DATABASE_URL` and `ORCH_RUN_ID`, and the check command prints its environment
- **THEN** the printed environment holds `DATABASE_URL` with its value and has no `ORCH_RUN_ID` line

## ADDED Requirements

### Requirement: Check environment allowlist
The check and prepare commands SHALL take from the daemon's environment only the variables the built-in verifier list (`DEFAULT_ENV_ALLOW.verifier`: the base list of the agent allowlist and the git identity variables) or the file key `verifier.env` names. `verifier.env` is read at start, defaults to empty, and takes names or `*` patterns.

#### Scenario: A configured name reaches the check
- **WHEN** `verifier.env` is `[ORCH_TEST_CHECK_ONLY]`, the daemon's environment holds it, and the check prints its environment
- **THEN** the output holds `ORCH_TEST_CHECK_ONLY` with its value and `PATH`

### Requirement: Check environment: no credentials
The check and prepare commands SHALL NOT receive a model API credential, an operator credential or a git transport credential: no name matching `CHECK_DENIED_ENV` (among them `ANTHROPIC_*`, `OPENAI_*`, `CODEX_*`, `*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `AWS_*`, `GIT_SSH_COMMAND`, `SSH_AUTH_SOCK`), even when `verifier.env` names it or a pattern in it matches it.

#### Scenario: Model key named in verifier.env
- **WHEN** the daemon's environment holds `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GH_TOKEN` and `GIT_SSH_COMMAND`, `verifier.env` names each of them, and the check prints its environment
- **THEN** none of them is in the output, while a name `verifier.env` also names that matches no denied pattern is

#### Scenario: Name allowed to agents only
- **WHEN** `runner.env` names `ORCH_TEST_RUNNER_ONLY` and `verifier.env` does not
- **THEN** the check's environment has no `ORCH_TEST_RUNNER_ONLY`

### Requirement: Check environment: verifier pods
A verifier pod's check and prepare commands SHALL take their environment from the verifier loop's own environment by the same rule, with `ORCH_VERIFIER_ENV` in place of `verifier.env` (specs/verifier-pool "Verifier environment allowlists").

#### Scenario: Verifier pod check
- **WHEN** a verifier pod holds `ORCH_VERIFIER_ENV=NPM_CONFIG_REGISTRY`, `NPM_CONFIG_REGISTRY` and an unrelated secret in its environment, and the check prints its environment
- **THEN** the output holds `NPM_CONFIG_REGISTRY` and not the secret

### Requirement: Git environment allowlist
Every git subprocess the orchestrator runs (the daemon's git wrapper, its plain and bounded paths, and the worker loop's clone commands), with the hooks it runs, SHALL take from its parent's environment only the variables the built-in git list (`DEFAULT_ENV_ALLOW.git`) or the file key `git.env` names, then the fixed git settings.

#### Scenario: Hook sees the git list only
- **WHEN** the daemon's environment holds an unrelated secret, `ANTHROPIC_API_KEY` and a name `git.env` lists, and a git alias or hook prints its environment
- **THEN** the printout holds the listed name, `PATH`, `HOME` and `GIT_TERMINAL_PROMPT=0`, and neither the secret nor `ANTHROPIC_API_KEY`

### Requirement: Git environment allowlist: built-in list
The built-in git list SHALL hold the base list of the agent allowlist, the git identity variables, `GIT_CONFIG_GLOBAL`, and the transport pointers `GIT_SSH_COMMAND`, `GIT_SSH`, `GIT_SSH_VARIANT` and `SSH_AUTH_SOCK`, and no model credential.

#### Scenario: Git transport pointer reaches git only
- **WHEN** the daemon's environment holds `GIT_SSH_COMMAND` and `git.env` is empty
- **THEN** a git subprocess has it, and a spawned agent and the check command do not

### Requirement: Git SSH key file
With the file key `git.sshKeyFile` set to a mounted private key, every git subprocess SHALL run with `GIT_SSH_COMMAND` set to `ssh -i '<file>' -o IdentitiesOnly=yes`, followed by `-o UserKnownHostsFile='<file>' -o StrictHostKeyChecking=yes` when `git.knownHostsFile` is set too. The key's contents SHALL NOT be put in any environment. Both keys are read at start.

#### Scenario: Fetch from an SSH origin
- **WHEN** `git.sshKeyFile` names a key file and the daemon fetches from `git@host:org/repo.git` with an `ssh` on `PATH` that records its arguments
- **THEN** the recorded arguments hold `-i <file> -o IdentitiesOnly=yes` and the host, and no git subprocess environment holds the key's contents

#### Scenario: Mounted key wins
- **WHEN** `git.sshKeyFile` is set and the daemon's environment also holds a `GIT_SSH_COMMAND`
- **THEN** a git subprocess's `GIT_SSH_COMMAND` is the one built from `git.sshKeyFile`

## MODIFIED Requirements

### Requirement: Agent environment
A launch the daemon spawns SHALL take from the daemon's environment only the variables its allowlist names ("Agent environment allowlist"), never the whole environment, with these changes:
- `ORCH_HOME` replaced by a directory inside the run's data directory;
- `ORCH_URL`, `ORCH_REPO`, `ORCH_DATA_DIR` and `ORCH_RUN_ID` removed on every store kind;
- the agent variables `ORCH_LAUNCH_ID`, `ORCH_TOKEN`, `ORCH_API`, `ORCH_RETRY_WINDOW_MS`, `ORCH_TASK_ID`, and `ORCH_WORKTREE` added.

#### Scenario: Agent sees an isolated home
- **WHEN** a spawned agent's command writes `$ORCH_HOME` to a file
- **THEN** the path is inside the run's data directory, not the user's `~/.orchestrator`, and `ORCH_URL` is unset in the agent's environment

#### Scenario: Agent cannot list the user's runs
- **WHEN** a spawned agent runs `orchestrator-ctl runs`
- **THEN** the result lists no runs

#### Scenario: Agent sees no store URL
- **WHEN** a daemon that withholds has `DATABASE_URL` and `APP_DATABASE` set to the store URL, `DATABASE_URL_FILE`, and every name in `LIBPQ_VARS` with `PGPASSWORD` set in its environment, `runner.env` names all of them, and a spawned agent's command prints its environment
- **THEN** the printout has none of those variables, not the password and not the `PGPASSWORD` value

#### Scenario: Agent on a SQLite run keeps the project's database variables
- **WHEN** a daemon with a SQLite store and no Postgres input has `DATABASE_URL`, `APP_DATABASE` set to the same value, `DATABASE_URL_FILE`, `PGHOST` and `PGPASSWORD` in its environment, `runner.env` names them, and a spawned agent's command prints its environment; or a codex or opencode worker claims a launch from that daemon
- **THEN** the printout holds each of them with its value and no `ORCH_URL` or `ORCH_RUN_ID` line; the claim's `env` block has no key for any of them and has `ORCH_RUN_ID` empty

#### Scenario: Unrelated secret not inherited
- **WHEN** the daemon's environment holds a variable that no allowlist names, such as `ORCH_TEST_SENTINEL_SECRET`, and a spawned agent prints its environment
- **THEN** the printout has neither the name nor its value

### Requirement: Agent environment: withheld store variables
A launch the daemon spawns SHALL take its environment as "Agent environment" states, with this change:
- while the daemon withholds (specs/state-backend "Withholding follows the store": always on a Postgres store), `DATABASE_URL`, `DATABASE_URL_FILE`, every libpq connection variable named in `LIBPQ_VARS`, and every variable whose value is the resolved store URL removed (specs/state-backend "No store URL in child environments"), for every runner kind, even when `runner.env` names them.

#### Scenario: Codex claim env blanks the store variables
- **WHEN** a daemon that withholds has `DATABASE_URL`, `DATABASE_URL_FILE` and `PGHOST` set, and a codex or opencode worker claims a launch
- **THEN** the claim's `env` block and the daemon's agent environment for that launch give each of them an empty value

### Requirement: Agent environment: store variables passed without withholding
A launch the daemon spawns SHALL take its environment as "Agent environment" states, with this change:
- while the daemon does not withhold (a SQLite store with no Postgres input), `DATABASE_URL`, `DATABASE_URL_FILE`, every libpq connection variable named in `LIBPQ_VARS`, and every variable whose value is the resolved store URL are passed unchanged when the runner allowlist names them, and not passed otherwise.

#### Scenario: Claim env without withholding
- **WHEN** withholding is off and a codex or opencode worker claims a launch
- **THEN** the claim's `env` block and the daemon's agent environment have no key `DATABASE_URL`, `DATABASE_URL_FILE` or any name in `LIBPQ_VARS`, and still give `ORCH_RUN_ID` and `ORCH_URL` an empty value

## ADDED Requirements

### Requirement: Agent environment allowlist
The variables an agent takes from its parent's environment SHALL be those the built-in runner list names (`DEFAULT_ENV_ALLOW.runner` in `src/runs/childEnv.ts`) plus those the file key `runner.env` names. An entry is a variable name or a pattern where `*` stands for any run of characters. `runner.env` is read at start, defaults to empty, and an entry of other characters than letters, digits, `_` and `*` is refused.

#### Scenario: A configured name reaches the agent
- **WHEN** `runner.env` is `[ORCH_TEST_RUNNER_ONLY]` and the daemon's environment holds it, and a spawned agent prints its environment
- **THEN** the printout holds `ORCH_TEST_RUNNER_ONLY` with its value, and no name that only `verifier.env` or `git.env` names

#### Scenario: Malformed entry
- **WHEN** the config file sets `runner.env: ["$(id)"]`
- **THEN** the configuration is refused with an error naming `runner.env`

### Requirement: Agent environment allowlist: built-in list
The built-in runner list SHALL hold the base list `BASE_ENV` (`PATH`, `HOME`, `USER`, `LANG`, `LC_*`, `TMPDIR` and the like), the git identity variables, and the agent CLIs' configuration and model credentials (`ANTHROPIC_*`, `CLAUDE_CODE_*`, `OPENAI_*`, `CODEX_*`, `OPENCODE_*`, the `XDG_*` directories). It SHALL NOT hold a git transport credential such as `GIT_SSH_COMMAND` or `SSH_AUTH_SOCK`.

#### Scenario: Model key reaches the agent, git key pointer does not
- **WHEN** the daemon's environment holds `ANTHROPIC_API_KEY` and `GIT_SSH_COMMAND`, `runner.env` is empty, and a spawned agent prints its environment
- **THEN** the printout holds `ANTHROPIC_API_KEY` and has no `GIT_SSH_COMMAND`

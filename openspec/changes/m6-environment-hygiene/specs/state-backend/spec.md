## MODIFIED Requirements

### Requirement: No store URL in child environments
Check commands, agents of every runner kind together with the processes they start, and the git commands the daemon runs itself through its git wrapper (`src/workspace/git.ts`) together with the project git hooks they trigger, SHALL NOT receive `ORCH_RUN_ID`, on every store kind. This requirement covers environment variables only; what a child running as the daemon's user can still reach is stated in "Store credentials a child can still reach".

#### Scenario: Printed environments
- **WHEN** a daemon that withholds, whose environment holds `DATABASE_URL`, `DATABASE_URL_FILE`, every name in `LIBPQ_VARS` with `PGPASSWORD` set, and another variable with the store URL, all of them named in `runner.env` and `verifier.env`, runs a check command and a spawned agent that print their environment
- **THEN** neither printout contains any of those variables, the store password or the `PGPASSWORD` value, and unrelated allowlisted variables are kept

#### Scenario: URL from the config file
- **WHEN** a daemon that withholds takes `store.url` from an untracked config file and another variable, named in the allowlists, holds the same URL
- **THEN** that variable is absent from the check and agent environments, and no worktree contains the config file

#### Scenario: Hook run by a daemon git command
- **WHEN** a daemon that withholds, whose environment holds `DATABASE_URL`, `DATABASE_URL_FILE`, `ORCH_RUN_ID`, every name in `LIBPQ_VARS` and another variable with the store URL, all of them named in `git.env`, runs its kept-release work-in-progress commit or another `git commit`, and a project git hook that prints its environment runs under it
- **THEN** the printout contains none of those variables, not the store password and not the `PGPASSWORD` value, keeps unrelated allowlisted variables, and shows `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1` and `GIT_OPTIONAL_LOCKS=0`

#### Scenario: Store URL withheld after import
- **WHEN** a daemon that withholds registers the store URL after the git module has loaded, as it does once its configuration is resolved
- **THEN** the next daemon git command's environment no longer holds a variable with that URL

#### Scenario: Each libpq name is removed
- **WHEN** an environment holding one name from `LIBPQ_VARS` and an unrelated variable is passed through the child-environment filter in its default state (withholding), with no store URL withheld
- **THEN** the libpq name is removed and the unrelated variable is kept; `PGDATA` and other names outside the list are kept

#### Scenario: SQLite run passes the database variables
- **WHEN** a daemon on a SQLite store with no Postgres input, whose environment holds `DATABASE_URL`, another variable with the same value, `DATABASE_URL_FILE`, `PGHOST`, `PGPASSWORD` and `ORCH_RUN_ID` (with `store.kind: sqlite` written in the file), and whose `runner.env`, `verifier.env` and `git.env` name those variables, runs a check command, a spawned agent and a git commit whose hook print their environment
- **THEN** each printout holds `DATABASE_URL`, the other variable, `DATABASE_URL_FILE`, `PGHOST` and `PGPASSWORD` with their values, and no `ORCH_RUN_ID`; the git printout still shows `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1` and `GIT_OPTIONAL_LOCKS=0`

### Requirement: Database variables when not withholding
While the daemon does not withhold, `DATABASE_URL`, `DATABASE_URL_FILE`, the `LIBPQ_VARS` names and the variables whose value equals the store URL SHALL reach the children named in "No store URL in child environments" unchanged when the child's allowlist names them (`runner.env`, `verifier.env`, `git.env`), and SHALL NOT reach them otherwise. The daemon's own environment SHALL keep the variables it withholds from its children.

#### Scenario: Withholding off
- **WHEN** withholding is off and an environment holding `DATABASE_URL`, `ORCH_RUN_ID` and the libpq variables is passed through the child-environment filter
- **THEN** the database variables are kept with their values and `ORCH_RUN_ID` is dropped

#### Scenario: Withholding off, not allowlisted
- **WHEN** withholding is off, the daemon's environment holds `DATABASE_URL`, and no allowlist names it
- **THEN** neither the check command nor a spawned agent nor a git hook receives it

### Requirement: Withholding follows the store
The daemon SHALL withhold the store's variables from its children (see "No store URL in child environments") exactly when the store it opened is Postgres, or is SQLite while a Postgres input is set and the file does not write `store.kind` (see "Postgres inputs under SQLite", with its warning and event). A process that opens no store SHALL withhold. The daemon SHALL state at startup and in its config report whether it withholds (see "Withholding stated").

#### Scenario: A Postgres store withholds
- **WHEN** a daemon opens a Postgres store, whatever the config file and the environment hold
- **THEN** it withholds: its check commands, agents and git hooks see none of the store's variables, as in "No store URL in child environments"

#### Scenario: A SQLite store passes
- **WHEN** a daemon started with `orchestrator --repo`, with no `store` block in its config file, an empty `ORCH_RUN_ID`, and `runner.env` and `verifier.env` naming `DATABASE_URL`, `APP_DATABASE`, `DATABASE_URL_FILE`, `PG*` and an unrelated variable, opens a SQLite store with `DATABASE_URL` (holding a password), `APP_DATABASE` set to the same value, `DATABASE_URL_FILE`, `PGHOST` and `PGPASSWORD` in its environment, and runs a check command and a spawned agent that print their environment
- **THEN** both printouts hold all five variables and the unrelated one, no `ORCH_URL`, no variable that no allowlist names, and an `ORCH_HOME` inside the run directory; no `config.warning` event is appended; the report has `withholdsDatabaseVariables: false`

#### Scenario: Postgres inputs without store.kind
- **WHEN** the same SQLite daemon is started with `ORCH_RUN_ID=team-a`, or with a `store` block that sets only `flushDeadlineMs`
- **THEN** its check command and agent see none of `DATABASE_URL`, `APP_DATABASE`, `DATABASE_URL_FILE`, `PGHOST`, `PGPASSWORD` or `ORCH_RUN_ID`, and not the password; its log has one warning and its events one `config.warning` with code `postgresInputsUnderSqlite`, both naming `ORCH_RUN_ID` (or `store.flushDeadlineMs`); the report has `withholdsDatabaseVariables: true`

#### Scenario: store.kind written as sqlite
- **WHEN** the config file writes `store.kind: sqlite`, `ORCH_RUN_ID=team-a` is set, and the allowlists name the database variables
- **THEN** the daemon does not withhold, its children see the database variables and no `ORCH_RUN_ID`, and nothing warns

#### Scenario: No store opened
- **WHEN** a process that opened no store (an operator command, a library caller, the in-process test harness) builds a child environment, a claim's `env` block or a config report
- **THEN** it withholds: the store's variables are removed (blanked in a claim's `env` block), and the report has `withholdsDatabaseVariables: true`

#### Scenario: Variables named at startup
- **WHEN** a daemon starts with `DATABASE_URL`, `DATABASE_URL_FILE`, `PGHOST` and `PGPASSWORD` in its environment
- **THEN** its log has one info line with `withholds`, `storeKind` and `names` holding those four names, and the line holds neither the password nor the `PGHOST` value

#### Scenario: The config report states the rule
- **WHEN** an operator reads `GET /v1/config` of a running daemon, or its `config.json`
- **THEN** the store block has `withholdsDatabaseVariables`: `true` on a Postgres store or under the exception, `false` on a SQLite store otherwise

### Requirement: Database URL variables withheld from children
While the daemon withholds (see "Withholding follows the store": always on a Postgres store), check commands, agents of every runner kind together with the processes they start, and the git commands the daemon runs itself through its git wrapper (`src/workspace/git.ts`) together with the project git hooks they trigger SHALL NOT receive `DATABASE_URL`, `DATABASE_URL_FILE`, or any variable whose value equals a withheld store URL (the resolved `store.url`).

#### Scenario: Child environment filter
- **WHEN** the daemon withholds the store URL and builds a child environment from an environment holding `DATABASE_URL`, `DATABASE_URL_FILE`, `ORCH_RUN_ID`, variables whose values are the store URL (one of them with surrounding whitespace), and an unrelated variable, all of them named in the child's allowlist
- **THEN** none of those variables but the unrelated one is in the child environment

### Requirement: Libpq variables withheld from children
While the daemon withholds (see "Withholding follows the store": always on a Postgres store), the children named in "No store URL in child environments" SHALL NOT receive any libpq connection variable named in `LIBPQ_VARS` (`src/runs/childEnv.ts`: among them `PGHOST`, `PGHOSTADDR`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `PGPASSFILE`, `PGSERVICE`, `PGSERVICEFILE`, `PGSYSCONFDIR`, `PGSSLMODE`, `PGSSLCERT`, `PGSSLKEY` and `PGSSLROOTCERT`).

#### Scenario: Every libpq name in the child environment
- **WHEN** the daemon's environment holds every name in `LIBPQ_VARS` and an unrelated variable, all of them named in the child's allowlist, and a child environment is built while the daemon withholds
- **THEN** none of the `LIBPQ_VARS` names is in it and the unrelated variable is

## ADDED Requirements

### Requirement: Eval harness cases and selection
The repository SHALL hold an eval harness, `test/plugin-eval/`, run by `npm run eval:plugin`. The caller SHALL select the plugin (a checkout, or an npm spec of `@autodidacticon/orchestrator`), the cases, the repeat count, the seed, the operator, the model and the effort. A case SHALL be a directory, found by listing a cases root, holding `case.ts` (setup, short prompt, optional scripted operator, observation) and `grader.ts` (the grade and its labels).

#### Scenario: Cases are found by directory
- **WHEN** the harness lists `test/plugin-eval/cases/`
- **THEN** every subdirectory holding `case.ts` is a case whose id is the directory name, and a named case that is missing is an error

### Requirement: Eval grader isolation
The harness SHALL load a case's `grader.ts` only after the operator has stopped, and a case module SHALL NOT import it. An attempt SHALL be an error, and SHALL NOT be graded, when one of the grader's labels occurs in the prompt or in a file of the workspace as set up.

#### Scenario: A grader label in the workspace ends the attempt
- **WHEN** a case's setup writes a file that holds one of its grader's labels
- **THEN** the attempt is an error whose reason names the label and the file

### Requirement: Eval operators
The offline operator SHALL drive the selected plugin's own operator server (`bin/orchestrator.mjs mcp`, started in the plugin root with a minimal environment) over MCP and SHALL make no model calls. The `selftest` command and the default `npm test` path SHALL use only that operator. The opt-in codex operator SHALL give `codex exec`, with the selected plugin installed, only the case's prompt. Spawn-mode workers SHALL be scripted.

#### Scenario: The offline self-test covers every outcome
- **WHEN** `npm run eval:plugin -- selftest` runs with no credentials
- **THEN** `answer-question` is passed, `failing-grader-example` is failed, `operator-error` is an error and `hung-operator` is a timeout, and no attempt reports usage

### Requirement: Eval plugin installation and identity
The codex operator SHALL install the selected plugin into a fresh `CODEX_HOME` with `codex plugin marketplace add` and `codex plugin add`, with the selected package in the plugin's `node_modules`, and grant the operator tools' approvals under the plugin's key. The identity recorded SHALL be read from the installed root. An installation that differs from the selection, in its files, its launcher source or its package dist, SHALL make the attempt an error.

#### Scenario: The installed plugin is not the selected revision
- **WHEN** the plugin files Codex installed differ from the selected plugin's files
- **THEN** the attempt is an error naming the differing files and is not graded

### Requirement: Eval attempt isolation and teardown
Each attempt SHALL have its own Git repository, `ORCH_HOME`, fake tracker state and, for the codex operator, Codex home. A deadline SHALL bound the operator. Teardown SHALL end the operator's process tree, stop each daemon of the attempt with reap, check that every daemon, operator and worker pid has exited, and remove the scratch root, recording each check.

#### Scenario: Cleanup after a timeout
- **WHEN** the deadline passes while a scripted worker is blocked on a question
- **THEN** the outcome is a timeout, and the cleanup checks show the daemon, operator and worker pids exited without a forced kill and the scratch root removed

#### Scenario: Two runs from one seed are independent
- **WHEN** a case runs twice with the same seed
- **THEN** both attempts have the same fixture digest, but different repositories, `ORCH_HOME`s, tracker files and daemon pids, and each tracker holds only its own attempt's writes

### Requirement: Eval attempt record
Each attempt SHALL be appended as it ends, whatever its outcome, as one line of `attempts.jsonl` (`schema: orchestrator.plugin-eval.attempt/v1`) outside the scratch root. It SHALL hold: case, repeat, seed, selected revision, installed plugin identity, operator, model, effort, start and elapsed time, outcome (`passed`, `failed`, `error` or `timeout`), reason, usage, cleanup checks and trace. Usage the operator did not report SHALL be `{ available: false, reason }`, never zero.

#### Scenario: A rejected attempt is kept
- **WHEN** a grader fails an attempt
- **THEN** its record is in `attempts.jsonl` with outcome `failed`, the grader's reason and the full trace, and the attempt is not retried

### Requirement: Eval trace
An attempt's trace SHALL be ordered by arrival and numbered from 1. It SHALL hold the operator's tool calls and results, the run's daemon events, and the fixture writes: workspace files and commits, and tracker seeds, state changes and comments.

#### Scenario: The trace shows the question answered in order
- **WHEN** `answer-question` passes with the scripted operator
- **THEN** the trace shows the daemon's `agent.block` before the operator's `answer` call, and that call before the daemon's `operator.answer`. The calls begin with `status`, `start` and `import_graph` and end with `stop`.

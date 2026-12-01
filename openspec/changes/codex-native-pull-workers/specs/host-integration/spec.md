## MODIFIED Requirements

### Requirement: Skills: Codex edition and its discovery
The Codex host's edition of `import`, `run`, and `review` SHALL follow the rules of "Skills" with the differences stated under "Codex host", and additionally includes the native `work` skill. Codex SHALL find that edition where it discovers skills: each skill linked or copied as `~/.codex/skills/<name>` (under `CODEX_HOME`), or as `.agents/skills/<name>` in a target repository that vendors them.

#### Scenario: Codex edition has no work skill
- **WHEN** `hosts/codex/skills` is listed
- **THEN** it holds `import`, `run`, `review` and `work`

### Requirement: Codex host: skills
`hosts/codex/skills/` SHALL hold `import`, `run`, `review`, and `work` skills, named `orchestrator-import`, `orchestrator-run`, `orchestrator-review`, and `orchestrator-work`, with the behaviour of "Skills" except as follows. The Codex skills SHALL NOT reference `${CLAUDE_PLUGIN_ROOT}`. The Codex skills SHALL have no Claude Workflow section and SHALL name no Claude model as a default.

#### Scenario: Codex skill editions
- **WHEN** the host tests list `hosts/codex/skills/` and read each `SKILL.md`
- **THEN** the skills are `import`, `review`, `run` and `work`, each front matter names `orchestrator-<name>`, and none holds `${CLAUDE_PLUGIN_ROOT}`, a Claude Workflow heading, or a `claude-opus-`, `claude-sonnet-` or `claude-haiku-` model name

### Requirement: Codex host: skills in pull or mixed mode
When the mode in force is `pull` or `mixed` the Codex skills SHALL say so, SHALL use the native `orchestrator-work` skill when its prerequisites are met, and SHALL otherwise name the shell work loop or `spawn` as an explicit fallback.

#### Scenario: Pull mode offers spawn or the loop
- **WHEN** the mode in force is `pull` and no other session holds launches of the run
- **THEN** the `orchestrator-run` skill says so, shows `modeNote` when it is set, and offers `start` with `mode: "spawn"` or `node <hosts/codex>/bin/work.mjs --workers <n> --run-tag <tag> --capacity <config.capacity>` started from a shell

### Requirement: Session end hook: posting the ancestry
The Claude Code and OpenCode copies of `hooks/session-end.mjs` SHALL be identical. Their ancestry session end script SHALL collect its own ancestor process ids up to six levels within 300 ms, SHALL post `{ pids, reason }` to `POST /v1/attachments/ended` of every alive daemon under `ORCH_HOME` in parallel with 400 ms timeouts, SHALL NOT wait for any release, and SHALL exit 0 within the SessionEnd budget whatever happens. The session end script SHALL load no package code.

#### Scenario: Own pid first
- **WHEN** the hook posts to an alive daemon
- **THEN** the body's `pids` starts with the hook's own pid followed by its parent's, and holds at most seven ids

### Requirement: Session end hook: the reason
The legacy ancestry session end script SHALL read the hook input for `reason`, and SHALL use `sessionEnded` when the input has none or is not JSON. The hook is not needed to release a session's launches. The operator server ends its own attachment when its stdio closes, and the daemon ends attachments whose first pid is dead (operator-control "Session attachments"). What the hook adds is the host's reason.

#### Scenario: Input that is not JSON
- **WHEN** the legacy ancestry hook runs with stdin `not json` while a daemon is alive
- **THEN** it posts `reason` `sessionEnded` with its ancestry to that daemon and exits 0

### Requirement: Session end hook
Each host whose CLI has a session end event SHALL declare a `SessionEnd` hook for every reason that runs its own copy of `hooks/session-end.mjs` with `node`. The Claude Code plugin declares it in `hooks/hooks.json`, and the Codex host declares it as `[[hooks.SessionEnd]]` in `hosts/codex/config.toml`. OpenCode 1.18.30 has no session end event (`session.idle` fires after every turn), so the OpenCode host declares none and ships the script only as a copy.

#### Scenario: Session end releases its workers' launches
- **WHEN** a session whose MCP server holds an attachment with a claimed launch ends with reason `prompt_input_exit`
- **THEN** the daemon records the attachment as ended and the next reconcile releases the launch with `keep`

#### Scenario: Hook under the budget
- **WHEN** the hook runs with three alive daemons under `ORCH_HOME`
- **THEN** it exits 0 in under one second

#### Scenario: No daemon alive
- **WHEN** the hook runs with stdin `{ "reason": "x" }` and no run under `ORCH_HOME` has an alive daemon
- **THEN** it posts nothing and exits 0 within one second

#### Scenario: OpenCode session end
- **WHEN** an OpenCode session ends whose operator server holds an attachment with a claimed launch
- **THEN** no hook runs; OpenCode closes the server's stdio, the server ends its own attachment with reason `sessionEnded`, and the next reconcile releases the launch with `keep`

#### Scenario: Codex session end
- **WHEN** a Codex session ends whose operator server holds an attachment with a claimed launch, with the template's hooks in its config and trusted
- **THEN** Codex runs `hosts/codex/hooks/session-end.mjs` as a child of the codex process, which is also the operator server's ancestor, with input `reason` `"other"` and `session_id`; the daemon records only attachments bound to that Codex session identity as ended with reason `other`, and the next reconcile releases the launch with `keep`

### Requirement: Run skill says where a Codex worker's session is
The Codex `orchestrator-run` skill, in its shell fallback part, SHALL tell the user that `runner.codex.ephemeral: false` keeps each worker's session, listed by `codex resume --include-non-interactive` and `codex agents`, and how to find a launch's session: from its worktree, or by the thread id `orchestrator-work` prints, with `codex exec resume <thread_id>`. The default of `runner.codex.ephemeral` SHALL stay `true`. The skill SHALL NOT state that a Codex session has no subagents.

#### Scenario: The user asks where a worker went
- **WHEN** a pull-mode codex run is worked by the shell executable `orchestrator-work` and the user asks why its workers are not shown in their Codex session
- **THEN** the skill says each worker is a `codex exec` outside the session, that the default `runner.codex.ephemeral: true` keeps no session, that setting it to `false` in `orchestrator.yaml` before `start` keeps one, and that a launch's session is found with `codex resume --include-non-interactive` in its worktree (or `--all`) or with `codex exec resume <thread_id>`

#### Scenario: Subagents are not denied
- **WHEN** the host tests read the Codex run skill
- **THEN** it does not say that the session has no subagents, and says that the native `orchestrator-work` skill creates a fresh visible child for each launch, naming the README section

### Requirement: Codex host: skill start mode
Unless the user explicitly requests native pull work, when no daemon is running and `orchestrator.yaml` sets no `runner.mode`, the Codex skills SHALL call `start` with `mode: "spawn"`, so that the daemon runs the agents headless; otherwise they SHALL call `start` without `mode`, because an explicit mode overrides the file and is applied to a running daemon.

#### Scenario: No daemon and no mode in the file
- **WHEN** `status` reports no running daemon and the repository's `orchestrator.yaml` sets no `runner.mode`
- **THEN** the `orchestrator-run` skill calls `start` with `mode: "spawn"`; with `runner.mode` set in the file it calls `start` without `mode`

### Requirement: OpenCode host: more rewritten skill blocks
OpenCode skills SHALL additionally rewrite tracker connectors, server timeout, runner toolchain/kind lists and the shell pull-mode offer. Codex may add its native work skill and native execution, start and shutdown paragraphs; OpenCode SHALL retain its shell-worker behavior.

#### Scenario: Pull-mode offer rewritten
- **WHEN** the OpenCode run skill is compared with the Codex edition after the substitutions
- **THEN** the pull-mode offer naming `work.mjs --runner opencode --workers <n>` and the block naming the server's `timeout` in `opencode.json` are among the blocks that differ

### Requirement: OpenCode host: editions held by a host test
A host test SHALL hold the Codex and OpenCode editions of each shared skill to exactly the differences that "OpenCode host: skill editions" and "OpenCode host: more rewritten skill blocks" allow, and SHALL pin each rewritten or Codex-only block to its expected text (a hash of the block as the test normalises it), so a change anywhere in a rewritten block fails the test until the expectation is updated.

#### Scenario: A difference outside the rewritten blocks
- **WHEN** an OpenCode skill holds a block that differs from the Codex edition after the substitutions and holds none of the pinned phrases
- **THEN** the host test fails, naming the skill and quoting the start of the block

## ADDED Requirements

### Requirement: Codex scoped end hook
The Codex SessionEnd hook SHALL forward stdin `session_id` as `session: { host: "codex", id }`. It SHALL do nothing when that identity is missing or invalid and SHALL NOT send ancestry-only end requests. Other hosts SHALL retain their existing hooks.

#### Scenario: Shared desktop process
- **WHEN** a child's SessionEnd hook executes under a process shared with its parent and sibling
- **THEN** the request names only the child's identity and leaves the parent and sibling live

### Requirement: Codex native coordinator
The work skill SHALL start one fresh visible child per launch in this chat, using the effective Codex model and effort with no inherited conversation. It SHALL bound concurrency by the requested count, daemon capacity and free child slots and display task, launch, worker and child IDs. It SHALL follow the per-kind verdict for exact claims and the worker's preview verdict for negotiated claims.

#### Scenario: An equivalent Codex profile is eligible in pull mode
- **WHEN** the attached coordinator previews a task with an authorized Codex execution profile and the run permits that translation
- **THEN** it requests a negotiated native claim, repeats pending requests with the same private key and attachment, and waits for the daemon to grant the binding
- **AND** it reports the translation warning before spawning and binding a visible child with the granted model and effort

#### Scenario: Concurrent tasks and a dependent
- **WHEN** two tasks can run concurrently and a third depends on their verified results
- **THEN** two visible children work separate launches and a fresh child starts the dependent only after admission

#### Scenario: Human intervention
- **WHEN** a child opens a question or a milestone needs review
- **THEN** the coordinator surfaces it and uses answer or the review skill before continuing, without shell restart

#### Scenario: Desktop spawn returns only a task handle
- **WHEN** native spawn returns a task handle without a child thread UUID
- **THEN** the child reports its own CODEX_THREAD_ID, the coordinator binds that UUID and acknowledges success without starting a new turn, and the child waits for that acknowledgement before edits or submission
- **AND** missing identity or acknowledgement times out after 60 seconds and ends the child without edits; the coordinator releases the claim with keep

### Requirement: Codex native worker safety and completion
Each child SHALL probe its claimed worktree's write access before edits, follow the brief, heartbeat and consume notices, stop on revocation, and submit acceptance evidence through `launch_report`. A denied permission or unavailable profile SHALL release with keep and an actionable reason. The coordinator SHALL collect runtime usage and release a child that ends without valid submission. It SHALL NOT promise survival after host shutdown.

#### Scenario: Denied worktree access
- **WHEN** the child cannot write its isolated worktree
- **THEN** the claim is released with keep and the exact narrow directory needed is reported without widening permissions

#### Scenario: Final text without submission
- **WHEN** a child returns a final message without a daemon submission
- **THEN** the coordinator treats it as incomplete and releases the launch with keep

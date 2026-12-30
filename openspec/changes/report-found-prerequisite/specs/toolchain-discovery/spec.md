## MODIFIED Requirements

### Requirement: Derived allowed tools
When the runner kind in force is `claude-code`, the daemon SHALL derive the allow list for the agents it spawns from the toolchains found in the repository root: the base rules `Bash(git:*)`, `mcp__orchestrator__heartbeat`, `mcp__orchestrator__report`, `mcp__orchestrator__block`, `mcp__orchestrator__prerequisite`, `mcp__orchestrator__inbox`, and `mcp__orchestrator__log` always.

#### Scenario: Node rules derived
- **WHEN** the repository has `package.json` with a test script and no lockfile
- **THEN** the effective allow list is the base rules followed by `Bash(npm test:*)`, `Bash(npm run:*)`, `Bash(npm install:*)`, `Bash(npm exec:*)`, `Bash(node:*)`, `Bash(npm ci:*)`, and `Bash(npx:*)`

#### Scenario: Several toolchains contribute
- **WHEN** the repository has a `Makefile` with a `test` target and `Cargo.toml`
- **THEN** the allow list contains `Bash(make:*)` and `Bash(cargo:*)` after the base rules

#### Scenario: File extends without copying the command
- **WHEN** `orchestrator.yaml` sets `runner.claude.allowedTools: ["Bash(docker:*)"]` and nothing else
- **THEN** the allow list is the derived list followed by `Bash(docker:*)`, and the runner command is still the default template

#### Scenario: Derivation turned off
- **WHEN** the file sets `runner.claude.deriveTools: false` and `runner.claude.allowedTools: ["Bash(make:*)"]` in a Node repository
- **THEN** the allow list is the base rules followed by `Bash(make:*)` and contains no `npm` rule

#### Scenario: Unsafe rule rejected
- **WHEN** a `start` argument adds the rule `Bash(echo "$HOME")`
- **THEN** the argument is refused with 400 naming the rule and nothing changes

#### Scenario: Claimed launch gets no list
- **WHEN** a worker claims a launch in `pull` mode
- **THEN** no runner command is composed for it and the claim response carries no allow list

#### Scenario: No list under Codex
- **WHEN** the file sets `runner.kind: codex` in a Node repository
- **THEN** `config.allowedTools` has `value: []`, empty parts, and `applied: false`

#### Scenario: Derived rules as OpenCode bash patterns
- **WHEN** an opencode launch is spawned with the derived rules `Bash(git:*)`, `Bash(npm test:*)`, and `Bash(git status)` under `permission: derived`
- **THEN** its permission ruleset allows the bash patterns `git *`, `npm test *`, and `git status`

### Requirement: Runner command composition
Each runner kind SHALL have one command template with its own slots.

`DEFAULT_CLAUDE_COMMAND` SHALL be a template with an `{allowedTools}` slot in place of the fixed `--allowedTools` list, and with `{model}` and `{effort}` slots carrying `--model {model} --effort {effort}`.

#### Scenario: Default template filled
- **WHEN** a launch is spawned in a Node repository with no file
- **THEN** the command run contains `--allowedTools "Bash(git:*)" "mcp__orchestrator__heartbeat" "mcp__orchestrator__report" "mcp__orchestrator__block" "mcp__orchestrator__prerequisite" "mcp__orchestrator__inbox" "mcp__orchestrator__log" "Bash(npm test:*)"` followed by the remaining node rules, and `--model claude-opus-5-5 --effort medium`

#### Scenario: Codex template filled
- **WHEN** `DEFAULT_CODEX_COMMAND` is filled for a launch
- **THEN** no `{…}` slot remains, and `hasModelSlot` and `hasEffortSlot` are true while `hasAllowedToolsSlot` is false

#### Scenario: OpenCode template filled
- **WHEN** `DEFAULT_OPENCODE_COMMAND` is filled for a launch
- **THEN** no `{…}` slot remains, and `hasModelSlot` and `hasEffortSlot` are true while `hasAllowedToolsSlot` is false

#### Scenario: Verbatim command without the slot
- **WHEN** the file sets `runnerCommand` to a command with its own fixed `--allowedTools` list and no `{allowedTools}`, `{model}`, or `{effort}`
- **THEN** that command runs unchanged and `config.allowedTools.applied`, `config.model.applied`, and `config.effort.applied` are false

#### Scenario: Later launches pick up a change
- **WHEN** `Bash(docker:*)` is added through the configuration route while T1's agent is live and T2 is launched afterwards
- **THEN** T2's command contains `Bash(docker:*)` and T1's process is unchanged

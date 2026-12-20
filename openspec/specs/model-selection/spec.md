# Model Selection Specification

## Purpose
How the worker model and effort level are decided for a launch: a run default resolved with provenance, a per-task selector in the payload, validation of both, the moment the choice is fixed, and how runners, workers, and operators see it.

## Requirements

### Requirement: Run default model and effort
The run default SHALL be the model and effort of the kind in force, resolved through the configuration layers as the flat keys `model` and `effort`: an argument (a `start` argument, a `--set` flag, or a runtime override) beats the file, which beats the default, and the resolved record SHALL carry the source of each. Neither key SHALL be detected or pinned, and neither SHALL be start-only.

#### Scenario: Defaults without a file
- **WHEN** the daemon starts in a repository with no `orchestrator.yaml` and no overrides
- **THEN** `config.model` is `{ value: "claude-opus-5-5", source: "default" }` and `config.effort` is `{ value: "medium", source: "default" }`

#### Scenario: File sets the model and an argument sets the effort
- **WHEN** `orchestrator.yaml` sets `runner.claude.model: opus` and the daemon starts with `--set effort=high`
- **THEN** `config.model` is `{ value: "opus", source: "file" }` and `config.effort` is `{ value: "high", source: "argument" }`

#### Scenario: Codex default model
- **WHEN** the file sets `runner.kind: codex` and no model
- **THEN** `config.model` is `{ value: "gpt-6-astra", source: "default" }`, not a Claude model

#### Scenario: OpenCode model shape
- **WHEN** the kind in force is `opencode` and `PUT /v1/config` carries `model: "opencode/big-pickle"`, then the kind in force is `claude-code` and a patch carries the same model
- **THEN** the first is 200 and `config.model` is `{ value: "opencode/big-pickle", source: "argument" }`; the second is 400 naming `model`; `opencode/a/b`, `/x`, `x/`, and `a b/c` are refused for `opencode`

#### Scenario: Stored flat override read as Claude Code's
- **WHEN** a run's stored override document, written before runner kinds, holds `{ model: "opus" }`
- **THEN** it is read as `claude.model`, and under `claude-code` `config.model` is `{ value: "opus", source: "argument" }`

### Requirement: Task selectors
A task MAY specify runner, model and effort. Graph validation SHALL reject unknown runners and invalid selector shapes, naming the node and key. Without a runner, a portable pull task with a registered model SHALL use its registered runner. Other tasks without a runner SHALL use the run kind. Missing model or effort SHALL use that source kind's defaults. Negotiation SHALL preserve the request separately from the effective profile.

#### Scenario: Selectors load from the graph file
- **WHEN** profile equivalence is off and a node declares `model: claude-sonnet-5-5` and `effort: low`
- **THEN** the loaded node's payload carries both values

#### Scenario: Runner selector loads from the graph file
- **WHEN** profile equivalence is off and a node declares `runner: codex`
- **THEN** the loaded node's payload carries `runner: codex`

#### Scenario: Codex-only level loads
- **WHEN** profile equivalence is off and a node declares `effort: ultra`
- **THEN** the loaded node's payload carries `effort: ultra`

#### Scenario: Invalid effort refused at load
- **WHEN** profile equivalence is off and a node declares `effort: huge`
- **THEN** loading fails and the error names the node and `effort`

#### Scenario: Unknown runner refused at load
- **WHEN** profile equivalence is off and a node declares `runner: bogus`
- **THEN** loading fails and the error names the node and `runner`

#### Scenario: Provider/model selector
- **WHEN** profile equivalence is off and node A declares `model: opencode/big-pickle`, node O declares it with `runner: opencode`, and node C declares it with `runner: codex`, on a run whose kind is `claude-code`
- **THEN** loading fails naming C and `model`; without C, A's launch runs `claude-code` with `claude-opus-5-5` and O's runs `opencode` with `opencode/big-pickle`

#### Scenario: Unsafe model refused at load
- **WHEN** profile equivalence is off and a node declares `model: "opus; rm -rf /"`
- **THEN** loading fails and the error names the node and `model`

### Requirement: Resolution fixed at preparation
Outside negotiated pull equivalence, preparation SHALL fix runner from the task or run kind, model from a task value of that kind's shape or that kind's default, and effort from the task or that kind's default. launch.created SHALL record runner, model, effort, and effortRequested when present. A portable pull launch SHALL record this as its source profile and finalize its execution profile only through its first negotiated binding.

#### Scenario: Task selector wins over the run default
- **WHEN** profile equivalence is off and the run default effort is `medium` and T2 declares `effort: high`
- **THEN** T2's launch has `effort: high` and T1's launch, with no selector, has `effort: medium`

#### Scenario: Override applies to later launches only
- **WHEN** profile equivalence is off and T1's launch was prepared under model `claude-opus-5-5`, the operator sets `model` to `claude-sonnet-5-5`, and T2 is prepared afterwards
- **THEN** T1's launch still has `claude-opus-5-5` and T2's launch has `claude-sonnet-5-5`

#### Scenario: Retry resolves again
- **WHEN** profile equivalence is off and T1's first launch failed under effort `medium` and the operator set `effort` to `high` before the retry was prepared
- **THEN** the retry launch has `effort: high`

#### Scenario: Kind recorded on the launch
- **WHEN** profile equivalence is off and a launch is prepared under the default configuration
- **THEN** the launch row and its `launch.created` payload carry `runner: "claude-code"`, and under run kind `codex` they carry `runner: "codex"`

#### Scenario: Kind override applies to later launches only
- **WHEN** profile equivalence is off and T1's launch was prepared under `claude-code`, the operator sets `runnerKind` to `codex`, and T3 is prepared afterwards
- **THEN** T1's launch still has `runner: "claude-code"` and T3's launch has `runner: "codex"`

#### Scenario: Codex defaults for a task without selectors
- **WHEN** profile equivalence is off and the run kind is `codex` and a task declares neither `model` nor `effort`
- **THEN** its launch has `model: "gpt-6-astra"` and `effort: "medium"`

#### Scenario: Task runner selector wins over the run kind
- **WHEN** profile equivalence is off and the run kind is `claude-code` and a task declares `runner: codex` and no `model` or `effort`
- **THEN** its launch, its `launch.created` payload, its `status.liveLaunches[]` entry, and its claim response carry `runner: "codex"`, `model: "gpt-6-astra"`, and `effort: "medium"`, while a task without a selector in the same run gets `runner: "claude-code"` and `model: "claude-opus-5-5"`

#### Scenario: Ultra falls back under Claude Code
- **WHEN** profile equivalence is off and a task declares `effort: ultra` and the run kind is `claude-code`
- **THEN** its launch has `effort: "max"` and `launch.created` carries `effortRequested: "ultra"`; under `codex` the launch keeps `effort: "ultra"` and no `effortRequested` is recorded

#### Scenario: Effort checked against the task's kind
- **WHEN** profile equivalence is off and the run kind is `claude-code`, task CU declares `runner: codex` and `effort: ultra`, and task K declares `effort: ultra` and no runner
- **THEN** CU's launch keeps `effort: "ultra"` with no `effortRequested`, and K's launch has `effort: "max"` with `effortRequested: "ultra"`

### Requirement: Runners and workers receive the values
Spawn commands SHALL receive the launch's final model and effort. Claims SHALL carry its final runner, model, and effort, and briefs SHALL identify that runner. Exact selections SHALL retain CLI validation of model availability and normal failed-launch reporting. Negotiated selections SHALL first satisfy the matrix rules; the target CLI remains the final validator of actual model access.

#### Scenario: Spawned command carries the flags
- **WHEN** profile equivalence is off and a launch with `model: claude-opus-5-5` and `effort: medium` is spawned with the default runner command
- **THEN** the command run contains `--model claude-opus-5-5 --effort medium`

#### Scenario: Claimed launch carries the values
- **WHEN** profile equivalence is off and a worker claims a launch whose task declares `model: claude-sonnet-5-5`
- **THEN** the claim response has `runner: "claude-code"`, `model: "claude-sonnet-5-5"`, and the run default `effort`

#### Scenario: Brief input carries the kind
- **WHEN** profile equivalence is off and a launch prepared under `codex` is briefed
- **THEN** its brief input has `runner: { kind: "codex" }` and no allow list

#### Scenario: Unknown model fails the launch
- **WHEN** profile equivalence is off and a task declares `model: not-a-model` and its launch is spawned
- **THEN** the process exits at once, the launch ends dead, and the task's attempt is recorded as failed with the exit visible in the launch log

### Requirement: Selection visible to operators
`status.liveLaunches[]` SHALL carry each launch's `runner`, `model`, and `effort`. The configuration block in `status`, `config.json`, `GET /v1/config`, and the `start` result SHALL carry `model` and `effort` as `{ value, source, applied }`, where `applied` is whether the runner command in force contains the corresponding slot.

#### Scenario: Live launch shows its selection
- **WHEN** T2 is live with `effort: high`
- **THEN** `status.liveLaunches` has an entry for T2 with `effort: "high"`, its `model`, and its `runner`

#### Scenario: Verbatim runner command marks the keys unapplied
- **WHEN** the file sets `runnerCommand` to a command without `{model}` or `{effort}`
- **THEN** `config.model.applied` and `config.effort.applied` are both false

### Requirement: Profile hold at admission
For an unstarted task, the profile hold SHALL mark model or effort missing when the value comes from a source-kind default rather than a task or configured leaf, unless spawn mode ignores that key's template slot. In portable pull mode, a recognized explicit source model and effort SHALL count as task values even if they name a different provider. Missing source defaults SHALL still hold admission; target worker defaults SHALL NOT confirm them.

#### Scenario: A task on built-in defaults is held

- **WHEN** profile equivalence is off and the profile hold is on, the run's `claude-code` model and effort come from built-in defaults, and two tasks are ready: A with no selector and B with `model` and `effort` in its payload
- **THEN** after a tick B has a launch, and A is `unstarted` with no launch row, no `launch.created` event and no transition
- **AND** `status.paused` and `status.stalled` are false and `status.deferred` is empty

#### Scenario: A held task takes no capacity

- **WHEN** profile equivalence is off and the profile hold is on, `capacity` is 1, a held task sorts first and a second ready task has both selectors
- **THEN** one tick launches the second task

#### Scenario: Setting the built-in values confirms them

- **WHEN** profile equivalence is off and a held task's run sets `model: claude-opus-5-5` and `effort: medium` through `configure`
- **THEN** on the next tick the task has a launch with that model and effort, and the configuration reports source `argument` for both

#### Scenario: One key set is not enough

- **WHEN** profile equivalence is off and only the model is set
- **THEN** the task stays `unstarted` and its missing keys are `["effort"]`

#### Scenario: The hold is per kind

- **WHEN** profile equivalence is off and a `claude-code` run has set its model and effort, and a task with `runner: codex` and no other selector is ready while the `codex` leaves are defaults
- **THEN** the task is held with runner `codex` and missing keys `["model", "effort"]`
- **AND** after `codex.model` and `codex.effort` are set it is launched on the next tick

#### Scenario: A value the kind does not take does not confirm

- **WHEN** profile equivalence is off and a task with `model: opencode/big-pickle` and `effort: high` is ready on a `claude-code` run whose leaves are defaults
- **THEN** the model is not bound, its source is the leaf's `default`, and the task is held with missing keys `["model"]`

#### Scenario: A slot the template lacks does not hold in spawn mode

- **WHEN** profile equivalence is off and the profile hold is on, the mode is `spawn`, and the kind's command template has neither `{model}` nor `{effort}`
- **THEN** a task with no selector has no missing key and is launched
- **AND** with the mode `pull` or `mixed` the same task is held with missing keys `["model", "effort"]`, and after the mode is set to `spawn` it is launched on the next tick

#### Scenario: Only admission is held

- **WHEN** profile equivalence is off and the profile hold is on, two tasks were launched after the model and effort were set, one of them is waiting on a question, and both keys are then cleared
- **THEN** the waiting task is resumed when its answer arrives, and the other launch stays live
- **AND** when the other task's attempt fails it returns to `unstarted` and gets no further launch until both keys are set again

### Requirement: Profile sources of a task
A task's source profile SHALL carry runner, model, effort and each value's provenance: task for accepted selectors, otherwise argument, file, or default from its source kind. Portable pull requests SHALL identify registered source selectors before destination binding. Their effective profile and mapping provenance SHALL be reported separately; a mapping SHALL NOT be misreported as an unchanged task selection.

#### Scenario: An effort fallback comes from the task

- **WHEN** profile equivalence is off and a task with `effort: ultra` runs under `claude-code`
- **THEN** its profile has `effort` `max` and `effortSource` `task`

#### Scenario: A file value is a file source

- **WHEN** profile equivalence is off and `orchestrator.yaml` sets `runner.claude.model` and `runner.claude.effort`, also to the built-in values, and a task has no selector
- **THEN** its profile has `modelSource` and `effortSource` `file`, and the profile hold does not hold it

#### Scenario: An unbound model takes the leaf's source

- **WHEN** profile equivalence is off and a task with a `provider/model` selector runs under `claude-code` or `codex`
- **THEN** its model is the kind's leaf value and `modelSource` is that leaf's source

### Requirement: Per-kind model and effort keys
The configuration SHALL carry a model and an effort per runner kind (see worker-runners "Runner kinds and defaults"): `runner.claude.model`, defaulting to `claude-opus-5-5`, and `runner.claude.effort` for `claude-code`; `runner.codex.model`, defaulting to `gpt-6-astra`, and `runner.codex.effort` for `codex`; `runner.opencode.model`, defaulting to `anthropic/claude-opus-5-5`, and `runner.opencode.effort` for `opencode`; each effort defaulting to `medium`.

#### Scenario: Each kind has its own defaults
- **WHEN** the configuration is parsed with no `runner` block
- **THEN** `runner.claude` has model `claude-opus-5-5` and effort `medium`, `runner.codex` has model `gpt-6-astra` and effort `medium`, and `runner.opencode` has model `anthropic/claude-opus-5-5` and effort `medium`

### Requirement: Model shape per kind
Claude Code and Codex models SHALL match `^[A-Za-z0-9][A-Za-z0-9._:-]*$`. OpenCode SHALL accept a provider followed by one or more slash-separated model segments of that shape, splitting provider at the first slash. Empty or traversal segments, whitespace, shell metacharacters, and inline hash variants SHALL be refused. This additive shape SHALL apply to all validation surfaces independently of equivalence mode.

#### Scenario: One slash for opencode and none for the other kinds
- **WHEN** model names are checked against each kind's shape
- **THEN** `opencode/big-pickle` and `ollama/qwen3.6:35b-mlx` have the OpenCode shape, while `big-pickle` and `a/-b` do not
- **AND** names containing slashes have neither the Claude Code nor Codex shape, while `gpt-6-astra` has the Codex shape

#### Scenario: Nested OpenCode model IDs
- **WHEN** model names include `opencode/a/b` or `openrouter/deepseek/deepseek-v4.1-flash-1017`
- **THEN** both have the OpenCode shape, with the first component identifying the serving provider and the remaining model ID kept intact

#### Scenario: Unsafe nested identifiers
- **WHEN** an OpenCode selector contains `openrouter//model`, `openrouter/../model`, whitespace, a shell metacharacter, or an inline `#high`
- **THEN** graph and configuration validation refuse it without executing or normalizing its contents

#### Scenario: Nested configuration and pricing keys
- **WHEN** the same valid OpenRouter selector is supplied through file, CLI, MCP, HTTP configuration, or a model price key
- **THEN** every surface accepts its syntax consistently and a flat override still follows existing runner-kind binding rules

### Requirement: Model shape enforced on configuration values
A file value, a namespaced argument, or a flat argument bound to a kind SHALL be refused naming the key when it lacks the kind's shape; a flat `model` not yet bound to a kind SHALL take either shape and apply only to a kind whose shape it has.

#### Scenario: A value without the kind's shape is refused naming the key
- **WHEN** the file sets `runner.opencode.model: big-pickle`, or `--set opencode.model=big-pickle` is given, or `--set model=opencode/big-pickle` is given while the kind in force is `claude-code`
- **THEN** the file is refused with a message naming `provider/model`, and each flag is refused with an error that begins `--set opencode.model` or `--set model`

#### Scenario: An unbound flat model applies only to a kind of its shape
- **WHEN** the overrides hold a flat `model: opencode/big-pickle` not bound to a kind and the kind in force is `claude-code`
- **THEN** `config.model` is `{ value: "claude-opus-5-5", source: "default", applied: true }`

### Requirement: Kind keys and flat argument binding
An argument MAY name a kind's key directly (`claude.model`, `codex.effort`); a flat `model` or `effort` argument SHALL bind to the kind in force when it is written, or to a `runnerKind` in the same patch, so changing the kind later does not carry one kind's model to another.

#### Scenario: A flat model binds to the kind in the same patch
- **WHEN** `--set runnerKind=codex` and `--set model=gpt-6-astra` are given together, and the `runnerKind` override is later cleared
- **THEN** the overrides are `{ runnerKind: "codex", codex: { model: "gpt-6-astra" } }`; after the clearing `config.model` is `{ value: "claude-opus-5-5", source: "default" }` and `config.codex.model` is still `{ value: "gpt-6-astra", source: "argument" }`

#### Scenario: Dotted keys name a kind directly
- **WHEN** `--set codex.model=gpt-6-pro` and `--set claude.effort=high` are given
- **THEN** the overrides are `{ codex: { model: "gpt-6-pro" }, claude: { effort: "high" } }`

### Requirement: Task effort selector levels
A present `effort` SHALL be one of the levels some runner kind accepts (`low`, `medium`, `high`, `xhigh`, `max`, and `ultra` for `codex`; see worker-runners "Per-kind effort sets"); whether the chosen kind accepts it is checked when the launch is prepared, not at load.

#### Scenario: A level the task's kind lacks loads
- **WHEN** a node declares `runner: claude-code` and `effort: ultra`
- **THEN** loading succeeds and the node's payload carries both values; the level is checked against `claude-code` only when the launch is prepared

### Requirement: Task model selector shape
A model SHALL have its explicit task runner's shape, or some kind's shape when no runner is set. Imports SHALL retain this rule and report refused model labels as ignored. Outside portable pull equivalence, a model of another kind's shape SHALL use the execution kind's default at preparation. Portable pull resolution SHALL preserve a recognized original model identity for mapping instead of discarding it into that default.

#### Scenario: Import model label beside a runner label of another kind
- **WHEN** profile equivalence is off and an import maps issue A labelled `model:opencode/big-pickle`, issue B labelled `runner:codex` and `model:opencode/big-pickle`, and issue C labelled `runner:opencode` and `model:opencode/big-pickle`
- **THEN** A's payload carries `model: opencode/big-pickle`, B's carries `runner: codex` and no `model`, C's carries both, and the import summary lists `{ id: "B", label: "model:opencode/big-pickle" }` under `ignoredLabels`

### Requirement: Effort checked against the chosen kind
Outside negotiated pull equivalence, a supported effort SHALL be kept and an unsupported level SHALL use the kind's existing fallback, recording effortRequested. Negotiated effort SHALL instead satisfy the model-aware matrix and explicit loss policy before binding; kind-wide support alone SHALL NOT authorize an unsupported model variant.

#### Scenario: Ultra falls back under OpenCode
- **WHEN** profile equivalence is off and the run kind is `opencode` and a task declares `effort: ultra`
- **THEN** its launch has `runner: "opencode"`, `model: "anthropic/claude-opus-5-5"` and `effort: "max"`, and its `launch.created` payload carries `effortRequested: "ultra"`

### Requirement: Launch selection fixed after preparation
Prepared runner, model, effort, and effortRequested SHALL remain fixed, except that a new portable, never-claimed pull launch may finalize them in its first negotiated binding. After successful binding they SHALL be immutable. Later configuration applies only to future preparations or unbound negotiations; retries create new launches that resolve again. A live, waiting, submitted, or previously claimed launch SHALL NOT be retargeted in place.

#### Scenario: Stored launch row unchanged by an override
- **WHEN** profile equivalence is off and T1's live launch was prepared with `model: claude-opus-5-5` and `effort: medium`, and the operator then sets `model` to `claude-haiku-5-5` and `effort` to `low`
- **THEN** the configuration reports `claude-haiku-5-5` with source `argument`, and T1's stored launch row still has `model: claude-opus-5-5` and `effort: medium`

### Requirement: Profile hold and the runner mode
In `pull` and `mixed` mode the kind's command template slot for a key SHALL NOT be consulted, and the mode SHALL be read every time the missing-key rule of "Profile hold at admission" is evaluated. The runner kind SHALL never be a reason to hold.

#### Scenario: A mode change is read at once
- **WHEN** the profile hold is on, the mode is `pull`, the kind's command template has neither `{model}` nor `{effort}`, a task with no selector is held, and the mode is set to `spawn`
- **THEN** the task's profile shows `held: false` and no missing key before any tick, and the next tick launches it

#### Scenario: A runner selector alone does not hold
- **WHEN** the profile hold is on and a task declares `runner: codex`, `model: gpt-6-astra` and `effort: medium` on a `claude-code` run
- **THEN** the task has no missing key and its launch has `runner: "codex"`

### Requirement: Held task removed before admission
The profile hold SHALL narrow task-lifecycle "Admission" as the scope filter (scheduling-policy "Scope filter at admission") does: a ready task with a held profile SHALL be removed from the `ready` list before admission. A task with a held profile SHALL take no capacity, defer no other task and not be listed in `status.deferred`. A task with a held profile SHALL stay `unstarted` and SHALL NOT be transitioned, and no launch row and no event SHALL be written for it.

#### Scenario: No transition and no deferral for a held task
- **WHEN** the profile hold is on, task A on built-in defaults and task B with both selectors are ready, and a tick runs
- **THEN** B has a launch, A is `unstarted` with no launch row, no `launch.created` event and no `transition` event, and `status.deferred` is empty

### Requirement: Confirming a held profile by setting
Confirming SHALL be setting: any value of the kind's model or effort from `start`, `configure`, `--set` or `orchestrator.yaml` SHALL end the hold for that key, also when it equals the built-in value. There SHALL be no confirm call and no new stored state for confirming.

#### Scenario: A file value equal to the built-in one confirms
- **WHEN** the profile hold is on in a pull-mode run whose `orchestrator.yaml` sets `runner.claude.model: claude-opus-5-5` and `runner.claude.effort: medium`, and a graph with task T1 and task T2 depending on T1 is loaded
- **THEN** T1 is claimable, and T2's profile has `modelSource` and `effortSource` `file`, `held: false` and no missing key

### Requirement: Profile hold applies to admission only
Only admission SHALL be held. A waiting task that is resumed, a parked launch, a live launch and a recovery launch of the same attempt SHALL NOT be held. A retry, and a launch after a release, an unblock or a reopen, come from admission and SHALL be held like a first launch.

#### Scenario: A retry waits for both keys
- **WHEN** the profile hold is on, task F's launch was prepared after the model and effort were set, both keys are then cleared, and F's attempt fails
- **THEN** F returns to `unstarted` and gets no new launch while only the model is set again, and gets its second launch, with attempt 2, once the effort is set too

### Requirement: Profile hold is not a pause
The profile hold SHALL NOT be a pause and SHALL NOT be the hold after a gap: `paused` and `stalled` SHALL stay false, and the idle exit SHALL work as for a quiet run. The hold SHALL NOT change any built-in model or effort.

#### Scenario: Held run reports no pause and keeps the built-in values
- **WHEN** the profile hold is on and a task on built-in defaults is held after a tick
- **THEN** `status.paused` and `status.stalled` are false, and the held profile still shows model `claude-opus-5-5` and effort `medium` with source `default`

### Requirement: In-memory configuration as the file source
An in-memory configuration with no file SHALL count as the file for a value that differs from the default.

#### Scenario: In-memory values are file values
- **WHEN** the daemon runs on an in-memory configuration with no file that sets `runner.claude.model: claude-sonnet-5-5` and `runner.claude.effort: high`, and a task has no selector
- **THEN** the task's profile has `modelSource` and `effortSource` `file`, and the profile hold does not hold it

### Requirement: Profile sources for every runner kind
Source provenance SHALL follow one rule across runner kinds, including the kind in force. Existing selection fields SHALL retain their meaning for exact launches. Portable launch rows and events SHALL additionally expose source and bound profile metadata; their final runner, model, and effort SHALL identify actual execution after binding.

#### Scenario: Sources of a kind not in force
- **WHEN** profile equivalence is off and a `claude-code` run has set its model and effort, and a task declares `runner: codex` and no other selector while the `codex` leaves are defaults
- **THEN** the task's profile has runner `codex`, model `gpt-6-astra`, and `modelSource` and `effortSource` `default`, and `selectionFor` for a task returns only `runner`, `model`, `effort` and, when present, `effortRequested`

### Requirement: Profile equivalence policy
The daemon SHALL support `runner.profileEquivalence` with modes off and pull-equivalent, defaulting to off. Policy SHALL name an immutable matrix revision, allowed targets, endpoint policies, explicit aliases, selected cells, exact rules, and allowLossyEffort defaulting to false. OpenCode targets SHALL reference an authorized serving route and endpoint policy. Invalid, missing-reference, or ambiguous updates SHALL fail atomically naming the field.

#### Scenario: Existing run has no policy
- **WHEN** a run starts without a profile equivalence policy
- **THEN** its model, effort, runner, and claim selection retain existing behavior

#### Scenario: Ambiguous aliases refused
- **WHEN** a policy assigns the same source alias to two different canonical models
- **THEN** configuration fails naming the alias and no part of the update is applied

### Requirement: Profile equivalence configuration surfaces
The file SHALL expose `runner.profileEquivalence`; MCP start/configure and the configuration HTTP route SHALL expose `profileEquivalence`; CLI JSON settings SHALL reach the same validator. An override SHALL replace the complete policy object, and null SHALL restore the lower layer. Reports SHALL show its source, revision, and content digest.

#### Scenario: Override and clear
- **WHEN** the file sets matrix A, an operator sets a complete matrix B policy, and later clears the override
- **THEN** configuration reports B from argument and then A from file, with their respective digests

### Requirement: Pull mode translates explicit profiles
With `pull-equivalent` enabled, an eligible alternate pull worker SHALL receive a mapped runner, model, and effort, including when the task specifies its runner explicitly. The original graph and tracker selectors SHALL remain unchanged. Translation SHALL use the claiming worker's declared execution environment and the run's allowed targets, never the conversational model or a session attachment alone.

#### Scenario: Explicit Claude runner claimed by Codex
- **WHEN** a pull task requests `claude-code`, `claude-sonnet-5-5`, and `high`, and an allowed Codex worker negotiates using coding-v1
- **THEN** its bound profile is `codex`, `gpt-6.2-sol`, and `high`, and its original selectors remain available with a substitution warning

#### Scenario: Attaching does not reconfigure a run
- **WHEN** an alternate provider session attaches without claiming a launch
- **THEN** the daemon's runner defaults and existing launch profiles remain unchanged

### Requirement: Spawn and mixed preserve requested profiles
Spawn and mixed mode SHALL NOT apply provider equivalence. They SHALL preserve existing issue-selector precedence and kind-specific normalization. A known unavailable requested spawn runner SHALL cause a pre-launch hold and a warning with available mapped alternatives, without an attempt or automatic substitution. Applying an alternative SHALL require an explicit operator change.

#### Scenario: Codex operator with available Claude spawn runner
- **WHEN** a Codex session operates a spawn run whose issue requests Claude Code, Opus 5.5, and high effort
- **THEN** the daemon uses that requested profile regardless of the operator session's provider

#### Scenario: Missing executable
- **WHEN** the requested Claude executable is known to be absent and Codex is available
- **THEN** the task stays unstarted without an attempt and the warning proposes a concrete Codex profile without selecting it

#### Scenario: Mixed claim cannot translate
- **WHEN** an alternate worker negotiates for a differently pinned task in mixed mode
- **THEN** no translated claim is granted and the response explains that translation requires pull mode

### Requirement: Spawn availability diagnostics
Availability checks SHALL distinguish a missing adapter or executable from unknown authentication, model access, or custom-command availability. Checks SHALL be bounded, SHALL NOT execute a model CLI, and SHALL support refresh. Unknown availability SHALL retain normal execution/error handling; it SHALL NOT be reported as a confirmed missing runner.

#### Scenario: Executable present but login unknown
- **WHEN** the requested executable is present and its login state is unknown
- **THEN** diagnostics do not promise authenticated access or reroute the task, and a later login failure is reported through normal health handling

### Requirement: Model role matrix
The coding-v1 matrix SHALL pair complex reasoning with Opus 5.5 and GPT-6.2 Astra, general coding with Sonnet 5.5 and GPT-6.2 Sol, and economical focused work with Haiku 5.5 and GPT-6 Luna. A role row SHALL be routing policy rather than a claim of equal quality or cost. Custom exact rules SHALL precede role rules; unknown or ambiguous source identities SHALL have no inferred mapping.

#### Scenario: Economical task remains in its role
- **WHEN** a Haiku 5.5 task is translated to an allowed Codex worker under coding-v1
- **THEN** its target model is GPT-6 Luna rather than the run's unrelated default model

#### Scenario: Unknown model
- **WHEN** the source selector has no unambiguous registered identity
- **THEN** preview names the missing mapping and the alternate worker cannot claim that task

### Requirement: Same-provider model versions
Unless an exact configured rule explicitly changes the model, translation within the same canonical model author SHALL preserve its version through a registered harness-specific ID. A shared serving gateway SHALL NOT establish shared authorship. The resolver SHALL NOT upgrade or change model families through a role cell alone. An absent target harness ID SHALL leave the mapping unresolved.

#### Scenario: Existing Codex version through OpenCode
- **WHEN** a GPT-6 Astra task moves to an OpenCode worker on OpenAI and that exact version has a registered target ID
- **THEN** the target stays GPT-6 Astra, even though coding-v1's cross-provider cell is GPT-6.2 Astra

#### Scenario: OpenAI authorship does not authorize a GPT-OSS substitution
- **WHEN** a GPT-6.2 Sol request meets an OpenCode worker exposing only GPT-OSS 120B without an exact family-change rule
- **THEN** the task remains ineligible for that worker rather than silently changing OpenAI model families

### Requirement: OpenCode provider identity
Each OpenCode inventory entry SHALL distinguish canonical model author, serving provider, configured model ID, endpoint-policy digest, and supported controls. The resolver SHALL require an explicit matching cell and SHALL NOT synthesize an ID from another runner's slug. Inventory or public catalog presence SHALL NOT prove credentials, access, or authorization for other models behind the same gateway.

#### Scenario: Missing OpenCode target ID
- **WHEN** a task maps to GPT-6.2 Astra but the worker has not declared its configured OpenCode ID and variants
- **THEN** the mapping remains unavailable to that worker with a reason naming the missing target metadata

#### Scenario: Two authors share OpenRouter
- **WHEN** an OpenCode inventory lists DeepSeek and Kimi behind OpenRouter but only the DeepSeek author and route are allowed
- **THEN** only the DeepSeek entry may become eligible and the gateway does not authorize the Kimi entry

### Requirement: Model-aware effort equivalence
Controlled effort SHALL satisfy runner, model, endpoint, and adapter support. Supported matching levels SHALL be preserved. Every non-identity mapping SHALL name a rule and require allowLossyEffort; the flag SHALL NOT invent mappings. Missing levels SHALL NOT become defaults. Ultra SHALL remain ultra on supported Codex targets; its bundled max mapping remains subject to loss policy. Unadjustable targets SHALL follow the separate omission contract.

#### Scenario: Luna lacks ultra
- **WHEN** a mapping targets GPT-6 Luna for an ultra request and `allowLossyEffort` is false
- **THEN** no claim is granted to that target and preview proposes a supported target or explicit loss policy

#### Scenario: Loss explicitly enabled
- **WHEN** the same mapping allows the ultra-to-max loss
- **THEN** the effective effort is max, requested effort remains ultra, and the warning names the loss without asking again on every launch

### Requirement: Open-weight candidate registry
Coding-v1 SHALL include the twelve open-weight candidates and proposed roles in the design matrix, with exact catalog IDs, author weight references, evidence date, and control metadata. These SHALL be policy candidates, not measured equivalence or automatic fallbacks. Each worker route SHALL have an explicitly selected role cell or exact rule; ambiguity SHALL prevent binding.

#### Scenario: Selected general coding target
- **WHEN** a Sonnet 5.5 high task meets an authorized OpenCode/OpenRouter worker whose general coding target is MiniMax M3.1 Flash with verified high support
- **THEN** the bound model is `openrouter/minimax/minimax-m3.1-flash`, effort is high, and a substitution warning preserves the source request

#### Scenario: Unselected alternatives
- **WHEN** a worker exposes both MiniMax and DeepSeek general coding candidates without a selected cell or exact rule
- **THEN** preview reports ambiguity rather than choosing the cheapest, first, or newest model

#### Scenario: Open-weight source maps back to Codex
- **WHEN** a registered DeepSeek V4.1 Flash 1017 high task meets an allowed Codex pull worker with the general coding cell selected
- **THEN** its effective profile uses GPT-6.2 Sol at high and retains the full original OpenCode model ID in provenance

### Requirement: Partial effort ladders
Open-weight effort metadata SHALL distinguish named levels, toggles, token budgets, and unadjustable controls. A reasoning-capable flag SHALL NOT imply a complete ladder. Upward rounding, downward rounding, and omission SHALL be explicit policy decisions. Native reasoning-off SHALL NOT substitute for low; absent control metadata SHALL NOT be inferred from a model's family or parameter count.

#### Scenario: DeepSeek has no medium selector
- **WHEN** a medium request targets the selected DeepSeek V4.1 Flash 1017 cell with low, high, and max controls and no medium rule
- **THEN** it remains ineligible even if allowLossyEffort is true

#### Scenario: Explicit upward remap
- **WHEN** that task has an exact medium-to-high rule and loss is enabled
- **THEN** it binds high with a warning that medium was remapped upward and may change cost or latency

#### Scenario: GPT-OSS high ceiling
- **WHEN** a max request targets GPT-OSS 120B without a permitted max-to-high rule
- **THEN** the target remains unavailable and no unsupported max variant is sent

### Requirement: Explicit effort omission
Only negotiated OpenCode bindings with a model-specific effortAction omit rule and allowLossyEffort SHALL omit final effort. This exception applies to launch, live status and claim effort fields. Provenance SHALL retain the requested level, null effective effort and unadjustable control. Workers SHALL emit no effort parameter or variant. Missing source defaults SHALL still hold. Task/config effort enums and exact spawn/mixed behavior SHALL remain unchanged.

#### Scenario: Non-thinking target without omission policy
- **WHEN** a high request targets Qwen3 Coder Next without an explicit omission rule
- **THEN** preview reports unsupported effort and no claim is granted

#### Scenario: Authorized non-thinking target
- **WHEN** that source profile has an exact omission rule, loss is enabled, and the worker negotiates omission support
- **THEN** final launch and claim effort are absent, provenance records requested high and effective null, and the worker warns that effort is unadjustable before running without a variant

#### Scenario: Inherited variant cannot defeat omission
- **WHEN** layered OpenCode settings would still send reasoning effort after an omission binding
- **THEN** preparation removes only the conflicting target option within its authorized configuration or refuses the route before granting execution

### Requirement: Gateway route constraints
A translated gateway target SHALL bind an authorized endpoint policy. OpenRouter routes SHALL enforce a nonempty provider allowlist and required parameter support, with provider fallback off unless explicitly permitted within that allowlist. Cross-model fallbacks and auto-routing SHALL NOT replace a bound model. An adapter unable to enforce the policy SHALL make the route ineligible.

#### Scenario: Endpoint would ignore reasoning
- **WHEN** an OpenRouter backend cannot honor the bound reasoning parameter or tool support
- **THEN** the request cannot route to that backend and the task is not silently executed with ignored settings

#### Scenario: Approved endpoint is unavailable
- **WHEN** every authorized endpoint is unavailable during execution
- **THEN** normal runtime failure handling applies without widening the endpoint set or replacing the bound model

### Requirement: Self-hosted model identity
A self-hosted cell SHALL bind its authorized endpoint, checkpoint revision, quantization, runtime, and verified controls. Gateway capabilities SHALL NOT transfer automatically to local serving. Local-only constraints SHALL prohibit public fallback. Missing required tool, context, or modality support SHALL make a target ineligible regardless of its model role.

#### Scenario: Same weights different serving controls
- **WHEN** a local deployment of a listed model lacks the gateway's declared high variant
- **THEN** the local worker cannot claim a high mapping based only on the gateway catalog entry

#### Scenario: Local server unreachable
- **WHEN** a local-only target becomes unreachable
- **THEN** neither OpenRouter nor another cloud endpoint is substituted

### Requirement: Catalog evidence and route accounting
Catalog evidence SHALL be dated and versioned; preview and claims SHALL NOT require live discovery or silently upgrade models. Bound provenance SHALL identify author, serving route, model, effort action, and known deployment identity. Actual gateway cost or a known route price SHALL take precedence over source-model pricing; missing local cost SHALL remain unknown rather than zero.

#### Scenario: Gateway usage ID lacks the harness prefix
- **WHEN** `openrouter/openai/gpt-oss-120b` reports usage as its registered API ID `openai/gpt-oss-120b`
- **THEN** accounting recognizes the same model through its explicit alias and uses the serving route's cost, not first-party OpenAI pricing

#### Scenario: Mutable catalog after binding
- **WHEN** a provider publishes a newer model or different controls after a claim binds
- **THEN** the bound model, endpoint policy, and effort action stay unchanged and later adoption requires reviewed policy data

### Requirement: Exact task profile escape hatch
A task with `profilePolicy: exact` SHALL retain exact profile selection in every mode. An explicit `runner` alone SHALL NOT prohibit translation under enabled pull equivalence. Graph validation SHALL refuse an invalid profilePolicy value rather than silently making an exact task portable.

#### Scenario: Exact task cannot move providers
- **WHEN** an exact Claude task is requested by an alternate Codex pull worker
- **THEN** that worker receives an incompatibility reason and the task stays available to a matching worker

### Requirement: Translation warnings and provenance
Each successful translated binding SHALL have one durable warning identifying requested and effective runner/provider/model/effort, matrix revision and digest, rule ID, and allowed effort loss. The claim, brief, status, and review evidence SHALL expose it. Workers SHALL display it before execution. Repeated claims SHALL reuse its identity without adding duplicate warning events.

#### Scenario: Claim response is retried
- **WHEN** a translated claim response is lost and the owning worker retries
- **THEN** it receives the same effective profile and warning ID and no second substitution event is recorded

### Requirement: Original selectors and resolved accounting
Translation SHALL preserve original selectors separately from the final execution profile. Usage and pricing SHALL use the bound model, with existing unknown-cost handling when its price is absent. A report naming a conflicting model SHALL be surfaced as a discrepancy and SHALL NOT be silently priced using the requested source model.

#### Scenario: Claude request executed as Codex
- **WHEN** an Opus request is executed as GPT-6.2 Astra and reports usage
- **THEN** the launch records both profiles and pricing uses GPT-6.2 Astra or marks its cost unknown

### Requirement: Mapping failures do not consume work
An unresolved mapping SHALL make a task ineligible for that worker without creating a failed model attempt, modifying issue selectors, or blocking other compatible workers. Preview and status SHALL name the cause. Missing source defaults SHALL retain existing profile-confirmation holds; a worker-supplied profile SHALL NOT bypass them.

#### Scenario: One worker cannot map a task
- **WHEN** an alternate worker has no mapping but a matching worker can execute the requested profile
- **THEN** only the alternate claim is unavailable and the matching worker may claim normally

### Requirement: Portable source profile capture
Portable admission SHALL identify the original model through explicit registry metadata before applying destination-kind defaults or effort fallbacks. With no runner selector, the registry's canonical source runner SHALL supply source identity. Explicit model and effort SHALL stay intact for negotiation; missing values SHALL use confirmed source defaults. Contradictory runner/provider metadata SHALL be reported as unresolved.

#### Scenario: Ultra is not lowered before translation
- **WHEN** a pull task names GPT-6.2 Astra and ultra without a runner on a run whose default kind is Claude Code
- **THEN** its portable source request remains GPT-6.2 Astra at ultra, and a Codex target receives ultra rather than a prior Claude fallback to max

### Requirement: Antigravity (`agy`) model and effort selection and multi-author inventory metadata
For `runner.kind: "agy"`, the default model SHALL be `gemini-4-neon` at `medium` effort (`commit: "agent"`), accepted efforts SHALL be `low`, `medium`, `high`, and `xhigh` (`max` and `ultra` falling back to `xhigh`), unsupported or conflicting model-effort pairs SHALL be refused before spawning without falling through to Claude or Codex, and `agy` inventory entries SHALL name `author` (`google`, `anthropic`, or `openai`), `servingProvider: "antigravity"`, and the configured slug ID.

#### Scenario: Base names, effort-suffixed slugs, and pre-spawn refusal of unsupported combinations
- **WHEN** an `agy` launch is composed
- **THEN** base model names pass `--model <base> --effort <effort>` (refusing `xhigh` on 3-step `gemini-4-carbon`/`claude-*` families and non-`medium` on `gpt-oss-120b`), effort-suffixed slugs (`-(low|medium|high|xhigh)`) and fixed `gemini-pro-orchestrator*` slugs omit `--effort` and refuse conflicting explicit efforts before spawning, and requested vs effective selections remain recorded

#### Scenario: Multi-author inventory entries via `antigravity` without `coding-v1` substitution
- **WHEN** an execution profile or policy validates `runner: "agy"` targets or inventory entries
- **THEN** each entry names `servingProvider: "antigravity"`, its model author (`google`, `anthropic`, or `openai` matching vendor prefixes), and its configured slug ID, while the frozen `coding-v1` matrix remains unmapped for `agy`

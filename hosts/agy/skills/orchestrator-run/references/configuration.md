# Configuration and execution profiles

In headless `agy`, the operator tools run only when `--settings` grants `permissions.allow` on
`mcp(orchestrator_operator/*)` (or `mcp(<plugin>_orchestrator_operator/*)` for an installed
plugin); interactive Antigravity sessions ask the user when a tool is not pre-approved. If an
operator call comes back denied, tell the user which permission rule applies and stop.

For existing runs using the legacy daemon controls, `start` returns the run directory, graph path,
URL, the runner `mode` in force, and the resolved configuration: `config` (every key as
`{ value, source }`, the source being `argument`, `file`, `pinned`, `detected`, `default`, or
`unresolved`), `toolchain` (what detection found in the repository root), `needsConfig` (keys
no layer supplied), and `modeNote`. It is safe to repeat.

Tell the user who is executing the work (the daemon's headless agents), and report the
toolchain in one line: the check command, the integration branch, and the worker kind,
model and effort (`config.runnerKind`, `config.model`, `config.effort`, each default being
that kind's default model at `medium`, `gemini-4-neon` for `agy`, `gpt-6-astra` for `codex`,
`anthropic/claude-opus-5-5` for `opencode`) with the source of each.
For an `agy` run name the commit policy (`config.agy.commit`) and the toolchains whose
commands the derived `--settings` rules allow, for example
"detected: npm test on main; workers agy gemini-4-neon at medium (default); agent commits, agents may run npm and node".
For a `codex` run name the sandbox and the commit policy (`config.codex.sandbox`,
`config.codex.commit`) and omit the allow-list part, since Codex runs under its sandbox
instead of an allow list, for example
"detected: npm test on main; workers codex gpt-6-astra at medium (file); sandbox workspace-write, daemon commits".
For a `claude-code` run name the kind and add the toolchains whose commands the spawned
agents may run, for example "detected: npm test on main; workers claude-code
<config.model.value> at medium (default); agents may run npm and node". When `config.model.applied`
is false (a `runnerCommand` without the `{model}` slot), omit the model part. A task can
choose its own model or effort: `model` and `effort` in its payload, or `model:<name>` and
`effort:<level>` labels on its issue; `status.liveLaunches` shows what each launch runs with
(its `runner`, `model`, and `effort`). If `needsConfig` is not empty, resolve it now (section
1b). Then call `status`. If no graph is loaded, say so and suggest the `orchestrator-import`
skill.

**Worker profile.** The `start` result's `confirmProfile` says whether the profile hold is
on. While it is on, the daemon launches no task whose model or effort would come from a
built-in default. Before a graph is loaded: when `confirmProfile` is true and
`config.model.source` or `config.effort.source` is `default`, ask the user now which model
and effort the workers run with, naming the value shown as one option; in `spawn` mode skip a
key whose `applied` is false. With a graph, use the profiles from `run` or `status.profiles` after an explicit import. Each entry says what a group of tasks that have not started will run with
(`runner`, `model`, `effort`), where each value comes from (`modelSource`, `effortSource`:
`task`, `argument`, `file`, or `default`), and how many tasks it covers (`tasks`); tell the
user every entry in one line. An entry with `held: true` is not launched: ask the user for
the keys in `missing`, naming the entry's value as one option. Apply the answer with
`configure`: `model` and `effort` for the kind in force, or the `claude`, `codex`,
`opencode`, or `agy` object for another kind. Do this also when the user accepts the value shown, so
that its source becomes `argument`. Never choose the profile from the model of this session,
and never without the user's answer. A lasting choice is `model` and `effort` under
`runner.claude`, `runner.codex`, `runner.opencode`, or `runner.agy` in `orchestrator.yaml`;
`runner.confirmProfile: false` there turns the profile hold off.

The configuration keys for the runner kinds, in `orchestrator.yaml`: `runner.kind`
(`claude-code`, `codex`, `opencode`, or `agy`); `runner.claude.*` (`model`, `effort`, `commit`, `allowedTools`,
`deriveTools`); `runner.codex.*` (`model`, `effort` up to `ultra`, `sandbox`: `read-only`,
`workspace-write` (the default), or `danger-full-access`, and `commit`: `daemon` by default,
`agent` under `danger-full-access`); `runner.opencode.*` (`model` as a `provider/model` id,
`effort` up to `max`, `commit`, `permission`, `dataDir`); `runner.agy.*` (`model`, `effort` up
to `xhigh`, `commit`: `agent` by default, `command`, `printTimeoutSec`); and `budgets.prices`, the per-model token prices
(`{ <model>: { inputPerMTok, outputPerMTok, cachedInputPerMTok? } }`, USD per million tokens)
that turn Codex and Antigravity token counts into cost. An `agy` or Codex launch without a price for its model counts
in `cost.unpricedLaunches` and its cost stays unknown (unpriced, never free), so `budgets.maxRunCostUsd` cannot stop
it; mention this when an `agy` or `codex` run has a cost budget and no price.

A launch that ended with no usage recorded counts in `cost.unmeteredLaunches` (the digest's
`unmeteredLaunches`). Its cost is unknown and outside `cost.runUsd`, so `budgets.maxRunCostUsd`
cannot stop it. When the run has a cost budget and the count is above 0, name the count whenever
you report the run cost.

## 1b. Resolve what detection could not

When `needsConfig` names `checkCommand`, in the `start` result or in a later `wait` digest,
submitted work is held under `verifying` until a check command is set: no attempt is spent
and the sealed work is kept, but nothing is published. Never leave it unresolved while a task
is `submitted` without having asked the user. Look for the test command in `AGENTS.md` (or `CLAUDE.md` when there is no `AGENTS.md`),
the README, and the manifests in the repository root (`package.json` scripts, `Makefile`
targets, and their counterparts). When one is stated unambiguously, call `configure` with
`checkCommand` and tell the user the command and where you found it ("set checkCommand to
`make check` from AGENTS.md"). Otherwise propose your best reading, or say you found none,
and call `configure` only with what the user confirms. `configure` also takes `capacity`,
`allowedTools` (rules appended to the derived list for spawned Claude Code and Antigravity agents, such as
`Bash(docker:*)`), `runnerCommand`, `runnerKind` (`claude-code`, `codex`, `opencode`, or `agy`), `model` and
`effort` (the worker defaults of the kind in force, or of `runnerKind` in the same call, for
launches prepared from then on; effort is `low`, `medium`, `high`, `xhigh`, or `max`, and
`ultra` is codex-only), `codex`, `opencode`, and `agy` (`{ model, effort }` for that kind whichever
kind is in force), `sandbox` (the codex sandbox), `networkAccess` (`codex.networkAccess`, `true` or `false`, for
launches spawned or claimed after the change; it widens what a Codex worker can reach, so set
it only when the user says so), `permission` and `dataDir` (the opencode leaves), `printTimeoutSec` (`agy.printTimeoutSec`), and `commit` (`agent` or `daemon`, the commit policy of the
kind in force); a null clears an override so the value falls back to the file, detection, or
the default. The integration branch is start-only: pass `integrationBranch` to `start` before
the run holds any launch; a running daemon refuses it.

## 1c. Provider profile equivalence

`runner.profileEquivalence` is off by default, and then nothing in this section applies: every
claim is exact and every spawn runs the task's own profile. Turn it on only when the user asks
for tasks to run on another provider. Never turn it on, and never relabel tasks, because this
session's provider differs from the runners the issues ask for: attaching a session changes
nothing.

- **Spawn preservation.** `spawn` and `mixed` runs never translate. Each task runs the runner,
  model and effort it asks for, whichever provider operates the run.
- **Pull substitution.** On the user's request, in a `pull` run, set the complete policy with
  `configure { profileEquivalence: { mode: "pull-equivalent", matrix: "coding-v1",
  allowLossyEffort: false, allowedTargets: [{ runner: "claude-code", provider: "anthropic" },
  { runner: "codex", provider: "openai" }] } }`. It replaces the whole policy (`null` clears the
  override), and an invalid policy is refused naming its field. An OpenCode target also needs
  `servingProvider` and `endpointPolicy` in its `allowedTargets` entry, a matching
  `endpointPolicies` entry and a selected `targets` cell (see the README). Set it before the import when
  you can: a launch parked before the policy stays exact-only (`legacyLaunch`).
  `config.profileEquivalence` in `status` reports the policy in force and its digest. Workers
  then take tasks that ask for another runner when the matrix maps them to a model they
  declare; the task's labels are not changed. Show the user each new entry of
  `status.substitutionWarnings` (task, requested and effective profile): a translation is the
  policy working, not a failure.
- **Execution profiles and model inventory.** Only a worker given an execution profile
  negotiates: the work loop with `--execution-profile FILE` (or `ORCH_EXECUTION_PROFILE`), for
  example `orchestrator-work --runner agy --execution-profile <file>`. Its inventory lists
  the models and effort levels that worker is configured and authorized to run (`agy` entries
  name `servingProvider: "antigravity"` and `author` `google`, `anthropic`, or `openai`;
  `coding-v1` leaves `agy` unmapped unless explicit custom `rules` are configured). The inventory narrows what a
  worker takes and never widens `allowedTargets`. Ask the user for the profile; never build it
  from this session's model. Setup and examples are in hosts/agy/README.md, "Provider
  profile equivalence".
- **Exact tasks.** A task labelled `profile-policy:exact` keeps its profile in every mode; an
  alternate worker's preview names it `exact-policy`, and a matching worker takes it.
- **Ineligible work.** A worker that cannot map a task is not given it. The task stays
  available to other workers and no attempt is spent. The worker's preview names the reason
  (`incompatible`), such as `missing-cell`, `unsupported-effort` or `lossy-effort-disallowed`.
  Report it, and change the policy only on the user's word.

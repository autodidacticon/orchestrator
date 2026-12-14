# Spawn-runner availability

Provider-profile-equivalence task 2.4. In spawn mode the daemon runs each task's requested runner itself. When that runner is known to be missing, the daemon holds the task before launch: it creates no launch and spends no attempt. It then warns and proposes concrete alternative profiles. It never applies an alternative itself. See `openspec/changes/archive/2026-12-13-provider-profile-equivalence` (design §7, and the specs/model-selection requirements "Spawn and mixed preserve requested profiles" and "Spawn availability diagnostics").

Code: `src/runner/availability.ts` (the check and its cache), `spawnAlternatives` in `src/runner/resolve-profile.ts` (the proposals), and `Orchestrator.runnerProbeInputs`, `hasUnavailableRunner`, `runnerUnavailable` and `noteRunnerHold` in `src/loop/orchestrator.ts`. The admission and spawn gates are in `src/loop/tick.ts`.

## The check

For each runner kind (`claude-code`, `codex`, `opencode`), the check reads three things:

- **Adapter:** is a runner registered for the kind in the daemon's per-kind `MultiRunner`? Does it run a command template (a `SubprocessRunner`: the Claude Code, Codex and OpenCode runners)? A single runner that serves every kind (a test harness) runs one command whatever the kind's template says, so it counts as `notCommandRunner` (unknown).
- **Template:** the kind's command in force. That is `runnerCommand`, or `runner.codex.command` or `runner.opencode.command`, otherwise the built-in template.
- **PATH:** the value the spawned shell gets, from the `runner` environment allowlist.

The check executes nothing. It never runs `claude`, `codex`, `opencode`, `which` or a shell. It reads the template's first word. For a bare name it stats at most 64 PATH directories, and the probe of one kind times out after 2 s.

| Status | When | Effect |
| --- | --- | --- |
| `missing` | No adapter is registered for the kind (`adapterMissing`). Or the first word is a plain bare name found in no PATH directory, or an absolute path that does not exist (`executableMissing`) or is not an executable file (`notExecutable`). | Spawn: the task is held before launch. Spawn and mixed: a parked launch is not spawned. |
| `available` | The kind's own CLI was found (`executableFound`, with `resolvedPath`). | Normal launch. |
| `unknown` | Anything the check cannot prove (list below). | Normal launch and normal error handling. Never a hold. |

These cases are `unknown`:

- A found custom program (`customCommand`, e.g. `node agent.js`, a wrapper script).
- A template the check cannot read without a shell (`shellSyntax`): `$`, quotes, backticks, `~`, a `{slot}` as the program, a leading `PATH=` assignment, a builtin or wrapper such as `exec`, `env` or `sh -c`, and compound commands (`;`, `|`, `&`, a newline).
- A relative path (`relativePath`). It is relative to the launch worktree, which does not exist yet.
- An unset PATH (`pathUnset`), or PATH entries that are empty, relative or beyond the bound (`pathUninspected`).
- An in-process adapter (`notCommandRunner`).
- A probe error or timeout (`probeError`, `probeTimeout`).

Every diagnosis carries `authentication: "unknown"` and `modelAccess: "unknown"`. Finding a CLI on PATH does not prove it is logged in. A later login or model failure is reported through normal health handling (`exitedWithoutReport` with the runner's failure reason) and is not rerouted. When a spawned launch fails with `authFailed` or `unknownModel`, the daemon also appends a `launch.runnerAlternatives` event (`applied: false`) with the same proposals. The retry, if any, keeps the requested runner.

A custom program that is itself absent from PATH counts as `missing`: `/bin/sh -c` would exit 127 and charge an attempt. When the check finds the program, it does not judge what that program runs.

### Cache and refresh

Diagnoses are cached for 30 s, keyed on what the probe read (adapter, template, PATH). If a configured command or PATH changes, the next tick checks again at once. After installing a runner, the operator can refresh to check again now:

- `POST /v1/runners/availability/refresh` (operator token). It appends a `runner.availabilityRefreshed` event and answers with the report.
- `GET /v1/runners/availability` (operator token). It checks stale kinds and answers with the report.
- MCP `status` with `refreshRunners: true`, which refreshes first.

A refresh also re-arms the warning for tasks that are still held.

## Spawn mode

A ready task is held when two things are true: the run is in spawn mode, and the runner of its exact selection is `missing`. The task's selection is the issue's runner, model and effort, through the existing precedence. Equivalence is never consulted.

The hold works like the profile hold. The task stays `unstarted` with no launch row, no transition, no attempt and no deferral, and it takes no capacity. Other tasks keep launching. The run is not paused. Like the profile hold, a held task does not keep the daemon from going quiescent.

The first time a task is held for a diagnosis, the daemon appends one `task.runnerUnavailable` event and a warning log line. It repeats them only for a new diagnosis or after a refresh. The event payload carries:

- the requested `runner`, `model` and `effort`;
- `reason`, `detail` and `executable`;
- `parked: false` and `applied: false`;
- `alternatives` and `unmapped`.

The hold ends when the check no longer reports `missing`: after a refresh, after the cache window, or after a configured command changes. The task then launches with its original profile.

## Mixed mode

Mixed mode keeps exact selection semantics, and admission is unchanged. Unlike the spawn hold, a parked launch keeps the daemon from going quiescent, because `quiescent()` counts claimable launches outside pull mode. A launch is parked as claimable, because a pull worker that claims it runs its own CLI.

The difference is the daemon's fallback after `claimWindowMs`. While the launch's runner is `missing`, the daemon does not spawn it. The launch stays claimable and no attempt is spent. A `task.runnerUnavailable` event with `parked: true` is written once.

The same applies to a parked launch in spawn mode, for example after a switch from pull to spawn. Pull mode runs no check.

Known limitation: a launch whose prepare command was already running when the runner went missing still spawns after the prepare succeeds (`src/launch/prepare.ts`). If that spawn fails, the failure is reported normally.

## Alternatives

`spawnAlternatives` builds proposals from the same matrix and policy that the pull resolver uses (`runner.profileEquivalence`: its matrix, aliases, rules and selected cells). It applies the policy even while the policy's `mode` is `off`. It only proposes runners whose check is `available`.

For each such runner (and, for OpenCode, each route the policy selected a cell or exact rule for), it picks the target model in this order:

1. an exact rule;
2. otherwise same-author preservation;
3. otherwise the role cell.

Effort is then mapped against the target's declared control.

- **Effort loss:** a lossy mapping (the bundled ultra → max, or a rule's remap) is proposed, with `effortLoss` named, only when the policy sets `allowLossyEffort`. Otherwise it is `unmapped` as `lossy-effort-disallowed`, naming the rule. An effort that the target does not declare yields no proposal. It is never lowered silently. Omission is never proposed: a task selector cannot request an omitted effort.
- **Unknown model:** an unknown or contradictory source model is `unmapped` with its reason (`unknown-source`). So is OpenCode without a selected cell (`missing-cell`).

Each alternative carries `selectors: { runner, model, effort }`. These are the task selectors that would request it.

Choosing one is an explicit operator action: relabel the issue and re-import, or edit the graph payload. Another option is to install the requested runner and refresh. Nothing in the daemon writes a payload, overlay, selection or configuration from a proposal.

Example `GET /v1/runners/availability` while Claude Code is missing and Codex is installed:

```json
{
  "mode": "spawn",
  "cacheMs": 30000,
  "runners": [
    { "runner": "claude-code", "status": "missing", "reason": "executableMissing", "executable": "claude", "detail": "claude is not in any PATH directory (9 inspected)", "authentication": "unknown", "modelAccess": "unknown", "checkedAt": 1764400000000 },
    { "runner": "codex", "status": "available", "reason": "executableFound", "executable": "codex", "resolvedPath": "/opt/homebrew/bin/codex", "detail": "…", "authentication": "unknown", "modelAccess": "unknown", "checkedAt": 1764400000000 },
    { "runner": "opencode", "status": "missing", "reason": "executableMissing", "executable": "opencode", "detail": "…", "authentication": "unknown", "modelAccess": "unknown", "checkedAt": 1764400000000 }
  ],
  "unavailable": [
    {
      "runner": "claude-code", "model": "claude-opus-5-5", "effort": "high", "reason": "executableMissing", "detail": "…",
      "held": 1, "parked": 0, "tasks": 1, "sample": ["GH-12"],
      "alternatives": [
        { "runner": "codex", "author": "openai", "model": "gpt-6.2-astra", "effort": "high", "via": "role-cell", "ruleId": "coding-v1.complex.codex", "effortLoss": null, "matrix": "coding-v1", "selectors": { "runner": "codex", "model": "gpt-6.2-astra", "effort": "high" } }
      ],
      "unmapped": []
    }
  ]
}
```

The same report is `status.runnerAvailability`. The wait digest carries a short form, `runnerUnavailable`, with each group's runner, model, effort, reason, the held and parked counts, and the alternatives' selectors.

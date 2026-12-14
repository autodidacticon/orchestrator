# Provider profile equivalence: operator guide

This is the operator guide to provider profile equivalence, for every host: Claude Code, Codex and OpenCode. It covers
when an issue's runner, model and effort may be translated, how to turn translation on, how to describe a worker, and
what happens when a spawn runner is missing. The design is in `openspec/changes/archive/2026-12-13-provider-profile-equivalence/`
(design.md and the three delta specs). Pages with more detail:

| Topic | Page |
| --- | --- |
| The preview route and its counts | `docs/claims-preview.md` |
| The Codex/OpenCode work loop (`orchestrator-work`) | `docs/local-profile-negotiation.md` |
| The remote worker loop and the Claude Code workflow | `docs/remote-profile-negotiation.md` |
| The OpenCode adapter, OpenRouter IDs, self-hosted inventory | `docs/opencode-profile-adapter.md` |
| Spawn-runner availability and alternatives | `docs/spawn-runner-availability.md` |
| Provenance and accounting | `docs/profile-resolution-provenance.md`, `docs/profile-equivalence-accounting.md` |
| Optional matrix evaluation | `docs/provider-profile-evaluation.md` |

Every example on this page that is marked `<!-- example: … -->` is run by
`test/provider-profile-equivalence/task-4.3/examples.test.ts`, against the validators and a real daemon.

## Off by default

`runner.profileEquivalence.mode` is `off` unless the operator sets it. With it off, every run behaves exactly as before:
issue selectors keep their precedence, every claim is exact, and no warning is printed. Leave it off unless the user
asks for translation. A host session never turns it on by itself. Attaching a session, or the model of the chat that
operates the run, changes nothing.

## What happens in each mode

| Mode and situation | What the daemon does |
| --- | --- |
| Pull, worker matches the requested profile | Exact claim. The requested profile runs. |
| Pull, `pull-equivalent`, worker with another profile and a complete mapping | **Pull substitution.** Runner, model and effort are translated, even for an explicit `runner:` label. The worker prints one warning before the agent starts. The issue's selectors are unchanged. |
| Pull, no mapping, unsupported effort, or incompatible environment | That worker is not given the task. Preview and status name the reason. Other workers can still take it. No attempt is spent. |
| Spawn, requested runner available | **Spawn preservation.** The issue's runner, model and effort run, whatever provider operates the run. |
| Spawn, requested runner known missing | The task is held before launch with no attempt. A warning lists **missing-runner alternatives**. None is applied. |
| Mixed | Exact on both the claim and the spawn path. A negotiated claim answers that translation requires pull mode. |
| Task with `profilePolicy: exact` | Exact in every mode. |

## Turning translation on

Set the complete policy in `orchestrator.yaml`. This one allows Claude Code and Codex workers to take each other's
tasks through the bundled `coding-v1` matrix:

<!-- example: policy-file -->
```yaml
runner:
  mode: pull
  profileEquivalence:
    mode: pull-equivalent
    matrix: coding-v1
    allowLossyEffort: false
    allowedTargets:
      - { runner: claude-code, provider: anthropic }
      - { runner: codex, provider: openai }
```

The same policy can be set on a running daemon. An override always replaces the whole policy, never one field, and an
invalid policy is refused naming its field without applying anything:

- MCP: `configure { profileEquivalence: { … } }` (or `start { profileEquivalence: … }`). `null` clears the override.
- HTTP: `PUT /v1/config` with the operator token and the body below.
- CLI: `orchestrator-ctl config --set profileEquivalence='{"mode":"pull-equivalent",…}'`, and
  `orchestrator-ctl config --clear profileEquivalence` to restore the file or `off`.

<!-- example: policy-configure -->
```json
{
  "profileEquivalence": {
    "mode": "pull-equivalent",
    "matrix": "coding-v1",
    "allowLossyEffort": false,
    "allowedTargets": [
      { "runner": "claude-code", "provider": "anthropic" },
      { "runner": "codex", "provider": "openai" }
    ]
  }
}
```

`config.profileEquivalence` in `status` reports the policy in force with its `source`, `revision` (the matrix),
`digest` and `matrixDigest`. Preview the matrix against your workers (below) before you enable it for real work.

Set the policy before the launches are prepared: in `orchestrator.yaml`, or with `start { mode: "pull",
profileEquivalence }` before the import. A launch parked before the policy applied stays exact-only (`legacyLaunch`
in the preview's `incompatible`). A matching worker can still claim it, and a released launch is prepared again under
the policy in force.

In portable pull mode, a registered model without a runner uses its source runner's defaults. For example, a task
requesting GPT-6.2 Astra at `ultra` on a Claude Code run keeps the Codex effort through preparation and claim.

The worker inventory can narrow the effort levels supported by the model and policy. Registered aliases share
those limits. GPT-6 Luna cannot accept `ultra` even if the worker advertises it. The bundled mapping to `max`
requires `allowLossyEffort: true` and records the loss.

## Describing a worker: the execution profile

A worker negotiates only when it is given an **execution profile**. The profile describes the agent that actually
executes the launch: its runner and the models, routes and effort levels it is configured for. It is operator
configuration. A host never builds it from the chat model, the claimer, or a launch. Without a profile a worker is a
legacy exact worker.

| Worker | Where the profile goes |
| --- | --- |
| Codex/OpenCode work loop | `orchestrator-work --runner <kind> --execution-profile FILE` or `ORCH_EXECUTION_PROFILE=FILE` |
| Native Codex subagents | Pass the authorized Codex execution profile to `claims_preview` and `claim`, with `native: true` on the claim. Spawn and bind a visible child using the effective profile. |
| Claude Code workflow | `args.executionProfile`, with `args.claimKey` (16 to 240 characters, one per workflow run) |
| Remote worker loop | `ORCH_WORKER_EXECUTION_PROFILE` (JSON) or `ORCH_WORKER_EXECUTION_PROFILE_FILE` |

### Model inventory setup

The inventory lists the models the worker can run. List only models the worker is configured and authorized for, and
only the effort levels they really honour. The inventory can narrow what a worker takes; it never widens the run's
`allowedTargets`.

A Codex worker:

<!-- example: profile-codex -->
```json
{
  "protocol": 1,
  "runner": "codex",
  "inventory": [
    { "runner": "codex", "author": "openai", "model": "gpt-6.2-astra",
      "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max", "ultra"] } },
    { "runner": "codex", "author": "openai", "model": "gpt-6.2-sol",
      "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max", "ultra"] } },
    { "runner": "codex", "author": "openai", "model": "gpt-6-luna",
      "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max"] } }
  ]
}
```

A Claude Code worker:

<!-- example: profile-claude -->
```json
{
  "protocol": 1,
  "runner": "claude-code",
  "inventory": [
    { "runner": "claude-code", "author": "anthropic", "model": "claude-opus-5-5",
      "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max"] } },
    { "runner": "claude-code", "author": "anthropic", "model": "claude-sonnet-5-5",
      "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max"] } }
  ]
}
```

An OpenCode worker needs more, because its target has a serving route. Its run policy must authorize the author, the
serving provider and a named endpoint policy, and select one target cell per role and route:

<!-- example: policy-opencode -->
```yaml
runner:
  mode: pull
  profileEquivalence:
    mode: pull-equivalent
    matrix: coding-v1
    allowedTargets:
      - { runner: claude-code, provider: anthropic }
      - { runner: opencode, provider: deepseek, servingProvider: openrouter, endpointPolicy: team-openrouter }
    endpointPolicies:
      - { id: team-openrouter, route: gateway, servingProvider: openrouter, endpoints: [deepinfra, together] }
    targets:
      - id: general-openrouter
        role: general
        runner: opencode
        author: deepseek
        servingProvider: openrouter
        endpointPolicy: team-openrouter
        model: openrouter/deepseek/deepseek-v4.1-flash-1017
        effortControl: { kind: levels, levels: [low, high, max] }
```

The matching OpenCode inventory entry pins the endpoint policy by its digest and says what the adapter enforces:

<!-- example: profile-opencode -->
```json
{
  "protocol": 1,
  "runner": "opencode",
  "inventory": [
    { "runner": "opencode", "author": "deepseek", "model": "openrouter/deepseek/deepseek-v4.1-flash-1017",
      "servingProvider": "openrouter", "endpointPolicy": "team-openrouter",
      "endpointPolicyDigest": "sha256:e66ae5c152611b5b805abed0d6a4c97aaf422f97057ba56201d5e5394b23f730",
      "routeEnforcement": ["model-pin", "provider-only", "require-parameters", "fallback-control"],
      "effortControl": { "kind": "levels", "levels": ["low", "high", "max"] } }
  ]
}
```

- `author` is the model's author (`deepseek`), never the gateway (`openrouter`).
- `model` is the full OpenCode selector. The direct OpenRouter API ID is the same string without `openrouter/`.
- `endpointPolicyDigest` is the digest of the run's endpoint policy. The digest above belongs to the
  `team-openrouter` policy exactly as written above. If the policy differs, preview with any well-formed digest: the
  `incompatible` entry's `detail` names the run's digest (`… but the run's is sha256:…`). Copy it into the profile.
- Declare the levels the model really honours (here DeepSeek's `low`, `high` and `max`). A model without an adjustable
  level is `{ "kind": "unadjustable" }`; it binds only through an exact `effortAction: omit` rule and
  `allowLossyEffort`, and only for a worker with `"features": { "effortOmission": true }`.
- For a self-hosted model, register the real deployment (provider key, checkpoint revision, quantization, runtime,
  pinned local base URL), not the upstream weight repository. See `docs/opencode-profile-adapter.md`.
- Catalog refresh is a deliberate operator change to this configuration. Neither preview nor claim calls a catalog.
- An OpenCode worker also needs **route material**: its own copy of each endpoint policy body, plus each model's
  capabilities and, on a local route, its variant options. Pass it with `--opencode-routes FILE` to
  `orchestrator-work --runner opencode`, or with `ORCH_WORKER_OPENCODE_ROUTES[_FILE]` to `orchestrator-worker`.
  Both loops build the bound route from that material and the inventory, and refuse a digest that is not the bound
  one. They require `runner.opencode.pure`, and a command template in the supported route-command grammar that
  carries the route. The default template qualifies. Quoting, escaping, attached or duplicate overriding flags, negated
  booleans, `--` and positional words are refused (task 7.4). They check
  `opencode debug config --pure` in the worktree, with the agent's exact environment, against the route. A bound claim
  that fails any step is released before OpenCode starts. The gateway allowlist, `require_parameters`, the fallback
  setting, a pinned local base URL, the bound variant options and an omitted effort are therefore in the configuration
  the agent runs with. See `docs/opencode-profile-adapter.md` ("Pull workers enforce the route before OpenCode starts"
  and "Route material").

## Checking a worker before it claims

`POST /v1/claims/preview`, with the worker token, tells one worker what it could take now and gives it its own work
verdict. It reserves nothing. A Codex worker's preview:

<!-- example: preview-request -->
```json
{
  "workerId": "codex-1",
  "access": "local",
  "runner": "codex",
  "executionProfile": {
    "protocol": 1,
    "runner": "codex",
    "inventory": [{ "runner": "codex", "author": "openai", "model": "gpt-6.2-astra",
                    "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max", "ultra"] } }]
  }
}
```

On a `pull-equivalent` run where a task asks for Claude Code at the run default (Opus at `medium`), the answer has
`claimWith: "negotiated"`, `verdict: "claim"`, and an `eligible` entry with `outcome: "translated"`,
`ruleId: "coding-v1.complex.codex"` and `effective.model: "gpt-6.2-astra"`. With equivalence off, or in spawn or
mixed mode, it has `claimWith: "exact"` and `negotiation.code: "negotiationUnavailable"`. Per-worker counts overlap
between workers; never add them up as fleet capacity.

The worker loops send the negotiated claim themselves. For reference, its body adds a secret claim key and the
revisions the preview saw:

<!-- example: claim-request -->
```json
{
  "workerId": "codex-1",
  "access": "local",
  "runner": "codex",
  "executionProfile": { "protocol": 1, "runner": "codex",
    "inventory": [{ "runner": "codex", "author": "openai", "model": "gpt-6.2-astra",
                    "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max", "ultra"] } }] },
  "claimKey": "<a random secret of at least 16 characters, kept for the worker's life>",
  "graphRev": "<graphRev from the preview>",
  "policyDigest": "<policyDigest from the preview>"
}
```

A `202` means the binding is being prepared: repeat the identical body after `retryAfterMs`. A `200` carries the bound
`runner`, `model` and `effort` and, for a translation, `binding.warning`.

## The substitution warning

A translated binding has one durable warning. The worker prints it once, before the agent starts, for example:

```
cx-1: T1 WARNING profile translated (warning pw-6aaa660f5e2d38d0, rule coding-v1.complex.codex): requested claude-code/claude-opus-5-5/medium, executing codex/gpt-6.2-astra/medium: …
```

The operator sees the same warning in `status.substitutionWarnings[]`, in `liveLaunches[].profileResolution`, and in
review (`closure[].profileWarning` in the index, `closure[].profileResolution` in the task and full views). A
translation is the policy working, not a defect. Judge the work against the task's criteria; the warning tells the
reviewer which model actually ran. Matrix roles are routing policy, not measured equivalence.

## Spawn mode: preservation and missing runners

Spawn mode never translates. The daemon runs each task's requested runner itself, so a Codex operator running a task
labelled for Claude Code spawns Claude Code.

When the requested runner is provably missing (no adapter, or its executable is in no PATH directory), the task is held
before launch: no launch, no attempt. `status.runnerAvailability` and the `wait` digest's `runnerUnavailable` list the
held profiles with concrete alternatives from the same matrix, among runners that are available. Nothing is applied.
The operator chooses one of:

1. install or log in to the requested runner, then refresh: MCP `status { refreshRunners: true }` or
   `POST /v1/runners/availability/refresh` (operator token);
2. apply an alternative explicitly: relabel the issue with the alternative's `selectors` and re-import;
3. switch the run to pull mode with `pull-equivalent` and run a worker with an execution profile.

A runner found on PATH is `available`, but its login and model access stay `unknown`. A custom command is `unknown`
and is never held. A later login failure is reported normally and is not rerouted.

## Exact tasks

The import label `profile-policy:exact` (or `profilePolicy: exact` in a graph) keeps a task's profile exact in every
mode: a worker with another profile gets the reason `exact-policy`, and the task stays available to a matching worker.
Use it when the runner label is a hard requirement (a tool, a compliance rule). An explicit `runner:` label alone is a
preference that `pull-equivalent` may translate. `exact` is the only value: a typo fails the import naming the issue
and the label, and the active graph is left unchanged.

<!-- example: exact-label -->
```json
{
  "id": "GH-7",
  "title": "Needs the Claude Code toolchain",
  "state": "open",
  "description": "Uses a Claude Code-only tool.\n\n## Acceptance criteria\n\n- The tool runs",
  "labels": ["runner:claude-code", "model:claude-opus-5-5", "effort:high", "profile-policy:exact"]
}
```

## Rolling back

Set `mode: off` (or clear the override). Pending bindings settle or roll back first; a bound launch keeps its profile
until it finishes. Only later claims are affected.

The worker that owns a held or pending negotiated binding still recovers it after the policy is turned off, the mode
changes or its target is removed from `allowedTargets`. Its preview names the binding in `recovery`, and its
negotiated claim, sent with the same key and profile, continues the same launch. No other worker gets it (task 7.2;
see `docs/claims-preview.md`).

## Limitations

- **Policy, not measured equivalence.** No live provider calibration was run. The role matrix is a routing policy. No
  model was called by any recorded acceptance run, and no candidate is a calibrated replacement until its own
  deployment or route has been evaluated (`docs/provider-profile-evaluation.md`).
- **Stand-in OpenCode in the route tests.** Route enforcement is tested with an OpenCode stand-in that emulates
  `opencode debug config` layering. A real `opencode` is used only when `ORCH_E2E_OPENCODE_DEBUG_CONFIG=1`, and that
  test was not run in the recorded validation.
- **Gateway behaviour is not simulated.** A gateway that silently drops a parameter at runtime, and an unreachable
  local server, are covered by recorded captures and policy checks, not by a live gateway.
- **Bound routes run only in pull workers.** The daemon's spawn path is never given a route (see
  `docs/opencode-profile-adapter.md`).
- Validation results: `docs/profile-equivalence-validation.md`.

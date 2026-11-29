# Profile negotiation in the remote worker loop and the Claude Code workflow

Provider-profile-equivalence task 4.2. The remote worker loop (`orchestrator-worker`, `src/worker/loop.ts`) and the
Claude Code work workflow (`hosts/claude-code/workflows/work.js`) speak the negotiated-claim protocol of tasks 2.3 and
3.1 to 3.7. The local Codex/OpenCode harness is task 4.1. Negotiation is opt-in on both sides:

- the run must set `runner.profileEquivalence.mode: pull-equivalent`, which is off by default;
- the worker must be configured with an execution profile.

Without a profile, both clients are the legacy exact clients. They send no preview, the same claim body as before, and
use the same stop rule.

## Where the execution profile comes from

The profile describes the agent that actually executes the launch. It never describes the claimer or the operator's chat.

| Client | Setting | Claim key |
| --- | --- | --- |
| Remote loop | `ORCH_WORKER_EXECUTION_PROFILE` (JSON) or `ORCH_WORKER_EXECUTION_PROFILE_FILE`. It is validated and digested at start with the daemon's own parser. A runner outside `ORCH_WORKER_RUNNER` refuses to start. | 24 random bytes per process |
| Claude workflow | `args.executionProfile`, which must have `runner: "claude-code"` and a non-empty inventory | `args.claimKey` (16 to 240 characters) plus `.<loop index>` |

The workflow has to take its key from the operator: a workflow script cannot generate randomness. A resumed workflow run
repeats its claims with the same key, and that is what a repeated negotiated claim needs.

In the remote loop, the key is sent only in negotiated claim bodies. It is never logged, never put in an event and
never put in the agent's environment. In the workflow it is part of the args and of each claimer prompt, so it is in
the workflow's own transcript. That is the same exposure as the launch token in the worker prompt. Use a key per
workflow run.

The remote loop also refuses to start when the profile declares `features.effortOmission` but `ORCH_WORKER_COMMAND`
would still send an effort (`templateEffortConflict`: an `{effort}` slot, `--variant`, `{model}#` or a reasoning-effort
setting). An omitted effort fills `{effort}` with nothing.

The cheap claimer (`claimModel`, Haiku by default) only copies answers. The worker agent runs with the `model` and
`effort` of the bound claim, which the daemon chose from the profile's inventory. A workflow started from an Opus or
Codex chat sends the same profile as one started anywhere else.

```json
{ "protocol": 1, "runner": "codex",
  "inventory": [{ "runner": "codex", "author": "openai", "model": "gpt-6.2-astra",
                  "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max", "ultra"] } }] }
```

## One round

1. `POST /v1/claims/preview` with the worker id, its access, its runner filter and the profile. There is no claim key.
2. The loop picks the claim the preview advises (`planFromPreview`):
   - **The worker's own `recovery` or `pendingBinding`, or a `held` launch:** a negotiated claim with the key. The
     daemon answers the owner's repeat from the binding record, even after equivalence was switched off, the mode
     changed or the worker's targets were removed from `allowedTargets` (the preview then still answers 200 with
     `recovery` and no new candidate; see docs/local-profile-negotiation.md "Recovery across policy changes"). For a
     held exact launch (no `recovery`), a 409 `workerHoldsLaunch`, `negotiationUnavailable` or `disallowedTarget` is
     followed by the exact claim.
   - **The first `eligible` entry is `claim: "negotiated"`:** an unnamed negotiated claim, with `executionProfile`,
     `claimKey`, `graphRev` and `policyDigest`.
   - **The first entry is `claim: "exact"`:** an exact claim with `runner: exactRunner`, named by `taskId` when
     negotiation is available. An exact-policy task is never missed by an unnamed negotiated claim.
   - **Nothing eligible:** no claim.
3. On a **202**, the same request is sent again (same key, same profile, no new preview) after the receipt's
   `retryAfterMs`. The repeats are bounded by the reservation's `expiresAt` and by 120 repeats in the loop, or 10 waits
   in the workflow claimer. No token is held meanwhile.
4. On a **200**, the bound runner and model are checked against the configured profile (`boundProfileMismatch`). A
   mismatch is released before any agent runs. The translation warning is printed once per `warning.id`, before the
   agent starts. Then the launch is worked as before. A claim without a `binding` (an exact one) keeps the legacy
   contract and is not checked against the inventory.

Each incompatible task's reason is printed once per launch and reason, so a missing mapping shows up as a diagnostic,
not as a retry loop.

## Stop rule

A profile-configured client stops on its own preview `verdict` (`finished` ends it; `standby` restarts the idle clock).
It no longer reads `status.workByKind`, which still counts only launches prepared for its runner. A Codex loop
therefore keeps going while every parked task names Claude Code but maps to Codex. The remote loop reads `GET /v1/status`
only after an agent exits, to see where its launch is, as before. The workflow ends on `finished`, `stalled` or `human`
from the latest preview.

## Compatibility

| Situation | Behaviour |
| --- | --- |
| No profile | Byte-identical legacy requests |
| Equivalence off, or spawn or mixed mode | The preview says `negotiation.available: false`. The client sends the plain exact claim narrowed to `exactRunner`, with no negotiation fields. A Claude worker takes Claude work exactly. A Codex worker never takes it and leaves on its own `idle` verdict. |
| Older daemon (the preview answers 404 without `preview: true`) | One warning, then the legacy exact claim and status read for the rest of the process or workflow |
| Exact-policy and legacy parked launches | Claimed exactly, by task id |

## Output

| Client | What it prints |
| --- | --- |
| Remote loop, stdout | `binding-pending`, `profile-warning` and `profile-mismatch` lines, in the existing `worker <id> <event> <launch> <task>` shape |
| Remote loop, stderr | Details, including the warning text with `[runs runner/model/effort]` (an omitted effort reads `no effort (unadjustable, omit)`), and `incompatible <task>: <reason>: <detail>` |
| Claude workflow | `<worker>: profile warning <id> for <task>: <message> (runs ...)`. The result carries `negotiated` when a profile was given. |

## Limitations

- The workflow's negotiated claim goes through the operator MCP tool `claim`, which forwards `executionProfile`,
  `claimKey`, `graphRev` and `policyDigest` unchanged (a claim without them is the exact, legacy claim). As a guard
  against an older MCP server that drops them, when the preview keeps answering `claim` but three rounds in a row take
  nothing, the workflow ends that loop with a log line instead of polling to its cycle cap.
- The remote loop's claim key lives in memory. A restarted process cannot repeat its old binding: an undelivered
  reservation lapses and is rolled back without an attempt, and a delivered launch follows its lease as before.
- A command agent runs a claim bound to an OpenCode route only through that route (PPE repair 7.1). The route is
  built from `ORCH_WORKER_OPENCODE_ROUTES` (or `_FILE`) and the inventory. `ORCH_WORKER_COMMAND` must be one plain
  `opencode` invocation with `{model}`, `--pure` or `{pure}`, and `{variant}` on a controlled route. The command is
  composed with the route, and `opencode debug config --pure` in the clone, with the agent's exact environment, must
  equal the route. Otherwise the loop prints `route-refused` and releases the launch before `agent-start`. The
  scripted agent runs no model and is not checked. See `docs/opencode-profile-adapter.md`.

# Task 3.5: guard mode changes and preserve bound profiles

GH-225, branch `task/GH-225/l2`, base `9291817` (the attempt on `task/GH-225/l1` over `1dd83f8`, cherry-picked, then the approved scope extension for `src/launch/launch.ts` and `src/runs/lifecycle.ts`).

Provider profile equivalence stays off by default. Nothing here changes exact, spawn or mixed behaviour unless a negotiated reservation exists, and one can exist only with `runner.profileEquivalence.mode: pull-equivalent` in pull mode.

## Behaviour

**Mode-change guard** (pull-runner delta, "Binding and mode changes").
- `Orchestrator.setMode` now returns a result. A change to `spawn` or `mixed` is refused when any parked launch still carries a reservation, whether reserved, staged, promoting, or expired but not yet rolled back. The refusal is `{ ok: false, code: 'bindingPending', mode, requested, bindings }`.
- The check and the write share one store transaction, so no reservation can land between them. A refusal writes nothing: no `operator.mode` event and no `runner.mode` override.
- A change to `pull` is never refused.
- `PUT /v1/runner` answers 409 with the same fields. `bindings` holds public fields only: `launchId`, `taskId`, `bindingId`, `workerId`, `state` and `expiresAt`. There is no claim-key or credential hash and no token.
- An expired reservation refuses too until the tick rolls it back, which takes one pass. That is the only answer that cannot hand a mid-promotion brief to the spawn pass.
- Helper: `modeChangeBlockers` in `src/launch/negotiation.ts`.

**After binding.** A completed binding is live, so a later mode change is allowed and only affects future or unclaimed work. The tick never spawns a live launch, and the owner's repeat claim still gets the same token and target.

**Restart under another configured mode.** If `orchestrator.yaml` changes `runner.mode` across a restart and no durable override exists, a surviving reservation cannot complete. `settleNegotiatedBindings` runs before the spawn pass in every mode. Outside pull mode it now rolls every reservation back with the new reason `modeChanged`, restoring the source brief if a promotion was recorded. No attempt is spent. The spawn pass then runs the source profile.

**Spawn pass, defence in depth.** `spawnDueLaunches` skips any row that still carries a `pendingBinding`, expired or not, not only an active one.

**No live or historical retargeting** (pull-runner delta "Bound profile immutability"; model-selection delta "Launch selection fixed after preparation"). `retargetRefusal(launch)` is checked first in `eligibilityFor`, so the claim, the reservation recheck and the preview all agree. It is checked again inside the bind transaction.
- `previouslyClaimed`: the row is not `claimable`, or has `worker`, `binding`, `pid`, `spawnedAt`, `reportedAt` or `endedAt`. Such a row is never bound.
- `legacyLaunch`: the row has no `Launch.portable` marker. It is returned with `exact: true`, so the preview lists it as exact work for a worker of its runner. It stays exact-only until released and prepared again.

**Portable marker** (`Launch.portable?: true`).
- `parkLaunch` (`src/launch/launch.ts`) stamps it in the same transaction and the same row write that sets `status: claimable` and appends `launch.claimable`. Every park goes through `parkLaunch`: admission's `startLaunch` and the prepare-command settlement (`src/launch/prepare.ts`). No other code writes `claimable`.
- It is stamped only when the park mode is `pull` and `Orchestrator.parksPortable()` holds: pull mode in force and the effective policy `pull-equivalent`. `parksPortable` is read duck-typed from the core (`src/loop/core.ts` is out of scope), so a core without it fails closed.
- The earlier tick-side marking (`parkingPortable`/`markPortable`, a second transaction after the step) is removed: no window exists in which a parked portable launch is unmarked, and no later pass can bless an existing row.
- It fails closed. These launches are all exact-only until released and prepared again:
  - rows written by an older daemon;
  - rows parked with the policy off;
  - rows parked in spawn or mixed mode, or with an explicit non-pull park mode.
- It is stored on the document, like `pendingBinding`, so every store carries it with no schema change.

**Start on a running daemon** (`src/runs/lifecycle.ts`). `startDaemon` with `mode` now reads the `PUT /v1/runner` answer. On a non-2xx answer it reports the mode still in force (from the status probe) and `modeRefused`: the daemon's `reason` (for 409 `bindingPending`, the pending tasks and launches, public fields only), else the status code. An accepted change reports as before.

**Release and retry** are unchanged. A release or failure ends the launch. The next launch is new, with no `binding`, `pendingBinding` or `bindingBackoff`. It is parked portable from the source profile and resolves afresh. The old binding's key cannot retrieve the ended launch's token.

## State-transition additions

These add to `docs/negotiated-binding-lifecycle.md`, which is out of this task's scope.

| From | Event | To | Record |
| --- | --- | --- | --- |
| reserved / staged / promoting | the tick runs outside pull mode | parked | `launch.bindingRolledBack` (`modeChanged`) |
| any pending state | `PUT /v1/runner` spawn or mixed | unchanged | 409 `bindingPending`; nothing written |
| bound / delivered | `PUT /v1/runner` spawn or mixed | unchanged | `operator.mode`; the live launch keeps its owner, token and target |

## Tests

New: `test/provider-profile-equivalence/task-3.5/guards.test.ts` and `test/provider-profile-equivalence/task-3.5/parking-and-start.test.ts`.
- **Mode-change race matrix**, for pull to mixed and pull to spawn, on SQLite, the journal over SQLite and the journal over Postgres.
  - The binding fault hook calls `setMode` at every `BINDING_FAULT_POINTS` boundary.
  - From `afterReserve` to `afterPromote` the change is refused. The mode stays `pull`, no event is written, the kv is unchanged, and the blocker state is reserved, staged or promoting as expected.
  - At `afterBind` it is allowed.
  - The binding then completes with exactly one `launch.claimed` and one `launch.profileBound`, and the ticks after it spawn nothing.
  - The owner's repeat gets the same token and `codex` target, and the bound runner, model, effort, commit policy and binding are unchanged.
- **Refused change, then expiry.**
  - Pull to pull is allowed.
  - An expired reservation refuses until the tick rolls it back.
  - Spawn then runs the Claude Code source launch, with no Codex spawn and no `profileBound`.
- **Mode changed before the reservation transaction.** The claim gets 409 `negotiationUnavailable` and nothing is written.
- **HTTP.** `PUT /v1/runner` gets 409 `bindingPending` with public fields only. None of the claim key, the worker or operator token, the key or credential hash, or the launch token appears. The mode is unchanged and `pull` gives 200.
- **Restart under configured mixed and spawn.**
  - The run crashes at `afterPromoteJson`, so a translated `brief.json` is on disk.
  - After the restart the tick rolls the reservation back with `modeChanged`, and the Claude Code source launch is spawned once.
  - Nothing runs on Codex, and no attempt is spent.
- **Spawn pass alone.** A row that still carries an expired reservation is not spawned.
- **Bound profile unchanged.** These updates were each applied and ticked:
  - `model` and `effort`;
  - the `codex` leaf;
  - a narrowed policy;
  - the policy off;
  - `runnerKind: codex`.

  After each one, the bound row's status, runner, model, effort, commit policy, token, branch, base, binding and worker are identical, and the owner's repeat gets 200 with the same token and target.
- **Legacy migration.** A tick runs under the enabled policy before each claim, to prove the marker never blesses an old row. Three cases: parked with the policy off and then enabled, parked in mixed and then switched to pull, and a row with no marker (an older daemon). For each:
  - a named negotiated claim gets 409 `ineligible`/`legacyLaunch`;
  - an unnamed claim gets 404 with `incompatible` `legacyLaunch`, and nothing is reserved;
  - the Codex preview names `legacyLaunch`, and the Claude Code preview lists it as exact;
  - an exact claim works, and a release gives a new portable launch that negotiates to Codex;
  - the old row stays ended Claude Code with no binding.
- **Atomic parking** (`parking-and-start.test.ts`). With every `updateLaunch` recorded: under pull + pull-equivalent the single parking write carries `status: claimable` and `portable: true` inside a transaction, and no other write names `portable`; the launch then negotiates (202). Mixed with the policy on, and pull with the policy off, park unmarked. `parkLaunch` with an explicit `mixed` mode, or on a core without `parksPortable`, parks unmarked; on the orchestrator in pull it stamps.
- **Start after a refused change.** A slice daemon (real API server, tokens on) holds a 202 reservation; a run directory points at it. `startDaemon({ mode: 'mixed' })` returns `started: false`, `mode: 'pull'` and a `modeRefused` naming the pending binding, with no claim key or token in the result; the daemon stays pull. `startDaemon({ mode: 'pull' })` has no `modeRefused`.
- **Retargeting.** Unit tests of `retargetRefusal` cover live, submitted, ended, claimed-once, spawned-once, pid and bound rows, plus a row with no marker. A parked row with a historical `worker` is refused by the claim with `previouslyClaimed`. A row marked spawned between promotion and bind is refused by the bind transaction, with no `profileBound` and no `claimed`.
- **Release and retry.**
  - A bound launch released without progress ends unstarted, with 0 attempts.
  - The retry is a new portable Claude Code launch with no binding, reservation or backoff.
  - The old key gets a new reservation for the new launch, never the old token. It then binds again.
  - A failed report on that launch spends exactly one attempt.

Updated, in scope: `test/loop/negotiation.test.ts`, "the spawn pass … never a reserved one". It now expects `setMode('mixed')` to be refused with `bindingPending`. It forces mixed through the kv, as a restart would, and drives `spawnDueLaunches` alone to keep the original assertion.

**Mutation checks.** Each guard was disabled in turn and the 3.5 test plus `test/loop/negotiation.test.ts` were run. Every mutation fails at least one test:

| Guard disabled | Failing tests |
| --- | --- |
| `setMode` guard | 11 |
| retarget check in `eligibilityFor` | 4 |
| retarget check in the bind transaction | 1 |
| `modeChanged` rollback | 2 |
| spawn-pass record check | 1 |
| `parkLaunch` stamp off | 32 (of 51 in the 3.5 tests plus `test/loop/negotiation.test.ts`) |
| `parkLaunch` stamp ignores the park mode | 1 |
| `startDaemon` reports the requested mode after a refusal | 1 (of 5 in `parking-and-start.test.ts`) |

The first five rows were measured on the l1 tree; the last three on `0938bf4`.

## Check

I ran `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` once, without retries, on commit `0938bf4`. Only this evidence file changed after that commit.
- **Result:** exit 0. Test files: 182 passed, 9 skipped. Tests: 2254 passed, 21 skipped.

The l1 attempt's run, on the tick-marker tree `0fa1278` (since replaced), had one unrelated failure in `test/slice/worker-revoked.test.ts`. That file passed on its own and passes in this run.

## Limitations and follow-ups

- `src/main.ts` (out of scope) writes `runner.mode` directly for `--mode` and `--default-mode` at daemon start, without the `setMode` guard. That is the restart path above: the first tick rolls a surviving reservation back with `modeChanged` before the spawn pass, and the source profile runs. No translated brief is spawned.
- The CLI `start` (`src/operator/cli.ts`) passes no mode, so it cannot meet a refusal. The MCP `start` tool spreads the `startDaemon` result, so `modeRefused` reaches the operator. `orchestrator-ctl mode` prints the 409 body.
- `docs/negotiated-binding-lifecycle.md` is out of scope. The transitions above should be folded into it (task 6.3 or the coordinator).
- A reservation expired but not yet rolled back refuses a mode change until the next tick, at most one tick interval.

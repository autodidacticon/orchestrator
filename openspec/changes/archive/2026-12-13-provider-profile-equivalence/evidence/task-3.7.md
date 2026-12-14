# Task 3.7: negotiated effort omission

GH-227, branch `task/GH-227/l1`, base `0f634db`.

Provider profile equivalence is still off by default. Every new check runs only on an omission binding, and those exist only on the negotiated pull path (`runner.mode: pull` with `runner.profileEquivalence.mode: pull-equivalent`). The checks look at the binding's recorded `effortAction: omit`. They never infer omission from a missing effort, so legacy rows without an effort and exact, spawn and mixed launches behave as before.

## What already existed (tasks 1.1–3.6)

- The resolver (`mapEffort` in `coding-v1.ts`, `resolve-profile.ts`) grants an omission only when all of these hold:
  - an exact rule with `effortAction: omit`;
  - `allowLossyEffort`;
  - an unadjustable OpenCode target;
  - a worker whose execution profile has `features.effortOmission`.
  
  Otherwise it answers `unsupported-effort`, `lossy-effort-disallowed` or `omission-unsupported`.
- `boundFields`/`boundView` leave the final effort off the row. The brief states "effort none: the target has no adjustable effort (requested …)". The warning reads "requested high; target has no adjustable effort". The default `{variant}` slot composes empty.

## What this task adds

**Pure rules** (`src/runner/command.ts`, `src/launch/negotiation.ts`):
- **`templateEffortConflict(template)`** flags an OpenCode command template that would still send an effort when the launch has none:
  - the `{effort}` slot;
  - a literal `--variant`;
  - an inline `{model}#…`;
  - a reasoning-effort setting.
  
  The built-in template and `{variant}` pass.
- **`executionConstraintRefusal`** gets an optional `opencodeCommand` and a new reason, `effortReintroduced`. It applies only to an omission target on OpenCode, and it is checked after the three 3.6 reasons.
- **`omissionRecordProblems(binding)`** checks the record invariant. A null effective effort is allowed exactly when all of these hold:
  - the action is `omit`;
  - the control is `unadjustable`;
  - the runner is OpenCode;
  - an exact rule id is recorded;
  - the source keeps the requested level;
  - the warning's loss is `omitted` with effective null.
  
  It also flags the converse: a level recorded with `omit` or with an unadjustable control.
- **`omissionSafeSettings`** and **`isOmissionBinding`**.

**Where they apply** (`src/loop/orchestrator.ts`):
- **Claim settings block.** The claim's `opencode.settings` and the artifact settings that `settingsOf` digests used to carry the run's `runner.opencode.effort` default (for example `medium`), which a worker loop could read back in. For an omission binding they now drop `effort`. Both paths use the same helper, so the staged digest still matches at completion.
- **Template check.** `opencodeCommandFact()` feeds the template in force to every place that calls `executionConstraintRefusal`:
  - `eligibilityFor`, which covers the named claim, the unnamed claim, the reservation recheck and the preview;
  - the preview's preparing count;
  - the settle pass, which rolls a pending binding back with `constraintsChanged`;
  - the bind transaction.
- **Record invariant.** `eligibilityFor` refuses a resolver result that breaks the invariant (`invalidOmission`). This is a defensive check, and no current resolver path triggers it.
- **Completion gate.** `staleArtifactProblems` now also refuses an omission handover in any of these cases:
  - the record breaks the invariant;
  - `opencode.settings` carries an effort;
  - `opencode.profile` does not state effort null with action omit;
  - the handed-over template would send an effort.

## Tests

The tests are in `test/provider-profile-equivalence/task-3.7/omission.test.ts` (20 tests).

**Pure rules:** all template channels, reason order, every invariant branch, and settings stripping keyed on the action.

**Authorized omission, on every backend** (SqliteStore, JournaledStore, JournaledStore over PgSink). The run sets `runner.opencode.effort: max`. Then:
- The preview lists effective `effort: null`/omit/unadjustable.
- In the serialized 200 answer, top-level `effort` is absent and `opencode.settings` has no effort. `opencode.profile` is null/omit/unadjustable.
- `composeOpenCodeCommand` built from the answer has `-m <qwen>` and no `--variant`, `#` or reasoning option.
- The brief binding records `source.effort`/`requested.effort` high, effective null/unadjustable/omit and the rule id, and the warning text says the target has no adjustable effort.
- `launch.profileBound` records the omitted loss and the provisional high.
- The row has no `effort` key before and after a store reopen, and its binding passes the invariant.
- A repeat after the restart returns the same launch, still without effort.
- The run's default `max` appears nowhere in the serialized answer, and `openCodeConfig` built from the handed-over settings has no variant, reasoning or effort key.

**Remote omission binding:** the answer has no `effort` and no worktree, its settings have no effort, and the brief kept on the row records effective null/omit/unadjustable with "no adjustable effort (requested high)".

**Control case:** an exact OpenCode launch keeps `effort: high` and its settings default, and its composed command carries `--variant high`.

**Each prerequisite is required.** In the first three cases nothing is reserved, no event is written and the row is unchanged:
- with no rule, the answer is `unsupported-effort`;
- with loss disallowed, the answer is `lossy-effort-disallowed`;
- for a worker without `features.effortOmission`, the answer is `omission-unsupported` (named claim 409 without a token, unnamed claim 404);

A repeat that drops the feature after its first claim reserved the launch gets 409 and no token, and the reservation keeps its omission target.

**Defaults cannot reintroduce effort:**
- A `--variant {effort}` template makes the route ineligible (`effortReintroduced`) in both the preview and the claim.
- After a restart under that template, a pending omission binding is rolled back with `constraintsChanged`. The launch stays claimable as claude-code/high, and no `launch.profileBound` is written.
- Under `confirmProfile`, a task with no effort label is still held: no launch, not eligible, and the negotiated claim gets 404.

**Mutation check.** I disabled the settings stripping and the template wiring, and 6 of the then 19 tests failed: the gate refused the bind (it stayed at 202) and the template cases failed. Restoring the code made them pass again.

**Old clients and other modes:**
- A legacy OpenCode claim gets nothing.
- A legacy Claude claim gets the task exactly at high.
- A legacy claim cannot retrieve a bound omission launch or its token.
- In mixed mode the launch keeps claude-code/high, is not portable, and a negotiation attempt gets `negotiationUnavailable`.
- In spawn mode the launch is spawned as claude-code/haiku/high with no binding, and nothing is spawned on OpenCode.
- The graph rejects `effort:` null, none, omit and the empty string. The configuration rejects `runner.opencode.effort` null, none and omit, and the default stays medium.

## Commands and results

- `npx vitest run test/provider-profile-equivalence/task-3.7`: 20 passed.
- `npx vitest run test/provider-profile-equivalence test/runner/resolve-profile.test.ts test/loop/negotiation.test.ts test/runner`: 22 files, 532 tests passed. This includes the 3.2–3.6 suites, which call `staleArtifactProblems` directly.
- Full check `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` (no retries) on the first commit: exit 0, 184 files passed and 9 skipped, 2285 tests passed and 21 skipped. Rerun on the final tree after rebasing onto `280556a` and adding the remote, sentinel, config and control tests: exit 0, 184 files passed and 9 skipped, 2292 tests passed and 21 skipped.

## Limitations

- The daemon can only control what it authorizes: the command template, the settings block, the claim and brief, and `OPENCODE_CONFIG_CONTENT`. That config has no variant or reasoning key, and this was checked by inspection. The daemon cannot see a pull worker's user or project OpenCode configuration.
- Proving that the installed adapter sends no variant or reasoning parameter belongs to task 4.4, which captures the outgoing requests. The worker loops that print the warning belong to tasks 4.1 and 4.2.
- New refusal reasons `effortReintroduced` and `invalidOmission` can appear in preview and claim answers. Host docs (tasks 4.1–4.3) should list them.
- A remote worker composes its command from its own template, so the daemon's template check does not cover it. That belongs to task 4.2.
- No live model call was made, and equivalence was not enabled on the active run.

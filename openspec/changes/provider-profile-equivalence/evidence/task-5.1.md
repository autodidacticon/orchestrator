# Task 5.1: binding provenance and substitution warnings

GH-231, branch `task/GH-231/l1`, base `ed53943`.

Provider profile equivalence is still off by default, and this run's runner and policy are unchanged. Every new field is additive and appears only for a launch that has a negotiated binding. Exact, legacy, spawn and mixed launches produce the same rows, events, briefs, claim answers, status and review output as before.

## What already existed (tasks 3.1–3.7)

- `Launch.binding` holds the frozen record of a binding (`BoundBinding`), and `launch.profileBound` is its one event.
- The claim's 200 answer carries `binding`, and the rebuilt brief carries a `binding` object and an "Execution profile" section.
- The resolver's warning text already tells a remap ("effort ultra remapped down to max (rule …)") from an omission ("requested high; target has no adjustable effort").

## What this task adds

**Pure rules** in `src/launch/negotiation.ts`:
- **`ProfileResolution` and `profileResolutionOf(binding)`.** The provenance is a projection of the frozen record:
  - the requested selectors and the source profile;
  - the effective target;
  - `servingRoute` (runner, author, serving provider, endpoint policy and its digest);
  - `deployment` and `adapterDigest`, when known;
  - `effort` (outcome, requested, effective, control, action, lossy, direction, rule);
  - `worker` (id, attachment, access, protocol, execution-profile digest);
  - the matrix, matrix digest, policy digest and graph revision, and the rule ids;
  - `warning` (id, message, effort outcome);
  - `reservedAt` and `boundAt`.

  `stage` is `final` for a bound record and `provisional` for a pending one. The record holds no hash and no token.
- **`effortOutcomeOf`** answers `preserved`, `remapped` or `unadjustable`. It reads only the recorded `effortAction`.
- **`launchProfileResolution(row)`** returns the persisted value. For a row bound before 5.1 it returns the projection of `binding`. For a row without a binding it returns undefined.
- **`substitutionWarningOf(row)`** gives the short form that status lists.
- **`bindingRewriteProblem(cur, patch)`** refuses a patch that removes or changes a bound launch's `binding` or changes its `profileResolution`. The only accepted change is setting the first `deliveredAt`.
- **`BriefBinding`** gains `effort`, `worker` and `warning.effort`. These fields are additive, and `effective` is unchanged, so the 3.3 completion gate is not affected.

**Persistence:**
- **Bind transaction** (`src/loop/orchestrator.ts`). It writes `profileResolution` on the row together with `binding`. `launch.profileBound` now also carries `stage: "final"` and `profileResolution`. The `launch.bindingReserved` payload is unchanged.
- **Store** (`src/state/store.ts`, `src/state/sqlite.ts`). `Launch.profileResolution` is a new optional field. `SqliteStore.updateLaunch` throws when `bindingRewriteProblem` reports a problem. The journal writes through that store, and Postgres flushes from the journal, so every backend enforces the guard.

**Exposure:**
- **Claim.** The negotiated 200 answer (first answer and repeats) carries `profileResolution`. The 202 answer carries the provisional projection.
- **Brief.** The JSON adds `binding.effort`, `binding.worker` and `binding.warning.effort`. The Markdown adds a deployment line, an adapter-digest line, and an "Effort remapped up/down from … to … by rule …" or "Effort unadjustable: requested …; the target has no adjustable effort …" line (`src/brief/compose.ts`).
- **Status.** `liveLaunches[].profileResolution` is added, along with `substitutionWarnings[]`: one entry per translated binding, live or not, with warning id, effort outcome, requested and effective profiles, and the message.
- **Review** (`src/operator/review.ts`):
  - the index adds `closure[].profileWarning`;
  - the task and full views add `closure[].profileResolution`;
  - every view reads the provenance of the published job's launch (`publishedResolution`), never the task's latest launch.
- **MCP tool descriptions** for `status` and `review` name the new fields (`src/operator/mcp-server.ts`).
- **Documentation:** `docs/profile-resolution-provenance.md`.

## Tests

`test/provider-profile-equivalence/task-5.1/provenance.test.ts` has 18 tests. One of them covers an exact Claude binding of an `ultra` task that runs at `max` through the kind's existing fallback. Its provenance says `preserved` with `kindFallback: true`, `lossy: true` and `direction: down`. It has no warning, and its brief line names the fallback. The integration cases run on SQLite, on the journal over SQLite, and on the journal over Postgres.

- **Pure rules:**
  - effort outcome from the action;
  - provisional versus final projection, with no hash;
  - the rewrite guard (deliveredAt once, an immutable target, no removal, an immutable resolution, and no constraint on unbound rows);
  - old-row projection;
  - brief lines for a remap and for an omission (deployment, adapter digest, and an omission run line that names no level).
- **Every surface** has three bindings in one run:
  - R: Codex Astra/ultra run as Claude Opus/max, a remap down;
  - O: Claude haiku/high run as OpenRouter Qwen3 Coder Next, an omission with its endpoint-policy and adapter digests;
  - X: an exact Claude binding with no warning.

  For each binding the test checks the row, the single `launch.profileBound` event, the claim answer, the brief JSON and Markdown on disk, status `liveLaunches` and `substitutionWarnings`, the review index `profileWarning`, and the review task and full `profileResolution`. It also checks that remapped and unadjustable warnings are told apart, and that no hash or token appears anywhere.
- **One identity:**
  - an owner repeat, a daemon restart and a policy override (a different policy digest) all return the same resolution and warning id;
  - there is exactly one `launch.profileBound` event and one `launch.bindingReserved` event;
  - the binding is unchanged apart from `deliveredAt`.
- **Updates do not rewrite bindings:**
  - progress, heartbeat and notice updates keep the resolution;
  - the store refuses a changed binding target, a changed resolution, and a removed binding;
  - after a reopen nothing has changed.
- **Old rows still load:**
  - a row bound before 5.1 (a binding without a resolution) loads, is served its projection, and is listed in `substitutionWarnings`;
  - an exact row with no metadata has no provenance.

## Commands and results

- `npx vitest run test/provider-profile-equivalence test/loop/negotiation.test.ts test/loop/brief.test.ts test/state test/operator`: run first. It showed that the `launch.bindingReserved` payload is asserted exactly by `test/loop/negotiation.test.ts`, so the addition to that payload was reverted (the event kind already marks the stage). `test/loop/negotiation.test.ts` then passed 25/25.
- `npx vitest run test/provider-profile-equivalence/task-5.1`: 17 passed.
- Full check: `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`. Run without retries on the final tree, after the kind-fallback addition. It exited 0: build and typecheck were clean, 185 test files passed and 9 were skipped, and 2310 tests passed and 21 were skipped. An earlier run on c855a9a, before that addition, also exited 0 with 2309 passed.

## Limitations

- No live model calls were made, and equivalence was not enabled on the active run.
- Task 5.2 owns usage and pricing by the final model and serving route. It can read `launchProfileResolution(row)` or the row's final `runner`/`model`.
- The worker loops display the warning from the claim answer. That is tasks 4.1, 4.2 and 4.4, which were not edited here.
- The review test drives `reviewAnswer` with the run's own store, graph and entries, showing milestone `M` as submitted. It does not run a whole milestone through the verifier.

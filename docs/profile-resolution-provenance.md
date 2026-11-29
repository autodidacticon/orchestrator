# Profile resolution provenance

Provider-profile-equivalence task 5.1. A negotiated pull claim binds a launch to an execution profile once, at its first successful claim (see [negotiated-binding-lifecycle.md](negotiated-binding-lifecycle.md)). This page describes the provenance that binding leaves behind and where a worker, an operator or a reviewer reads it. Equivalence is off by default. Exact, legacy, spawn and mixed launches carry none of this, and their fields keep their old meaning.

## The record

`profileResolution` (type `ProfileResolution` in `src/launch/negotiation.ts`) is a pure projection of the frozen binding record (`Launch.binding`). Nothing is resolved again when it is built.

| Field | Meaning |
| --- | --- |
| `version`, `stage` | `1`; `final` once bound. A pending reservation's projection is `provisional`, is served only in a 202 answer, and is never persisted. |
| `bindingId`, `outcome` | The binding, and whether it is `exact` (a matching worker) or `translated` (the matrix chose another profile). |
| `requested` | The selectors as the task carried them. A missing key came from a confirmed source default. |
| `source` | The confirmed source profile: runner, author, model, effort, role. |
| `effective` | The bound target: runner, author, model, serving provider, endpoint policy and digest, deployment, effort, `effortControl`, `effortAction`, adapter digest, commit policy. |
| `servingRoute` | Runner and author, and for OpenCode its `servingProvider`, `endpointPolicy` and `endpointPolicyDigest`. |
| `deployment` | The known deployment identity (`checkpointRevision`, `quantization`, `runtime`) of a pinned local route, when one is recorded. |
| `adapterDigest` | The adapter/options digest of the bound inventory entry, when one is recorded. |
| `effort` | `outcome` (`preserved`, `remapped` or `unadjustable`), `requested`, `effective` (null for an omission), `control`, `action`, `lossy`, `direction` (`up`, `down` or `omitted`) and the `ruleId` that changed or dropped the level. |
| `worker` | Worker id, attachment, access, protocol and execution-profile digest. It never holds the credential or claim key. |
| `matrix`, `matrixDigest`, `policyDigest`, `graphRev`, `ruleId`, `effortRuleId` | The policy the binding was resolved under. |
| `warning` | For a translated binding: its one durable `id`, the `message`, and the `effort` outcome. |
| `reservedAt`, `boundAt` | When the reservation was made and when the binding completed. |

The effort outcome is keyed on the recorded `effortAction`, never on a missing effort:

- **remapped:** an explicit rule changed the level, for example `ultra → max` (down) or `medium → high` (up), under `allowLossyEffort`. The warning reads "effort ultra remapped down to max (rule …)".
- **preserved with `kindFallback: true`:** an exact binding whose runner kind's existing fallback changed the level, for example a Claude `ultra` request running at `max`. It is `lossy`, has no warning, and the brief names the fallback.
- **unadjustable:** the target has no adjustable effort and the binding omits it. Effective effort is null, and the warning reads "requested high; target has no adjustable effort". Nothing says the launch runs at the requested level.

## Where it is persisted

- **The launch document.** `Launch.profileResolution` is written in the same transaction that writes `Launch.binding`, makes the launch live and appends the event. It lives on the document, so SQLite, the journal and Postgres carry it with no schema change.
- **The `launch.profileBound` event.** This is the one event per binding. Its payload is the public binding record (no hashes) plus `stage: "final"`, `profileResolution`, and `provisional`, the source runner, model, effort and commit policy the row was prepared with. `launch.bindingReserved` remains the provisional event.

## Where it is exposed

| Surface | Field |
| --- | --- |
| Claim, negotiated 200 (first answer and every repeat) | `profileResolution`, beside the existing `binding` |
| Claim, negotiated 202 | `profileResolution` with `stage: "provisional"` |
| Brief JSON | `binding.effort` (effort provenance), `binding.worker`, `binding.warning.effort` |
| Brief Markdown, "Execution profile" | Deployment and adapter-digest lines, and an "Effort remapped …" or "Effort unadjustable …" line before the warning |
| `status` | `liveLaunches[].profileResolution`; `substitutionWarnings[]`, one entry per launch with a translated binding (live or not): `taskId`, `launchId`, `bindingId`, `warningId`, `effort`, `requested`, `effective`, `message` |
| `review` index | `closure[].profileWarning` (id, bindingId, effort, requested, effective, message) |
| `review` task and full views | `closure[].profileResolution` |

Review reads the provenance of the launch whose job was published (`publishedResolution`), not the task's latest launch.

## Guarantees

- **One identity.** A repeated claim, a restart and a matrix or policy update all return the same binding id, warning id and `profileResolution`, and no second `launch.profileBound` event is appended. Usage accounting (task 5.2) reads the final model from the row.
- **Updates do not rewrite bindings.** The store refuses an `updateLaunch` patch that removes or changes a bound launch's `binding` (the first `deliveredAt` excepted) or changes its `profileResolution`. Ordinary row updates (progress, notices, usage) leave both unchanged. See `bindingRewriteProblem`.
- **Old rows still load.** A row with no binding metadata has no provenance and keeps its historical meaning. A row bound before task 5.1 (a `binding` without `profileResolution`) is served the projection of its frozen binding (`launchProfileResolution`).
- **No secret.** No claim-key hash, credential hash or launch token appears in the record, the event, status or review.

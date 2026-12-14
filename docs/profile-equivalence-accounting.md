# Accounting for negotiated launches

Provider profile equivalence (task 5.2 of `openspec/changes/archive/2026-12-13-provider-profile-equivalence`) can bind a pull launch to
a profile other than the one its task requested. This page explains how usage of such a launch is priced and what the
daemon records. Equivalence stays off by default. A launch without a final negotiated binding (exact, legacy, spawn
and mixed launches) keeps the existing rules in specs/health-monitoring "Run cost budget" and pull-runner "Worker
usage".

## What is priced

A bound launch is accounted at its **final model and serving route**. These come from its `profileResolution`: the
effective model, runner, author, serving provider and endpoint policy. The cost comes from the first source that
applies:

1. **Reported cost.** A cost above zero reported by the runner, or posted by the worker, is the actual spend.
   `costSource` is `reported` and `accounting.costBasis` is `reported`.
2. **Route price.** `budgets.prices` under the bound model's own key, for example
   `openrouter/openai/gpt-oss-120b`. `costSource` is `priced` and `costBasis` is `route-price`.
3. **Unknown.** In every other case the cost stays unknown. The launch counts in `status.cost.unpricedLaunches`, stays
   outside `runUsd`, and the daemon logs one warning per bound model.

Some values are never used as a price key:

- the requested source model;
- the model a worker reports;
- that model's API ID.

So a third-party GPT-OSS endpoint is never priced at a first-party OpenAI rate, even when a key such as
`openai/gpt-oss-120b` is configured. Nothing is inferred from who authored a model.

A reported cost of exactly 0 is set aside (`accounting.zeroCostIgnored: true`). All 123 `"cost"` values in the repository's OpenCode
fixtures are 0. How OpenCode derives the figure was not observed. Either way, a 0 is treated as a missing price, never
as free service. To account a self-hosted model, give it an explicit entry in `budgets.prices`
under its bound selector, even if every rate is 0.

## Matching a reported model

The model a usage report names is compared with the bound model. The comparison never chooses a price.

| `modelMatch` | When |
| --- | --- |
| `unreported` | The report names no model. |
| `same` | The report names exactly the bound model. |
| `normalized` | The report names the bound model through an explicit identity (`normalizedBy`), as listed below. |
| `conflict` | Anything else, including a `:free` suffix, a change of case, a sibling size or the source model. |

A `normalized` match goes through one of these identities:

- `catalog-api-id`: the coding-v1 catalog API ID of the bound OpenCode selector (`openai/gpt-oss-120b` for
  `openrouter/openai/gpt-oss-120b`).
- `serving-provider-prefix`: the selector without the recorded serving provider's prefix (`qwen3-coder-30b` for
  `lab/qwen3-coder-30b`).
- `harness-id`: an ID registered for the same canonical model under the same runner (`opus` for `claude-opus-5-5`), in
  the bundled registry or the run policy's `aliases`.

When the model conflicts, the launch keeps a reported cost but is never priced from the table. Its usage is a
discrepancy.

## Reported backend

A worker may post `usage.backend: { endpoint?, baseUrl? }`. That is the gateway endpoint (OpenRouter's provider) or
the local server that served the launch. It is checked against the bound endpoint policy with the same rule as
execution time (`checkServedBackend`):

| `backendMatch` | When |
| --- | --- |
| `allowed` | An allowlisted gateway endpoint, or the pinned local base URL. |
| `outside` | Any other endpoint or server, even one serving the right model. This is a constraint violation and a discrepancy. |
| `unverified` | The policy in force no longer has the bound digest, or is gone, or is a direct route. Also when the report lacks the field the policy checks: the endpoint for a gateway, the base URL for a local route. Such a backend is never treated as allowed. |
| `unreported` | No backend was posted. |

## Where it shows

- **Launch row.** The `accounting` record is written in the same transaction as the first usage, and a later post is a
  no-op. It holds the bound model and route, `sourceModel` when the binding is translated, the reported model and
  backend, `modelMatch`, `normalizedBy`, `backendMatch`, `costBasis`, `zeroCostIgnored` and `discrepancies`.
- **`launch.usage` event.** The payload gains `accounting`.
- **`launch.usageDiscrepancy` event.** Appended once, when there is a discrepancy.
- **Status.** `status.cost.usageDiscrepancies[]` lists them. The key is present only when the list is non-empty.

## Unchanged

- Unmetered launches still count the same way. A bound launch that ended with no usage is unmetered, a reservation
  that never bound is not, and a later post takes the launch out of the count.
- `budgets.maxRunCostUsd` counts reported and route-priced costs like any others.
- Policy equivalence promises no cost equivalence.

## Limitations

- The bundled work loop (`hosts/codex/bin/work.mjs`) still posts the claim's model, which is the bound model, and posts
  no backend.
- OpenCode's `step_finish` output carries no backend, so on today's runners `backendMatch` is `unreported`. The check
  works once a worker posts a backend.
- No live gateway call was made to observe a real backend report.

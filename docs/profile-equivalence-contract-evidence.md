# Profile equivalence: offline contract evidence for the open-weight cells

This page covers task 6.5 of `openspec/changes/archive/2026-12-13-provider-profile-equivalence`. It describes the offline fixtures that pin
the catalog, gateway and adapter contract of the twelve coding-v1 open-weight cells, and states what they do and do not
prove.

**What the fixtures do not prove.** No gateway, model or network was called. The fixtures show what the orchestrator
binds, sends and refuses. They do not show that OpenRouter or a self-hosted server honors it, or that a cell performs
like the Claude or Codex model of its role. **No cell is calibrated.** A role candidate stays a routing-policy proposal
until its own deployment and route are evaluated with the opt-in recipe in `docs/provider-profile-evaluation.md`. Profile
equivalence stays off by default (`mode: off`).

## Fixtures

All fixtures are hand-written from the design tables. None is generated from `src/runner/coding-v1.ts`, so drift on
either side fails the suite.

| File | Holds |
| --- | --- |
| `test/fixtures/equivalence/catalog/openrouter-2026-11-28.json` | The twelve cells (role, reference pair, author, OpenCode selector, API ID, weights, effort class, levels). Also a dated OpenRouter snapshot that agrees with them. Class E rows have no `efforts` field. |
| `test/fixtures/equivalence/catalog/drift.json` | Twelve drift cases and four refused snapshots. See [Catalog](#catalog). |
| `test/fixtures/equivalence/gateway/cells.json` | Per cell: the expected outcome for every requested level, the design's remap candidates with their direction, the omission flag, and the wire request body. |
| `test/fixtures/equivalence/gateway/ignored-parameters.json` | Request bodies a backend could use to ignore the bound parameters, each with its expected finding. |
| `test/fixtures/equivalence/gateway/exhaustion.json` | Endpoint attempt sequences for fallback `none`, `within-allowlist`, and a single endpoint. Also the backends that stay forbidden after exhaustion. |
| `test/fixtures/equivalence/deployments/local.json` | A reviewed self-hosted GLM 5.3 Flash deployment. It has its own levels and request options, four identity variants (checkpoint, quantization, runtime, unstated quantization), and served backends. |

`test/runner/equivalence-contract.test.ts` runs them. Policies are validated through `profileEquivalenceConfigSchema`,
the configuration path, and worker profiles through `parseExecutionProfile`. `fetch` is stubbed to throw, and the suite
asserts it was never called.

## The per-cell contract

Each cell is evaluated on its own route. The test builds a policy that allows only that cell's author on
`team-openrouter` and selects only that cell, and a worker whose inventory lists only that entry. It then resolves the
role's Claude source (`claude-opus-5-5`, `claude-sonnet-5-5` or `claude-haiku-5-5`).

| Class | Cells | Preserved | Remaps (exact rule + `allowLossyEffort`) | Wire effort |
| --- | --- | --- | --- | --- |
| A | Kimi K3.1 Pro, GLM 5.3, DeepSeek V4 Pro 0813, DeepSeek V4.1 Flash 1017, GLM 5.3 Flash | low, high, max | medium→high (up), xhigh→max (up), ultra→max (down) | `reasoning.effort` |
| B | MiniMax M3.1 Flash | low through max | ultra→max (down) | `reasoning.effort` |
| C | GPT-OSS 120B, GPT-OSS 20B | low, medium, high | xhigh, max or ultra→high (down) | `reasoning.effort` |
| D | Nemotron 3 Super 120B A12B | low, medium | high, xhigh, max or ultra→medium (down) | `reasoning.effort` |
| E | Qwen3 Coder Next, Devstral 2 123B, Qwen3 Coder 30B A3B | none | omission only | no reasoning field |

For every cell and every level, the suite checks the following:

- **No rule.** A declared level is preserved. Any other level is `unsupported-effort`, whether `allowLossyEffort` is
  on or off.
- **A remap rule.** Without the flag it is `lossy-effort-disallowed`. With the flag it binds `remap`, with the loss
  direction and a warning (upward remaps warn about cost or latency).
- **A rule to an undeclared level** is refused by configuration.
- **Class E.** A cell binds only with an exact `omit` rule, the flag, and a worker that negotiated `effortOmission`. The
  failures before that are `unsupported-effort`, `lossy-effort-disallowed` and `omission-unsupported`, in that order.
  The binding has effort `null`, keeps the requested level in provenance, and warns "requested high; target has no
  adjustable effort". A policy that requires reasoning refuses the route. A controlled cell cannot take an omit rule.
- **The adapter route.** The bound profile goes through `openCodeRouteForClaim` and must produce exactly the fixture's
  wire body. That body carries:
  - the API ID;
  - `provider.only` with the allowlist, `allow_fallbacks: false` and `require_parameters: true`;
  - only the bound variant, or no reasoning field at all for an omission.

  `capturedRequestProblems` passes on that body.

The suite also checks the following across routes:

- **Two unselected candidates of one role** on one route are `ambiguous-cell`. Selecting one of them binds it.
- **A cell selected on one endpoint policy** does not bind on another policy of the same gateway (`missing-cell`).
  Selected on both routes, the cells are not pooled (`ambiguous-cell`).
- **A changed endpoint policy** is `route-policy` until the worker re-pins it.
- **Codex Sol** does not become GPT-OSS without an exact rule. That would be a same-author family change.

## Ignored parameters, route exhaustion, and deployments

### Ignored parameters

`capturedRequestProblems` flags each of the following:

- reasoning dropped or changed;
- `require_parameters` false or missing;
- a widened allowlist;
- fallbacks enabled;
- routing dropped;
- a `models` fallback list;
- `openrouter/auto`;
- an appended `:free` variant;
- reasoning reintroduced on an omission route, including `reasoning_effort` and a reasoning-off toggle.

Configuration and the adapter both refuse a gateway policy without `require_parameters`. An adapter missing any of
`model-pin`, `provider-only`, `require-parameters` or `fallback-control` is `route-policy`. Missing tool, context or
modality support refuses the route.

### Route exhaustion

`remainingEndpoints` walks the allowlist to `[]`. After that, no unlisted endpoint, sibling model, auto-router, `:free`
variant or direct author API is accepted. `permitsFallback` judges a single hop and keeps no state. Which allowlisted
endpoints are still open is decided only by `remainingEndpoints`.

### Local deployments

Each deployment is its own route:

- **The reviewed deployment** binds only its own low and medium levels. The same weights through OpenRouter bind high
  but not medium.
- **Request options.** The local route sends its declared `reasoningEffort` to the pinned base URL with no gateway
  routing. Without declared options it is refused, because gateway controls do not transfer.
- **A changed checkpoint, quantization or runtime** changes both the execution-profile digest and the adapter digest. It
  is refused (`not the reviewed`) until a reviewed cell names it. An adapter digest pinned to the reviewed deployment
  cannot execute on the changed one.
- **The same deployment on another server** is another policy, with another digest.

### Forbidden cloud fallback

- When a rule-chosen local-only target fails for any variant, the selected OpenRouter cell with the same weights is not
  substituted ("no cloud route is substituted").
- Served backends on OpenRouter, a direct API, a public host or another local port are all violations, and none is a
  permitted fallback.
- A local-only policy cannot pin a public host.
- A local route rejects `gatewayBaseUrl`.

### Defaults

With the default policy (`mode: off`), and in spawn or mixed mode, every cell's source resolves to the exact legacy
selection, and an OpenCode worker is refused with `mode-not-pull`. A legacy worker gets the exact source, and a
`profilePolicy: exact` task is never translated.

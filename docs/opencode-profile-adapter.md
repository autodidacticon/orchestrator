# OpenCode profile adapter: bound models, variants and endpoint policy

This guide covers how a negotiated OpenCode binding reaches the installed `opencode` CLI. It is part of
provider-profile-equivalence: see `openspec/changes/provider-profile-equivalence/` design §2–§4 and task 4.4. Profile
equivalence is off by default. Nothing here changes an exact, legacy, spawn or mixed launch: a launch without a route
gets exactly the config and command it got before.

The code is in `src/runner/opencode-policy.ts`. The runner hooks are the trailing `route` argument of `openCodeConfig`,
`route` on `composeOpenCodeCommand`, and `route`/`resolveConfig` on `OpenCodeRunnerOptions`. Evidence is in
`test/fixtures/opencode/profile-equivalence/README.md`.

## Model IDs: direct API versus OpenCode

An OpenCode selector is `<serving provider>/<model ID at that provider>`. The first segment names the OpenCode provider
configuration key, which is also the endpoint policy's `servingProvider`. The rest is the ID that provider's API takes.

| Where | DeepSeek V4.1 Flash through OpenRouter | GPT-OSS 20B on a local vLLM |
| --- | --- | --- |
| Graph label, binding, inventory, `-m` | `openrouter/deepseek/deepseek-v4.1-flash-1017` | `vllm/openai/gpt-oss-20b` |
| Direct API `model` field (what is sent) | `deepseek/deepseek-v4.1-flash-1017` | `openai/gpt-oss-20b` (the name vLLM serves) |
| OpenCode config key | `provider.openrouter.models["deepseek/deepseek-v4.1-flash-1017"]` | `provider.vllm.models["openai/gpt-oss-20b"]` |
| Canonical author (policy data, never the gateway) | `deepseek` | `openai` |

- Keep the full selector everywhere the orchestrator stores a model. Strip only the first segment when you call the
  provider API yourself or read a gateway usage report.
- Never build an OpenCode ID from a Codex or Claude slug. Never treat `openrouter` as the author.
- `openrouter/auto`, `latest`, `:free` and other routing variants are not target identities. The adapter refuses
  mutable aliases.

## What the adapter sends for a bound route

`openCodeRoute(input)` takes:

- the bound model, effort and effort action;
- the worker's own copy of the endpoint policy. Its `endpointPolicyDigestOf` must equal the bound
  `endpointPolicyDigest`;
- the model's declared capabilities.

From these it generates a route that the launch config (`OPENCODE_CONFIG_CONTENT`) and command carry:

- `provider.<sp>.models.<id>` holds `tool_call`, `reasoning`, `limit` and `modalities` from the inventory.
  - Gateway route: `options.provider = { only: <policy endpoints>, allow_fallbacks: <fallback === within-allowlist>,
    require_parameters: true }`. With `require_parameters`, OpenRouter routes only to backends that honour every sent
    parameter, including tools and reasoning.
  - Controlled effort: `variants` holds only the bound level, with its actual request options. A gateway defaults to
    `{ reasoning: { effort: <level> } }`. A local or direct route has no default: declare `variantOptions` explicitly,
    because gateway controls never transfer.
  - Omission: `reasoning: false` and no `variants`. The command has no `--variant`, and no request carries a
    reasoning or effort key.
- `small_model` is the bound model, and `agent.title.disable` is true. Otherwise OpenCode sends a title request to
  another model through the same gateway, without the routing options.
- A local route sets `options.baseURL` to the policy's pinned base URL, plus the SDK `npm` package. A local-only route
  that is down fails normally; nothing is routed elsewhere.
- `adapterDigest` covers the adapter revision (`opencode-1.18.30/route-v1`), the provider block, the small model,
  the title setting, the variant and the route directive. When the binding pins an `adapterDigest`, the generated one
  must match. A worker that changed its options or upgraded the adapter is refused, not silently re-interpreted.

The route is refused, and the target is ineligible, in these cases:

- tools are required but not supported;
- the context is too small or a required input modality is missing;
- omission is requested under a policy that requires reasoning;
- a level has no reasoning control in its options;
- the gateway allowlist is empty or `requireParameters` is off;
- a local route has no deployment identity;
- the digest of the policy copy or of the adapter options is stale.

Reasoning continuation needs no setting. OpenCode sends the assistant's `reasoning` and signed `reasoning_details`
back after a tool call, and the orchestrator does not touch the message history.

## Layered configuration cannot reintroduce a setting

OpenCode merges every config layer into the launch config:

- the repository's `opencode.json`;
- `.opencode/opencode.json`;
- the global config;
- the file named by `OPENCODE_CONFIG`.

The launch config wins on the keys it sets, but a layer can still add `provider.order`, a `models` fallback list,
`reasoningEffort`, or an agent `model`/`variant`. So before spawning a launch with a route, `OpenCodeRunner`:

1. refuses unless `runner.opencode.pure` is on. Plugins can rewrite parameters through `chat.params`, and only
   `--pure` disables them;
2. runs `opencode debug config --pure` in the launch worktree with the launch environment. This starts no session and
   calls no model;
3. refuses unless `resolvedConfigProblems` is empty. That function requires:
   - `provider.<sp>` equals the generated block exactly;
   - `small_model` is the bound model;
   - the title agent is disabled;
   - no agent or mode sets a model, variant, options or reasoning key;
   - no plugin is configured.

The command must also carry the route. `composeOpenCodeCommand` refuses a template that:

- does not take the model from `{model}`;
- would not run `--pure` (a literal `--pure`, or `{pure}` with `runner.opencode.pure` on);
- on a controlled route, has no `{variant}` slot or sets its own variant;
- on an omission route, would send an effort.

A worker loop that composes the command itself, as `hosts/codex/bin/work.mjs` does, uses the same functions. They are
all exported from `src/runner/opencode.ts`, the module that loop loads. The steps:

1. call `openCodeRouteForClaim(claim.opencode.profile, workerConfig)`;
2. pass the route to `openCodeConfig` and `composeOpenCodeCommand`;
3. call `verifyOpenCodeRoute({ worktree, env, settings, route })` with the exact child environment before running.
   `OpenCodeRunner.spawn` runs this same check.

## Self-hosted inventory setup

Register the real deployment. Do not register the upstream weight repository, and do not copy the gateway's controls.

```yaml
runner:
  profileEquivalence:
    endpointPolicies:
      - id: lab-vllm
        route: local
        servingProvider: vllm            # the OpenCode provider key
        baseUrl: http://127.0.0.1:8000/v1
        localOnly: true                  # never a cloud endpoint, even for the same weights
        requiredControls: [tools]
```

The worker's execution-profile inventory entry for that route:

```json
{
  "runner": "opencode", "author": "openai", "model": "vllm/openai/gpt-oss-20b",
  "servingProvider": "vllm", "endpointPolicy": "lab-vllm", "endpointPolicyDigest": "sha256:…",
  "deployment": { "checkpointRevision": "openai/gpt-oss-20b@<revision>", "quantization": "mxfp4", "runtime": "vllm-0.11" },
  "effortControl": { "kind": "levels", "levels": ["low", "medium", "high"] },
  "tools": true, "evidenceDate": "2026-11-29",
  "routeEnforcement": ["model-pin", "base-url-pin"], "adapterDigest": "sha256:…"
}
```

- Declare the levels the local server actually honours. Pass their request options to the adapter, for example
  `variantOptions: { medium: { reasoningEffort: "medium" } }`; the OpenAI-compatible SDK sends that as
  `reasoning_effort`. Include `npm: "@ai-sdk/openai-compatible"` and the model's context and output limits.
- A server with no adjustable reasoning is `effortControl: { kind: "unadjustable" }`. It binds only through an
  exact `effortAction: omit` rule with `allowLossyEffort`.
- A new checkpoint, quantization or runtime is a new deployment identity, digest and evaluation.
- `endpointPolicyDigest` is `endpointPolicyDigestOf(policy)`. `adapterDigest` is the `adapterDigest` that
  `openCodeRoute` returns for this entry's inputs.

For an OpenRouter route, use `route: gateway`, `servingProvider: openrouter` and an explicit non-empty `endpoints`
allowlist. Leave `fallback: none` unless the owner allows fallback within that list. The adapter enforces
`model-pin`, `provider-only`, `require-parameters` and `fallback-control`, so the inventory entry may declare all four.

## Limits

- The facts were captured against opencode 1.18.30 with a local stand-in endpoint. The behaviour of real OpenRouter
  backends is documented by OpenRouter, not observed here, and no paid or live call was made. Re-run the opt-in
  capture (see the fixtures README) after upgrading OpenCode, then bump `OPENCODE_ADAPTER_REVISION`.
- The adapter does not report the backend that actually served a request; `checkServedBackend` judges one when a
  report is available. Region and data-handling `constraints` are carried in the route directive and its digest. They
  map to no request field unless the policy's options add one.

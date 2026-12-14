# OpenCode profile adapter: bound models, variants and endpoint policy

This guide covers how a negotiated OpenCode binding reaches the installed `opencode` CLI. It is part of
provider-profile-equivalence: see `openspec/changes/archive/2026-12-13-provider-profile-equivalence/` design §2–§4 and task 4.4. Profile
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
- the adapter caller supplies `minContext` or `inputModalities` and the route cannot meet them. These are adapter inputs only. The task graph and worker claim do not specify these requirements.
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

## Pull workers enforce the route before OpenCode starts

Both pull workers run every claimed OpenCode launch through one gate, `enforceClaimedOpenCodeRoute` in
`src/runner/opencode.ts`:

- the local work loop (`hosts/codex/bin/work.mjs --runner opencode`; its adapter's `prepare` calls the gate itself);
- the remote worker loop (`orchestrator-worker`, `src/worker/loop.ts`, with a `command` agent).

A claim with no binding and no `opencode.profile` is a legacy exact launch. It runs exactly as before: no route, no
check, no route material needed. Any other OpenCode claim (one that carries `opencode.profile`, or a negotiated claim
bound to runner `opencode`) runs only when every step below passes:

1. The worker builds the route from its own copies (`claimedOpenCodeRoute`):
   - its execution-profile inventory must list the bound model through the bound endpoint policy, with the bound
     `endpointPolicyDigest`;
   - its route material must hold that policy's body, whose digest must equal the bound one, and the model's adapter
     inputs;
   - a deployment stated in both the inventory and the material must be the same;
   - a pinned `adapterDigest` (the binding's or the inventory's) must equal the generated one.

   The daemon's digests alone never build a route.
2. `runner.opencode.pure` must be on.
3. The command template must be in the supported route-command grammar (`openCodeTemplateProgram`, closed since
   repair 7.4). This is an allowlist, not a list of forbidden flags:

   ```
   PROGRAM run ( --format json | --print-logs | --log-level DEBUG|INFO|WARN|ERROR
               | {pure} | --pure | -m {model} | {variant} )*  < {brief}
   ```

   - `PROGRAM` is `opencode`, or an absolute path ending in `/opencode` made only of letters, digits and `._+@-/`.
     Nothing comes before it, so a variable assignment or a wrapper such as `env` is refused.
   - Words are printable ASCII separated by spaces or tabs. The template has no quote, backslash, `;`, `&`, `|`, line
     break (a single trailing one is ignored), backtick, `$`, or any other control or non-ASCII character. The shell
     would strip or split those differently from the check, so `--ag'ent'`, `--d\ir` and a no-break space are refused.
   - It has exactly one `-m {model}` and exactly one pure token (`{pure}` or `--pure`). `{variant}`, `--format json`,
     `--print-logs` and `--log-level` each appear at most once.
   - It ends with `< {brief}`, and nothing else is redirected.
   - Everything else is refused, with a message naming the word. That includes an attached or `=` value
     (`-mother/model`, `--model=x`, `--dir=/x`), a negated or valued boolean (`--no-pure`, `--pure=false`), `--`, a
     positional word or glob, another subcommand (`opencode serve`), and the flags that run somewhere else
     (`--attach`, `--dir`, `--agent`, `--session`/`-s`, `--continue`/`-c`, `--fork`, `--command`, `--port`,
     `--share`, server credentials).

   The supported default template (`DEFAULT_OPENCODE_COMMAND`) is in the grammar. The cases are listed in
   `test/provider-profile-equivalence/task-7.4/bypass-cases.ts`, and both workers run each of them in
   `task-7.1/local-loop.test.ts` and `task-7.1/remote-loop.test.ts`. A legacy exact claim does not use this
   grammar: its custom command runs as before.

   It must also carry the route (`routeCommandProblem`): the model from `{model}`, `--pure`, and `{variant}` on a
   controlled route, or no effort at all on an omission route. A custom command such as `claude …`, `env X=… opencode …`
   or `opencode … ; curl …` is refused, because the check below could not see what it runs.
4. The launch config (`OPENCODE_CONFIG_CONTENT`) carries the route's provider block, `small_model` and disabled title
   agent.
5. The template's own program runs `debug config --pure` in the worktree (the remote loop's clone). It runs with the
   exact environment the agent will get, and that call starts no session and calls no model.
   `resolvedConfigProblems` must then be empty. A layer is a conflict when it:
   - adds a provider key, a fallback list, a base URL or a reasoning option (a project `opencode.json`,
     `.opencode/opencode.json`, the global config when `ignoreUserConfig` is off, or `OPENCODE_CONFIG`);
   - sets an agent model, variant or options;
   - configures a plugin.

When a step fails, the launch is released before the agent starts:

- **Local loop:** it logs `<task> refused before opencode run started: …` and releases the launch with reason
  `opencode was not started: …` and `keep: false`. The launch counts toward `--max-failures`.
- **Remote loop:** it prints `route-refused` and releases the launch with reason
  `the worker cannot enforce the bound OpenCode route: …`. No `agent-start` line is printed.

In the remote loop, a bound launch's command is composed by `composeOpenCodeCommand` (it fills `{pure}` and
`{variant}`). The agent environment adds `ORCH_ACCESS=remote` and `ORCH_BRANCH`, so the OpenCode MCP child (the shim)
reports from the clone. `OpenCodeRunner.spawn` runs the same resolved-configuration check for a daemon-spawned launch
with a route. The daemon itself never gives its runner a route: `src/main.ts` constructs `OpenCodeRunner` without the
`route` option, and negotiated bindings exist only in pull mode. So bound routes run only in the two pull workers. The
runner applies `routeCommandProblem` but not the step-3 grammar; wiring a route into the spawn path would need that
grammar as well.

## Route material

The execution profile names a route only by endpoint policy ID and digest. The adapter also needs the policy body and
the model's inputs, and the digests cover both. The operator writes them for the worker environment, next to the
execution profile:

- **Local loop:** `--opencode-routes FILE`, or `ORCH_OPENCODE_ROUTES=FILE`.
- **Remote loop:** `ORCH_WORKER_OPENCODE_ROUTES` (the JSON itself) or `ORCH_WORKER_OPENCODE_ROUTES_FILE`.

```json
{
  "protocol": 1,
  "endpointPolicies": [
    { "id": "team-openrouter", "route": "gateway", "servingProvider": "openrouter", "endpoints": ["deepinfra", "novita"],
      "requiredControls": ["tools"] },
    { "id": "lab-vllm", "route": "local", "servingProvider": "vllm", "baseUrl": "http://127.0.0.1:8000/v1",
      "localOnly": true, "requiredControls": ["tools"] }
  ],
  "models": [
    { "model": "openrouter/deepseek/deepseek-v4.1-flash-1017", "endpointPolicy": "team-openrouter",
      "capabilities": { "tools": true, "context": 128000, "output": 8000 } },
    { "model": "vllm/openai/gpt-oss-20b", "endpointPolicy": "lab-vllm",
      "capabilities": { "tools": true, "context": 131072, "output": 8000 },
      "variantOptions": { "medium": { "reasoningEffort": "medium" } }, "npm": "@ai-sdk/openai-compatible",
      "deployment": { "checkpointRevision": "openai/gpt-oss-20b@<revision>", "quantization": "mxfp4", "runtime": "vllm-0.11" } }
  ]
}
```

- `endpointPolicies` are copies of the run's policies, field for field. A copy that differs has another digest, and
  every claim bound to the original is refused.
- Each `models` entry is one (model, endpoint policy) pair from the inventory, with these fields:
  - `capabilities`: `tools`, and optionally `context`, `output` and `modalities`;
  - `variantOptions`: required for each controlled level on a local or direct route;
  - `npm`: for a self-hosted provider;
  - `gatewayBaseUrl`: a gateway route only, for a capture harness or an authorized proxy;
  - `deployment`: optional when the inventory entry states it, and must be the same when both state it.
- The file is validated at startup: the schema, unique policy IDs and pairs, and every model naming a policy the file
  holds. A loop without it still works exact claims, but releases every bound OpenCode claim.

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

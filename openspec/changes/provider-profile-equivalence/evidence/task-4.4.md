# Task 4.4: model controls and endpoint policy through OpenCode

GH-230, branch `task/GH-230/l1`, base `ed53943`.

Provider profile equivalence is still off by default, and this run's runner and mode were not changed. Every new path
runs only when a launch has a bound OpenCode route. A launch without one gets byte-identical config and command
output, and `adapter.test.ts` asserts this. Exact, legacy, spawn and mixed launches are therefore unchanged.

## What this task adds

**`src/runner/opencode-policy.ts`** (new; pure except `readResolvedOpenCodeConfig`):

- **`openCodeRoute(input)`** turns a bound model, effort and effort action into the config and command an installed
  OpenCode needs. It also takes the worker-held endpoint policy, whose `endpointPolicyDigestOf` must equal the bound
  digest, the deployment, and the declared capabilities. It generates:
  - `provider.<sp>.models.<id>` with `tool_call`, `reasoning`, `limit` and `modalities`;
  - gateway routing in `options.provider = { only, allow_fallbacks, require_parameters: true }`;
  - for a controlled effort, only the bound variant with its actual options. A gateway defaults to
    `reasoning.effort`; a local or direct route must declare its options;
  - for omission, `reasoning: false` and no variants;
  - the pinned `baseURL` and SDK `npm` package of a local route;
  - `small_model` set to the bound model, and `agent.title.disable`;
  - an `adapterDigest` over the revision `opencode-1.18.30/route-v1`, the block, the variant and the directive. A
    bound digest must match it.

  It refuses:
  - a mutable or flat selector, or one with an inline `#variant`;
  - a policy of another serving provider or with a stale digest;
  - an empty gateway allowlist, or `requireParameters` off;
  - missing tools, context or input modalities, against the policy's `requiredControls` and the task's requirements;
  - an omission with a level, or under a policy that requires reasoning;
  - a level whose options carry no reasoning control, or a level on a local/direct route without declared options;
  - a local route without a deployment identity, or `gatewayBaseUrl` on a non-gateway route.
- **`openCodeRouteForClaim(claim.opencode.profile, worker)`** looks up the worker's policy copy by the bound ID; the
  digest proves it is the bound policy.
- **`routeCommandProblem`** requires:
  - the `{model}` slot, set to the bound model;
  - `--pure` (a literal flag, or `{pure}` with `runner.opencode.pure` on);
  - on a controlled route, the launch effort equal to the bound variant, carried by a `{variant}` slot, and no
    template-set variant;
  - for omission, no level and no `templateEffortConflict`.
- **`resolvedConfigProblems`** compares OpenCode's resolved config against the route by equality, not against a list
  of known keys. It requires:
  - `provider.<sp>` exactly equal to the generated block;
  - `small_model` equal to the bound model;
  - the title agent disabled;
  - no agent or mode setting a model, variant, options or reasoning key;
  - no plugin.
- **`capturedRequestProblems`** judges request bodies. Each must:
  - name the bound model ID, with no `models` fallback list;
  - carry the exact routing object on a gateway, and none on a local route;
  - carry the variant's options, accepting the SDK's snake_case wire spelling;
  - on an omission route, carry no reasoning, effort or thinking key.

**`src/runner/opencode.ts`** (additive, optional trailing parameters):

- `openCodeConfig(..., route?)` adds `provider`, `small_model` and `agent`.
- `composeOpenCodeCommand({ route })` throws on a `routeCommandProblem`.
- **`verifyOpenCodeRoute({ worktree, env, settings, route })`** is the single pre-execution check. It:
  1. refuses unless `runner.opencode.pure` is on, because plugins can rewrite parameters;
  2. runs `opencode debug config --pure` in the worktree with the exact child environment;
  3. refuses unless the resolved config equals the route, or when it cannot be read.
- `OpenCodeRunnerOptions.route` and `resolveConfig` are new, and with a route `spawn` calls `verifyOpenCodeRoute`
  before spawning.
- The whole route API is re-exported from `opencode.ts`. `hosts/codex/bin/work.mjs` loads that module, which
  `packageModules` resolves to `src/runner/<kind>.ts` or its dist build, so task 4.1 needs only these calls:
  `openCodeRouteForClaim`, then `openCodeConfig`/`composeOpenCodeCommand` with the route, then `verifyOpenCodeRoute`.

**Docs:** `docs/opencode-profile-adapter.md` covers:

- direct API IDs versus OpenCode selectors, with a table;
- what the adapter sends;
- why layered configuration is refused;
- self-hosted endpoint-policy and inventory setup;
- limits.

## Captured outgoing requests (installed opencode 1.18.30)

All requests went to `test/fixtures/opencode/profile-equivalence/capture-server.mjs` on 127.0.0.1 with a dummy key.
No provider account or paid call was used. The fixtures README lists the probes and recordings.

- **Gateway, DeepSeek V4.1 Flash at high:**
  - both task turns carry `model: deepseek/deepseek-v4.1-flash-1017`;
  - both carry `provider: {only:[deepinfra,novita], allow_fallbacks:false, require_parameters:true}` and
    `reasoning.effort: high`;
  - tools are sent;
  - after a `glob` tool call, turn 2 returns the assistant's `reasoning` and the signed `reasoning_details`
    (reasoning continuation);
  - no title request is sent.
- **Gateway omission, Qwen3 Coder Next:** no `--variant`, and no reasoning or effort key in any request. Routing is
  intact.
- **Local vLLM at medium:** requests go to the pinned base URL, with no `provider` object and the declared
  `reasoning_effort: medium`.
- **Local-only server down:** exit 1, and zero requests reached any other endpoint.
- **Production gateway shape** (no pinned base URL): `opencode debug config` resolves the provider block unchanged,
  so the equality check admits real OpenRouter launches (`captures/resolved-gateway-production.json`).
- **Layer conflicts found by probe and refused by `resolvedConfigProblems`:**
  - a repository `opencode.json`, `.opencode/opencode.json`, the global config and `OPENCODE_CONFIG` all merge into
    the launch config;
  - they added `provider.order`, `models: ["openrouter/auto"]`, `reasoning`/`reasoningEffort`, and an
    `agent.build.model`/`variant`;
  - without the fix, the default title request also went to `google/gemini-nano-banana-2.1` without routing.

## Validation

- `npx vitest run test/provider-profile-equivalence/task-4.4/`: **59 passed, 6 skipped** (the opt-in live file). These
  are deterministic, with no binary. They cover:
  - recordings against the regenerated routes, including the production gateway shape;
  - the continuation, omission and local shapes;
  - eight mutated-body refusals and three omission-key refusals;
  - every route refusal, the direct route, the claim helper;
  - the command checks, including a dropped `{variant}` and a dropped `--pure`;
  - unchanged behaviour without a route;
  - runner spawn and `verifyOpenCodeRoute` with a fake resolver: success, conflicting layer, agent variant,
    unreadable config, not pure.
- Opt-in live capture, last run with recording:
  `ORCH_E2E_OPENCODE_CAPTURE=1 ORCH_E2E_OPENCODE_RECORD=1 npx vitest run test/provider-profile-equivalence/task-4.4/live-capture.test.ts`
  gave **6 passed** (75 s; the down-server case accounts for about 67 s of OpenCode's own retries).
- `npm run typecheck` is clean. The related suites `test/runner/opencode.test.ts`,
  `test/runner/nested-opencode-model.test.ts`, `test/provider-profile-equivalence/task-3.7` and
  `test/host/work-loop.test.ts` gave 153 passed.
- Full check `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` on `a405788`, run once
  without retries, **exited 1**:
  - build and typecheck were clean;
  - tests: 2349 passed, 27 skipped, 2 failed, across 195 files;
  - both failures are in suites this task does not touch, and both look timing-related:
    - `test/crash/crash.test.ts` "uninterrupted cascade converges" (a scripted-agent pid still alive at the check);
    - `test/slice/store-postgres.test.ts` "lock-holding session is terminated" (`unflushedBatches: 1` rather than 0;
      the same test failed intermittently in task 3.6's evidence).
  - Run alone afterwards, as a diagnostic and not a retry of the check, both files passed 51/51.

## Limits

- Wiring the route into the daemon's runner construction (`src/main.ts`) and the work loop (`hosts/codex/bin/work.mjs`)
  is outside this scope; that belongs to tasks 4.1 and 4.2. Those callers use the exported functions above.
- The claim's `opencode.profile` carries the policy ID and digest, not its body, so the worker supplies its own copy.
- Real OpenRouter backend behaviour under `require_parameters` is OpenRouter's documented contract; it was not
  observed. No live or paid call was made.
- The served backend is not read back from responses.
- Task capability requirements (`minContext`, `inputModalities`) are adapter inputs; no graph field supplies them yet.
- The facts hold for opencode 1.18.30. Re-run the capture and bump `OPENCODE_ADAPTER_REVISION` after an upgrade.

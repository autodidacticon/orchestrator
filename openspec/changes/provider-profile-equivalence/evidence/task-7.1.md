# Task 7.1 evidence: enforce bound OpenCode routes in local and remote workers (#240)

Review baseline: `2f529ed` (GH-211 v1, rejected). Launch base: `f6d2a0e`. The branch `task/GH-240/l1` was rebased onto
main `29d5855` (the scope-map planning commits, which touch only planning files).

## The defect

`hosts/codex/bin/work.mjs` `makeAdapter('opencode', mod)` built the launch config and command without reading
`oc.profile`. It never built a route and never called `verifyOpenCodeRoute`. `src/worker/loop.ts` ran
`ORCH_WORKER_COMMAND` for any claim with no OpenCode handling at all. The coordinator's repro
(`/private/tmp/ppe-review-route-repro.mjs`) showed this with the real `makeAdapter` and the task-4.4 cases
`gateway-controlled-high`, `gateway-omit` and `local-controlled-medium`: zero verifier calls, no provider block or
`small_model`, and `pure: false` accepted.

## What changed

- **Worker-held route material** (`src/runner/opencode-policy.ts`):
  - `OPENCODE_ROUTE_MATERIAL_PROTOCOL = 1`; `parseOpenCodeRouteMaterial` and `openCodeRouteMaterialFromText` validate
    it.
  - The material holds the worker's copies of the endpoint policy bodies, plus per (model, policy): `capabilities`,
    `variantOptions`, `npm`, `gatewayBaseUrl` and `deployment`.
  - The format is documented in `docs/opencode-profile-adapter.md`, "Route material".
- **`claimedOpenCodeRoute(claim, { material, inventory })`**:
  - It builds no route only for a claim with no binding and no `opencode.profile`.
  - It refuses all of these:
    - a bound OpenCode claim without a profile;
    - a worker without material or without an inventory;
    - a model or policy that the inventory or the material does not list;
    - an inventory digest other than the bound one;
    - a deployment that the inventory and the material state differently;
    - an inventory `adapterDigest` other than the bound one;
    - everything `openCodeRoute` refuses, including a policy body whose digest is not the bound one.
- **`openCodeTemplateProgram(template)`**:
  - The template must be one plain opencode invocation. Its first word is `opencode` or `/…/opencode`, nothing is
    assigned before it, and it has no `;`, `&`, `|`, line break, backtick or `# Task 7.1 evidence: enforce bound OpenCode routes in local and remote workers (#240)

Review baseline: `2f529ed` (GH-211 v1, rejected). Launch base: `f6d2a0e`. The branch `task/GH-240/l1` was rebased onto
main `29d5855` (the scope-map planning commits, which touch only planning files).

## The defect

`hosts/codex/bin/work.mjs` `makeAdapter('opencode', mod)` built the launch config and command without reading
`oc.profile`. It never built a route and never called `verifyOpenCodeRoute`. `src/worker/loop.ts` ran
`ORCH_WORKER_COMMAND` for any claim with no OpenCode handling at all. The coordinator's repro
(`/private/tmp/ppe-review-route-repro.mjs`) showed this with the real `makeAdapter` and the task-4.4 cases
`gateway-controlled-high`, `gateway-omit` and `local-controlled-medium`: zero verifier calls, no provider block or
`small_model`, and `pure: false` accepted.

## What changed

- **Worker-held route material** (`src/runner/opencode-policy.ts`):
  - `OPENCODE_ROUTE_MATERIAL_PROTOCOL = 1`; `parseOpenCodeRouteMaterial` and `openCodeRouteMaterialFromText` validate
    it.
  - The material holds the worker's copies of the endpoint policy bodies, plus per (model, policy): `capabilities`,
    `variantOptions`, `npm`, `gatewayBaseUrl` and `deployment`.
  - The format is documented in `docs/opencode-profile-adapter.md`, "Route material".
- **`claimedOpenCodeRoute(claim, { material, inventory })`**:
  - It builds no route only for a claim with no binding and no `opencode.profile`.
  - It refuses all of these:
    - a bound OpenCode claim without a profile;
    - a worker without material or without an inventory;
    - a model or policy that the inventory or the material does not list;
    - an inventory digest other than the bound one;
    - a deployment that the inventory and the material state differently;
    - an inventory `adapterDigest` other than the bound one;
    - everything `openCodeRoute` refuses, including a policy body whose digest is not the bound one.
- **`openCodeTemplateProgram(template)`**:
.
  - It passes none of the `opencode run` 1.18.30 flags that run elsewhere (`OPENCODE_RUN_UNVERIFIED_FLAGS`: `--attach`,
    `--dir`, `--agent`, `--session`/`-s`, `--continue`/`-c`, `--fork`, `--command`, `--port`, `--share`, server
    credentials), and names no model other than `-m {model}`. The list comes from `opencode run --help`.
  - The resolved-config check runs that same program.
- **`enforceClaimedOpenCodeRoute`** (`src/runner/opencode.ts`) is the one gate both loops pass. A legacy claim runs
  unchanged. Otherwise the gate:
  1. builds the route;
  2. requires `pure`;
  3. checks the template;
  4. composes the command with the route (`routeCommandProblem`);
  5. writes the config with the route;
  6. runs `verifyOpenCodeRoute` with `<program> debug config --pure` in the worktree and the exact child environment.

  Any refusal throws `OpenCodeRouteRefused` before a model process is spawned.
- **Local loop** (`hosts/codex/bin/work.mjs`):
  - New `--opencode-routes FILE` / `ORCH_OPENCODE_ROUTES` option (`--runner opencode` only).
  - `makeAdapter(kind, mod, { material, inventory })`: the adapter's `prepare` calls the gate itself, with the loaded
    module's `verifyOpenCodeRoute`. `compose` refuses a bound launch whose route was not verified.
  - `work()` now catches `prepare`/`compose` failures. It logs `refused before opencode run started`, releases with
    `opencode was not started: …` and `keep: false`, and returns `refused`, which counts toward `--max-failures`.
  - The spawn uses `launchProcessEnv(blk, extraEnv)`, the same function the check's environment comes from.
  - It warns at startup when it has a profile but no route material.
- **Remote loop** (`src/worker/loop.ts`):
  - New `ORCH_WORKER_OPENCODE_ROUTES` / `ORCH_WORKER_OPENCODE_ROUTES_FILE` variables (`openCodeRoutesOf`).
  - `claimOf` keeps the claim's `opencode` block.
  - For a command agent, `agentRunOf` decides what to run. A legacy claim runs `composeAgentCommand` with `agentEnv`,
    as before. A bound OpenCode claim goes through the gate in the clone, with `ORCH_WORKER_COMMAND` as the template,
    the claim's `opencode.settings`, and `agentEnv` plus `ORCH_ACCESS=remote` and `ORCH_BRANCH` (for the inherited
    MCP shim).
  - On a refusal it prints `route-refused`, releases with `the worker cannot enforce the bound OpenCode route: …`, and
    returns before `agent-start`.
  - After a refusal it waits a backoff step before the next claim, and the step doubles while refusals continue. This
    is the same pause the `profile-mismatch` path takes, so a worker with stale material does not claim and release
    the task in a tight loop.
  - `USAGE` documents both variables, and the loop warns at startup when an OpenCode execution profile has no route
    material.
- **Docs:**
  - `docs/opencode-profile-adapter.md`: new sections "Pull workers enforce the route before OpenCode starts" and
    "Route material".
  - `docs/provider-profile-equivalence.md` and `hosts/opencode/README.md`: the known-gap wording is replaced by the
    supported route material and the enforcement rule.
  - `docs/local-profile-negotiation.md` and `docs/remote-profile-negotiation.md` were updated.
- **GH-242 (coordinator request), commit `ddbe28b`.** It contains only this change: `agentProcessEnv` in `work.mjs`
  no longer deletes inherited empty-valued variables. Only the launch's `agentEnv` entries are overrides (empty or
  undefined removes the key, anything else sets it), so a Codex Desktop `GIT_CONFIG_VALUE_n=` paired with
  `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n` survives. GH-242 owns its regression tests.
- **Scope-extended test edits (approved by the coordinator).**
  - `task-4.3/host-docs.test.ts` now pins the new README wording (`route material: the loop enforces the bound
    route`, `--opencode-routes file`, `opencode debug config --pure`) instead of the removed known-gap sentence.
  - `task-6.3/merged-specs.test.ts` already failed at the launch base: it expected 27 tasks, but `f6d2a0e` added 7.1 to
    7.4. It now requires the following:
    - unique IDs;
    - 27 original tasks (sections 1 to 6), all checked and each with evidence;
    - repairs 7.1 to 7.4, which may be pending;
    - evidence for every checked task;
    - every evidence file names a known task;
    - execution-scope task IDs unique and known, with every repair scoped.

    `tasks.md` itself is unchanged, and 7.1 stays unchecked (the coordinator checks it).

## Tests (model-free, through the real launch paths)

`test/provider-profile-equivalence/task-7.1/` holds these files:

- **`opencode-standin.mjs`**, an `opencode` stand-in:
  - It records every invocation: argv, cwd, `OPENCODE_CONFIG_CONTENT`, the config-layer and shim variables, and stdin
    size.
  - `debug config` emulates the documented layering: global config, `OPENCODE_CONFIG`, project `opencode.json`,
    `.opencode/opencode.json`, then `OPENCODE_CONFIG_CONTENT`, deep-merged.
  - With `ORCH_E2E_OPENCODE_DEBUG_CONFIG=1` (opt-in, like the other live-binary gates) and a real opencode 1.18.30 on
    PATH, `debug config` runs the real binary instead. That starts no session and calls no model.
  - `run` calls no model and prints recorded events.
- **`local-loop.test.ts`** (33 tests: 32, plus 1 opt-in), `work.mjs` as a process against a scripted fake daemon:
  - **Valid routes:** the three cases each run `debug config --pure` exactly once, before `run`, in the same cwd,
    with the identical `OPENCODE_CONFIG_CONTENT` and config-layer environment. The run's config has the route's
    provider block, `small_model` and disabled title agent. Its argv has `--pure`, `-m <bound model>`, and
    `--variant <bound>`, or no variant for omission.
  - **What the config carries:**
    - the gateway allowlist with `allow_fallbacks: false` and `require_parameters: true`;
    - the high variant's `reasoning.effort`;
    - `reasoning: false` and no variants for omission;
    - the pinned local base URL with `npm`, `reasoningEffort: medium` and no routing object.
  - **Bounded fallback:** a `within-allowlist` policy runs with `allow_fallbacks: true` and the same allowlist and
    `require_parameters`.
  - **Legacy exact claim:** no check, no route, and no material needed.
  - **23 refusals**, each with no `run` invocation, one release (`keep: false`, `opencode was not started: …`) and
    the named reason:
    - **Material:** none at all, an edited policy body (digest), or no entry for the model.
    - **Inventory:** no entry for the route, a claim digest the inventory does not pin, a deployment the material
      states differently, an inventory adapter digest other than the bound one, or a bound adapter digest that does
      not match the generated route.
    - **Claim and settings:** a bound claim without `opencode.profile`, or `pure: false`.
    - **Template:** another program, a `;` list, a line break, a `$` expansion, no `{variant}`, a second
      `--model`, `--attach`, `--dir`, or `--agent`.
    - **Config layers:** a project `opencode.json` with `provider.order`, a `.opencode/opencode.json` agent
      variant, a global config agent model (with `ignoreUserConfig` off), or an `OPENCODE_CONFIG` file with a
      reasoning option.
  - **The review repro, ported:** with material, the real `makeAdapter` calls the module's `verifyOpenCodeRoute`
    exactly once and composes `--pure` and the variant. The repro's exact shape (two-argument `makeAdapter`,
    `pure: false`) now rejects in `prepare` (no route material), and `compose` refuses an unverified bound
    launch. With material and `pure: false`, it is refused before any check.
  - **Real-binary check (opt-in):** a project-layer conflict is refused by the real `debug config`.
- **`remote-loop.test.ts`** (16 tests), `runWorkerLoop` with a command agent, a real git clone of a local repository,
  and a negotiated claim:
  - **Valid routes:** the three cases check, then run, in the clone with the identical config and environment. The
    environment carries `ORCH_ACCESS=remote`, `ORCH_BRANCH`, `ORCH_LAUNCH_ID`, `ORCH_TOKEN`, `ORCH_API` and
    `ORCH_WORKTREE` = clone, which the inherited MCP shim reads. The config has the route and the `orchestrator` MCP
    server. The launch then ends with the ordinary "exited without a report" release.
  - **Legacy exact claim:** the custom `--model {model} --effort {effort}` command runs unchanged.
  - **9 refusals**, each with `route-refused`, no `agent-start` and no `run`:
    - no material;
    - a `claude …` command, and an `env OPENCODE_CONFIG=… opencode …` wrapper;
    - no `--pure`, a fixed model, and a fixed `--variant` on an omission route;
    - `pure: false`;
    - a committed `opencode.json` that adds a fallback order, and a committed `.opencode` agent with reasoning
      options.
  - **Backoff:** three refused launches pause 7 ms, then 14 ms, before the next claims. Launches that ran do not
    pause.
  - **Settings:** `ORCH_WORKER_OPENCODE_ROUTES[_FILE]` parsing and validation.

Probe of the real binary (`opencode debug config --pure`, an isolated `XDG_CONFIG_HOME` and `XDG_DATA_HOME`): it
exited 0 in 435 ms. It merged a project `opencode.json` `provider.openrouter.options.order` into the launch config's
provider block, which is the conflict `resolvedConfigProblems` refuses. It added `options: {}` and `permission: {}`
to the title agent, which the check accepts.

## Runs

Every suite ran once, with no retries.

- **Focused suites (`npx vitest run test/provider-profile-equivalence/task-7.1`):** local 32 passed and 1 skipped (the
  opt-in real-binary test); remote 16 passed. With `ORCH_E2E_OPENCODE_DEBUG_CONFIG=1` and `/opt/homebrew/bin/opencode`
  1.18.30, 49 of 49 passed, with the real binary's `debug config` in every check.
- **Regression set after the wiring:**
  - command: `npx vitest run test/provider-profile-equivalence test/worker test/host test/profile-equivalence-e2e
    test/e2e/opencode-work.test.ts test/runner test/docs`;
  - result: 1197 passed and 13 skipped, plus three failures, none from the route work:
    - `task-6.3` already failed at the launch base (27 vs 31 tasks); repaired above.
    - `task-4.3` pinned the removed gap sentence; repaired above.
    - `test/host/package.test.ts` "launcher resolves a checkout" fails only without a built `dist`; it passes in the
      full check below.
  - After the repairs, `task-6.3` and `task-4.3` passed 43 of 43, `test/worker` with task 7.1 passed 102 (1 skipped),
    and `node scripts/verify-profile-equivalence.mjs` reported 120 scenarios, 11 P1, 194 tests, 45 files and no
    structural issue.
- **`openspec validate --changes --strict`:** 10 passed, 0 failed.
- **Full check at `3483e3c` (`npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`):** exit 0.
  203 files passed and 10 skipped; 2733 tests passed and 28 skipped. The 28 skips are the 27 earlier live opt-in
  skips plus this task's opt-in real-binary test. An earlier full check, at the commit before the template hardening
  and backoff, gave 203 files and 2722 tests passed, 27 skipped, exit 0.

## Limitations

- No request reached a model or a capture endpoint in these tests. What a run sends is established by task 4.4's
  captures: the provider block, `small_model`, the title agent and `--variant` determine the request body. Here the
  evidence is the configuration and argv the real launch paths hand to `opencode run`, and the resolved configuration
  check that precedes it.
- The template rule is syntactic: one plain `opencode` (or `/…/opencode`) command, the flags above refused. A wrapper
  script installed as `…/opencode` that does something else cannot be detected. The operator owns the binary the
  worker runs. A newer OpenCode with new placement flags needs the list reviewed, as `OPENCODE_ADAPTER_REVISION` does.
- The remote scripted agent (`ORCH_WORKER_AGENT=scripted`) runs no model and is not gated.
- The daemon's spawn-mode `OpenCodeRunner` still receives no route from `src/main.ts`. Negotiated bindings exist only
  in pull mode, so no spawned launch carries a bound route today; this task does not change spawn mode.
- No delta spec and no acceptance-manifest entry were added for the new route-material input. This change's `specs/`,
  `tasks.md` and the 6.1 acceptance manifest are outside this task's scope (`execution-scopes.json`). The
  coordinator or task 7.4 owns them. The operator-facing contract is documented in `docs/opencode-profile-adapter.md`.
- The local loop has no backoff of its own after a refusal. A refused launch counts toward `--max-failures`
  (default 3), after which the loop stops.

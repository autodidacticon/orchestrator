# Task 4.3 evidence: provider equivalence across the host workflows

GH-232, branch `task/GH-232/l1`, base 78e4219. Documentation and tests only: no source, spec or configuration
changes. Equivalence stays off by default, and no run setting was changed.

## What changed

| Path | Change |
| --- | --- |
| `docs/provider-profile-equivalence.md` (new) | The operator guide for every host. It has a mode table (pull matching, pull substitution, ineligible, spawn preservation, spawn missing runner, mixed, exact). It covers turning the policy on (file, MCP `configure`/`start`, `PUT /v1/config`, `orchestrator-ctl config --set`) and setting it before the import (`legacyLaunch`). It describes the execution profile per worker (loop flag, workflow args, remote env) and model-inventory setup for Codex, Claude Code and OpenCode/OpenRouter, including how to obtain the endpoint-policy digest. It shows the preview and negotiated claim bodies, the warning, spawn alternatives with refresh, the `profile-policy:exact` label, and rollback. Nine tagged examples. |
| `README.md` | One "Provider profile equivalence" paragraph in Behaviour, linking the guide and the three host READMEs. |
| `hosts/codex/README.md` | A "Provider profile equivalence" subsection of the work loop: `--execution-profile`/`ORCH_EXECUTION_PROFILE`, a Codex inventory example, the preview stop rule, `--bind-wait-ms`, the WARNING line, exact tasks, spawn preservation with missing-runner alternatives. It also notes that native claims stay exact. |
| `hosts/opencode/README.md` | The same for `--runner opencode`, plus a policy example (allowed target with route, endpoint policy, target cell) and an OpenRouter inventory example. Rules: author is never the gateway, digest recipe, `routeEnforcement`, omission, self-hosted identity, `runner.opencode.pure`. |
| `hosts/claude-code/README.md` (new) | The plugin's README: workflow `args.executionProfile` + `claimKey` example, model inventory, the Sol→Sonnet example, ultra without `allowLossyEffort`, the preview stop rule, exact tasks, spawn preservation and alternatives, the remote loop env. |
| `hosts/{codex,opencode,claude-code}/skills/import/SKILL.md` | A section 3 bullet: import keeps the provider request whatever the host, model or mode. Nested OpenRouter selectors are kept whole. Translation happens only later in `pull-equivalent`, and spawn and mixed preserve the request. Eligibility depends on the worker's inventory, never the session model. A section 5 "Unavailable runners" paragraph reports `runnerAvailability.unavailable` with alternatives, none applied. |
| `hosts/{codex,opencode,claude-code}/skills/run/SKILL.md` | A new "1c. Provider profile equivalence" section: off by default; turn it on only on request; attaching changes nothing. It covers spawn preservation, pull substitution (whole-policy `configure`, before the import, `substitutionWarnings`), execution profiles and model inventory (never from the session model, never widening `allowedTargets`), exact tasks, and ineligible work. A new monitor item, `runnerUnavailable`, lists the missing-runner alternatives: install and `refreshRunners`, relabel and re-import, or pull with a profile. The Claude edition names the workflow args, and its 1a gains the profile paragraph. |
| `hosts/codex/skills/work/SKILL.md` | Native claims carry no profile and stay exact; for translated work, offer the profiled shell loop. |
| `hosts/claude-code/skills/work/SKILL.md` | New "2a. Taking other runners' tasks": the args with `executionProfile` and `claimKey`, the warning line, the stop rule, exact tasks, spawn. |
| `hosts/{codex,opencode,claude-code}/skills/review/SKILL.md` | A Judge bullet: `profileWarning`/`profileResolution` mark a translated binding, which is not a defect. Name the requested and effective profiles. |

The Codex and OpenCode skill blocks are byte-identical after the host substitutions. The OpenCode parity test
(`test/host/opencode-host.test.ts`) therefore passes without changing a pinned hash. The Codex/OpenCode model-name
bans hold, since those editions name no Claude model ID.

`hosts/opencode/skills/work/SKILL.md` was in the declared scope but was not created. The OpenCode host deliberately
has no work skill (`opencode-host.test.ts` pins the skill list to `import`, `review`, `run`). Its pull workers are the
shared work loop, which its run skill and README document.

## Tests (test/provider-profile-equivalence/task-4.3)

- **`examples.test.ts`** reads every `<!-- example: id -->` block from the guide and the three host READMEs. Nothing
  is copied into the test, and a further test pins the set of ids so that an untested example fails.
  - **Validators.** Each policy passes `profileEquivalenceConfigSchema`, and the file and configure forms have the
    same digest. Each profile passes `parseProfileField`. The documented OpenRouter digest equals
    `endpointPolicyDigestOf` of the documented endpoint policy. The exact-label issue imports through `mapIssues` as
    `profilePolicy: exact` with its selectors and labels, and the `excat` typo throws. The default policy is off.
  - **Real daemon, file policy.** The guide's preview body gives a `negotiated` claim with verdict `claim`. T1 is
    translated by `coding-v1.complex.codex` to `gpt-6.2-astra`, the exact-policy task is `exact-policy`, and
    `workByKind.codex` stays 0. The guide's claim body, with its placeholders filled from the preview, goes 202 → 200
    as codex/gpt-6.2-astra/medium with a `pw-` warning. That warning is in `status.substitutionWarnings`, and the
    task's selection is still `claude-code`.
  - **Real daemon, configure body.** Before `PUT /v1/config` with the guide's body, the preview is `off`/`exact`/
    `negotiationUnavailable`. After it, the source is `argument` and the claim is `negotiated`, and the launch parked
    earlier is `legacyLaunch`, as the guide says.
  - **Real daemon, OpenCode policy and profile.** A Sonnet/high task is offered as
    `openrouter/deepseek/deepseek-v4.1-flash-1017` at high. With a wrong digest the preview's `incompatible` names
    `but the run's is <documented digest>`, which proves the documented recovery recipe.
  - **Spawn and mixed.** Spawn and mixed previews of the guide's body are `exact`/`negotiationUnavailable`, with
    nothing eligible. The documented refresh route answers the operator token with `{ ok: true, mode: "spawn" }`.
  - **Host README examples.** The Codex README profile takes the Claude task as `gpt-6.2-astra`. The Claude README
    `workflow-args` profile takes a Codex `gpt-6.2-sol`/high task as `claude-sonnet-5-5`/high and refuses a Codex
    ultra task as `lossy-effort-disallowed`. The OpenCode README policy and profile equal the guide's. The workflow
    `claimKey` meets work.js's 16 to 240 character rule.
- **`host-docs.test.ts`** checks that each of the three hosts' import and run skills, the three host READMEs, the root
  README and the guide contain all five topics: pull substitution, spawn preservation, missing-runner alternatives
  ("none is applied"), `profile-policy:exact`, and inventory/execution profile. It also checks the per-surface details
  (off by default, operator-only profile, `legacyLaunch`, `refreshRunners`, the loop flags, the OpenCode inventory
  rules, the Claude workflow args), the work-skill statements, and the review-skill provenance bullet.

## Commands and results

- `npx vitest run test/provider-profile-equivalence/task-4.3/`: 2 files, 33 passed.
- `npx vitest run test/host/codex-host.test.ts test/host/opencode-host.test.ts test/host/package.test.ts test/host/exact-profile-policy.test.ts test/host/smoke.test.ts test/host/unmetered-skill.test.ts test/host/claude-profile-negotiation.test.ts test/host/work-loop.test.ts`:
  8 files, 169 passed, 6 skipped (the opt-in real-CLI checks). Before `npm run build`, the package launcher test
  failed once because `dist/` did not exist yet; it passed after the build.
- `openspec validate provider-profile-equivalence --strict`: valid (no spec delta changed).
- Full check `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`: exit 0 on the tree rebased onto 962b052: 195 files passed, 10 skipped; 2647 tests passed, 27 skipped (one run, no retries; an earlier run on base 78e4219 was also exit 0, 2475 passed).

## Limitations

- No live model, OpenRouter or paid call was made, and equivalence was not enabled on the active run. All daemons
  were test slices.
- The daemon reports no endpoint-policy digest in `config`. The documented ways to obtain it are the guide's
  pre-computed digest for its example policy and the preview's `incompatible` detail. Both are tested.
- The shared work loop (`hosts/codex/bin/work.mjs`) does not call `openCodeRouteForClaim` or `verifyOpenCodeRoute`. A negotiated OpenCode binding there runs the bound model without the endpoint-policy route, so the provider allowlist, `require_parameters`, the pinned base URL and the variant options are not enforced. The OpenCode README and the guide state this as a known limitation. Wiring it is a code change outside this task’s scope (task 4.4 provided the functions; 6.x/a follow-up should connect them).
- The native Codex coordinator (`orchestrator-work` skill) still claims exactly. Its skill says so and points to the
  profiled shell loop. Adding negotiation to native claims would be a code change outside this task.

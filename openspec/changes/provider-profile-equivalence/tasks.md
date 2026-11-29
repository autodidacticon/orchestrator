# Tasks

## 1. Matrix data and pure resolution

- [x] 1.1 Define the versioned policy, source identity, target inventory, rule, warning, and resolution-result types, separating model author, serving provider, endpoint policy, and deployment identity; verify fixtures reject ambiguous cells, duplicate aliases/rules, unsupported controls, and malformed runner/route pairs.
- [x] 1.2 Implement the coding-v1 role/effort matrix, including the twelve sourced open-weight candidates and explicit alias registry; verify every role and effort class, explicit candidate selection, reverse mapping to Claude/Codex, same-author version preservation, GPT-OSS family-change rules, upward/downward remaps, and ultra loss. Record evidence dates and weight references; document that role placement is a policy inference.
- [x] 1.3 Implement a pure mode-aware resolver that preserves spawn/mixed profiles and maps alternate pull profiles including runner pins; verify complete source requests are captured before legacy effort fallbacks and missing defaults remain unresolved.
- [x] 1.4 Extend OpenCode model syntax to nested safe model segments consistently across graph/import, file/CLI/MCP/HTTP configuration, inventory, and pricing keys; verify valid OpenRouter IDs, unchanged Claude/Codex rules, and rejection of empty/traversal segments, inline hash variants, whitespace, and shell syntax.

## 2. Configuration, import, and operator preview

- [x] 2.1 Add runner.profileEquivalence to file configuration, durable overrides, HTTP, MCP start/configure, and CLI JSON settings; verify atomic replacement, null clearing, source/digest reporting, and restart persistence without changing default-off behavior.
- [x] 2.2 Add profilePolicy:exact validation and profile-policy:exact import handling; verify valid labels preserve all source selectors, invalid policy labels fail without replacing the graph, and an exact task cannot be translated. Document the escape hatch in import skills.
- [x] 2.3 Implement authenticated claims preview and worker-specific eligibility/verdicts with the same resolver used by claims; verify it allocates no secrets, launches, leases, attempts, or reservations and does not alter legacy workByKind counts. Document response examples and overlapping per-worker counts.
- [x] 2.4 Add bounded, non-executing spawn-runner availability diagnostics and alternative profiles; verify a missing executable holds without attempts, an unknown custom command/login is not falsely missing, refresh works, and no alternative is applied automatically. Document spawn and mixed behavior.
- [x] 2.5 Validate explicit OpenRouter endpoint allowlists, parameter enforcement, bounded same-model fallback, and local deployment policies; verify author authorization cannot authorize a whole gateway, unsupported adapters are ineligible, local-only constraints prohibit cloud fallback, and catalog refresh is an explicit versioned operation rather than a claim-time dependency.

## 3. Durable negotiated binding

- [x] 3.1 Add executionProfile/claimKey protocol validation and a durable pending-binding record to launch documents; verify disallowed targets, wrong access, stale graph/policy revisions, and invalid identities fail before reservation, across SQLite and the journaled store.
- [x] 3.2 Implement exclusive reservation and claim idempotency with credential/key/profile binding; verify two providers racing for one launch produce a single winner, changed profile retries return 409, and a legacy-shaped request cannot retrieve a negotiated token using workerId alone. Reconcile this with M6's worker-claim-key proposal before landing overlapping changes.
- [x] 3.3 Rebuild all target-specific briefs, MCP/environment, sandbox/permission, commit-policy, and response artifacts before success; verify no stale provider block or source credential remains and pending responses carry no executable secrets.
- [x] 3.4 Implement binding completion, bounded preparation retries, reservation expiry, and crash recovery; verify injected crashes before/after intent, artifact writes, completion, and response delivery never duplicate execution or consume a model attempt before handover. Document the new state transitions.
- [x] 3.5 Guard mode changes during pending bindings and prohibit live/historical retargeting; verify pull-to-spawn/mixed races, unchanged bound profiles after updates, legacy parked-launch migration, and normal release/retry semantics.
- [x] 3.6 Validate local/remote policy compatibility and preserve scope/capacity/dependency accounting; verify incompatible remote commit/push policies are refused and a successful binding retains branch, base, task, scope reservation, and attempt.
- [x] 3.7 Add negotiated effort omission with an exact rule plus loss policy, preserving requested effort and reporting effective null/unadjustable in provenance; verify final launch/claim effort is absent, defaults cannot reintroduce it, old clients remain ineligible, and spawn/mixed and graph effort enums retain their contracts.

## 4. Worker and session integration

- [x] 4.1 Update the Codex/OpenCode local work loop to supply its configured execution profile, preserve its claim key, handle 202 with bounded backoff, and read worker-specific verdicts; verify it discovers source tasks naming another runner and prints a single warning before executing the returned target profile.
- [x] 4.2 Update the Claude workflow and remote worker loop with the same protocol and warning/stop behavior; verify the worker's actual execution profile is used rather than the claimer or operator chat model, and legacy daemon/client compatibility remains intact.
- [x] 4.3 Update all host import/run skills and host READMEs with pull substitution, spawn preservation, missing-runner alternatives, exact-task policy, and model-inventory setup; verify host contract tests and runnable documented request examples.
- [x] 4.4 Carry the selected OpenCode model, actual variant/options, and endpoint policy through the installed adapter; verify captured outgoing requests enforce routing and required parameters, omission sends no variant or effort setting, and required tools/context/modalities and reasoning continuation are supported. Document direct API versus OpenCode model IDs and self-hosted inventory setup.

## 5. Provenance and accounting

- [x] 5.1 Persist optional profileResolution metadata and the final binding event, including serving route, endpoint/adapter digests, known deployment identity, and effort action; expose it in claim, brief, status, and review output. Verify warnings distinguish remapped and unadjustable effort, retries reuse one identity, updates do not rewrite bindings, and old rows still load.
- [x] 5.2 Account for usage using the final model and serving route; verify explicit harness/API ID normalization, actual gateway cost, conflicting model/backend reports, unknown self-hosted costs, unmetered launches, and existing budget behavior. Never infer free service or first-party prices from model authorship.

## 6. Integrated verification

- [x] 6.1 Run a scripted end-to-end graph across matching pull, alternate pull, unavailable spawn, mixed, exact-task, and missing-mapping cases; verify every acceptance scenario in the three delta specs and every P1 adversarial-review counterexample has executable evidence.
- [x] 6.2 Run npm run build, npm run typecheck, npm test without retries, and the required Postgres suites where configured; verify legacy exact execution and remote workflows remain green without live model credentials.
- [x] 6.3 Validate this change strictly, then archive pending changes in a temporary copy and validate the resulting specs strictly; verify there are no missing scenarios, overlapping incompatible deltas, or requirement-length failures.
- [x] 6.4 Provide an opt-in matrix evaluation recipe using representative tasks, recording success, cost, latency, model IDs, and matrix revision; verify its dry run creates a reproducible plan without provider calls. Keep policy off until the owner elects to enable it; live evaluations are optional and their absence must be stated.
- [x] 6.5 Add offline catalog and gateway/adapter contract fixtures covering all twelve cells, partial ladders, absent/null effort metadata, no-effort models, ignored parameters, route exhaustion, local checkpoint/quantization changes, and forbidden cloud fallback. Evaluate each deployment/route separately before treating role candidates as calibrated replacements.

## 7. Review v1 repairs

Review v1 at `2f529ed` was rejected. The green results recorded for tasks 6.1 to 6.3 at that time are historical: they predate these repairs, and the v1 manifest counted task-4.4 helper fixtures as proof of worker execution. Current results are in evidence/task-7.4.md and docs/profile-equivalence-validation.md.

- [x] 7.1 Enforce bound OpenCode routes in local and remote workers (#240); integrated at 338182e.
- [x] 7.2 Preserve negotiated claim recovery across policy changes (#241); integrated at caa1884.
- [x] 7.3 Diagnose and fix 12 real-worker acceptance test failures (#242); fix ddbe28b, integrated at ce2831b.
- [x] 7.4 Close the route-command bypasses with a closed grammar, gate the acceptance runner on the whole Vitest run, add spec scenarios and real worker-path evidence for route enforcement and recovery, and validate the repaired milestone (#243).

## Workflow follow-up

- Workers use the issue scopes recorded in execution-scopes.json and write task-specific evidence. The coordinator updates this checklist from integrated work; task 6.3 reconciles it before final validation. The task 3.1 launch already in progress may finish its existing checklist entry.
- Request a scope extension before editing outside the issue's declared paths; retain genuine shared-file conflicts.

- Review the matrix and adversarial evidence before enabling pull-equivalent for a real run.
- Archive after implementation and the repository's review requirements are satisfied.

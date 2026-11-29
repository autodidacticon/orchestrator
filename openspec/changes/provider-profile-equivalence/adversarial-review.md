# Adversarial Review

Reviewed on 2026-11-28 against the repository's selection, claim, preparation, and worker-discovery contracts. This is a design review; no implementation or cross-provider benchmark has been executed.

## Verdict

The owner's mode-dependent policy is reasonable, but a warning plus three substituted strings is insufficient. Keep the policy, and implement substitution as a negotiated pull execution binding. Spawn must remain exact; missing-runner alternatives require an explicit operator choice. Enable the new path only after concurrency, crash, credential, and old-client cases pass.

## Findings and Disposition

| Priority | Counterexample | Failure without a safeguard | Required design response |
| --- | --- | --- | --- |
| P1 | An issue names Claude, while a Codex pull loop sees zero Codex claimables. | The worker exits without discovering translatable work. | Worker-specific preview/verdict and matching claim eligibility; leave legacy counts unchanged. |
| P1 | Two alternate sessions claim the same task while each chooses a target. | Both can execute or disagree about the stored profile. | One durable reservation, transactionally rechecked policy/mode, and one final binding. |
| P1 | The daemon crashes after rewriting the brief but before recording the target. | Recovery launches or reports with inconsistent runner metadata. | Durable intent and completion records, idempotent artifact regeneration, and no secret-bearing success before completion. |
| P1 | A Claude task maps to sandboxed Codex but keeps Claude's agent-commit policy. | The worker cannot commit, or permissions are widened to make it work. | Rebuild sandbox, commit policy, MCP/environment, and claim blocks from the authorized target configuration; refuse incompatible targets. |
| P1 | Another caller repeats the public workerId of a negotiated claim. | The old idempotency path can disclose the launch token or replace its profile. | Bind negotiated requests to the authenticated credential and a hashed claim key, including requests through the legacy path. This intersects M6's pending worker-claim-key follow-up. |
| P1 | A pull binding is being prepared when the run changes to mixed/spawn. | Timeout spawning can execute translated work under the original runner. | Reject mode changes while a binding is pending; keep mixed translation unsupported in v1. |
| P1 | `runner:claude-code` was chosen for a required tool or provider restriction. | Translation obeys a label preference while violating the actual hard requirement. | Preserve enforced access/permission constraints and add `profile-policy:exact`; explain that an ordinary runner label is portable only under the enabled pull policy. |
| P1 | A worker advertises an arbitrary provider/model or privileged sandbox. | A claim becomes an unauthorized routing or privilege-escalation mechanism. | Daemon-owned allowed targets and matrix; worker inventory only narrows them; no worker-supplied sandbox or credential copying. |
| P2 | Same-provider `gpt-6-astra` is converted through the role's newer target. | A supposed provider translation silently upgrades model versions. | Exact same-provider identity preservation with registered harness IDs. |
| P2 | GPT-6 Luna is asked for ultra, or an OpenCode model lacks the named variant. | A generic effort table sends an unsupported flag or silently lowers effort. | Intersect runner and model support; explicit lossy policy and visible warning; otherwise leave unavailable. |
| P2 | A CLI is on PATH but cannot authenticate, or a custom wrapper cannot be inspected. | Preflight claims availability it has not established, or falsely blocks working commands. | Separate missing executable from unknown auth/access; bounded non-executing checks and normal runtime failure handling. |
| P2 | A faster candidate maps Opus to a cheaper model without operator policy. | Cost or capability intent changes under the appearance of equivalence. | Named role mapping, exact overrides, auditable matrix digest, effective-model accounting; no price-equivalence claim. |
| P2 | A policy update arrives between preview and a retried claim. | The second answer changes providers under the same launch identity. | Recheck before reservation, persist the policy digest, and return the same binding on retries. |
| P2 | Legacy workers receive 202 or a target-specific response they do not understand. | Retry loops fail or invoke the wrong CLI. | Explicit protocol negotiation and exact-only behavior for old clients. |
| P2 | A task has missing source defaults but the alternate worker has convenient defaults. | Translation bypasses the existing profile-confirmation gate. | Keep missing-source holds; map only a complete confirmed source request. |
| P1 | Every model behind OpenRouter is treated as the same canonical provider. | A gateway credential authorizes unintended models or a cross-author change is misreported as exact. | Separate author, serving provider, and authorized endpoint policy on each inventory entry; select one target explicitly. |
| P1 | The gateway ignores an unsupported parameter or falls back to an unapproved endpoint. | The requested effort, tools, or destination constraint is silently lost. | Require parameter support and a nonempty endpoint allowlist; disable fallback unless explicitly bounded to the same model and approved endpoints; refuse adapters that cannot enforce it. |
| P1 | A local-only Qwen deployment is unreachable and the model also exists on OpenRouter. | The same weights become a pretext for sending the task to a cloud endpoint. | Treat serving route and local-only constraints as part of the binding; fail normally without cloud substitution. |
| P2 | A valid `openrouter/author/model` ID is passed to the current one-slash validator. | Import drops the selector or configuration rejects a usable target. | Add nested safe-segment syntax consistently, retaining strict shell and traversal checks and unchanged Claude/Codex shapes. |
| P2 | A Sonnet medium task selects a DeepSeek cell with only low/high/max. | Medium silently becomes a provider default or an unauthorized higher-cost level. | Require a named remap and loss opt-in even for upward rounding; no nearest-neighbor inference. |
| P2 | Qwen Coder Next receives a high variant, or a worker omits it but reports high anyway. | The CLI rejects execution or the audit trail claims a control the model lacks. | Exact omission rule plus loss policy; negotiated absence of final effort, explicit null/unadjustable provenance, and no inherited reasoning option. |
| P2 | GPT-6.2 Sol moves to GPT-OSS merely because both are OpenAI models. | Same-author preservation is bypassed by an economic family change. | Require an exact family-change rule; a role candidate alone does not authorize it. |
| P2 | A quantized local checkpoint inherits the full-precision gateway's score and controls. | Claimed equivalence survives materially different execution and tool behavior. | Bind deployment identity, quantization, runtime, and controls; evaluate that route independently. |
| P2 | Gateway usage IDs lack the OpenCode prefix, or self-hosted pricing is missing. | Usage is misclassified, charged at source-model rates, or silently counted as free. | Explicit ID normalization and serving-route pricing, actual reported cost when available, unknown costs preserved. |

## Residual Risks

The three reference pairs and twelve open-weight candidates are a starting policy, not proven equivalence. Evaluate representative tasks before treating coding-v1 as a bundled recommendation. Data sent to a different provider follows the explicit allowed-target and endpoint policy; enabling pull substitution is the routing decision, and a warning is its audit trail rather than permission to exceed it. Public catalog and author-weight checks establish identities and advertised controls, not account access, deployment capacity, or equal task success.

The negotiation state machine is the largest implementation cost. A smaller first release could translate a whole run before preparing any launches, but that would not support concurrent alternative pull sessions or safely handle already parked work. It is therefore not the chosen design for the requested behavior.

The current run skills do not execute Codex session subagents as workers. Profile negotiation should support the actual claim client: a headless loop, remote worker, or later in-session worker implementation. It must not assume that the model hosting the operator chat is itself the worker.

## Verification Required Before Enabling

1. Race two worker profiles against one launch and prove a single owner and execution profile.
2. Inject crashes around reservation, artifact write, binding completion, and response delivery; prove no duplicated execution or contradictory brief.
3. Repeat claims with matching and mismatching keys, credentials, and execution-profile digests, including the legacy endpoint shape.
4. Test pull-to-mixed/spawn mode changes during negotiation and after successful binding.
5. Test source and target sandbox, remote access, commit, credential, model/effort support, and exact-task constraints.
6. Test every host's warning display and worker-specific stop rule, then prove old-client behavior unchanged with the feature off.
7. Use fixture-driven matrix checks first; optional live evaluations measure task success, cost, and latency without asserting deterministic identical outputs.
8. Exercise all open-weight effort classes, explicit upward/downward remaps, missing controls, omission protocol support, and layered configuration that would reintroduce a variant.
9. Capture gateway requests and prove endpoint allowlists and parameter enforcement survive adapter translation; test route exhaustion, cross-model fallback rejection, and local-only constraints.
10. Verify nested ID handling across every input surface, same-author family preservation, checkpoint/quantization digests, and route-aware accounting.

## Proposal Validation

The expanded proposal passed `openspec validate provider-profile-equivalence --strict`. In an isolated temporary copy, all five pending M6 changes and the expanded proposal archived successfully; strict validation then passed all 21 capabilities. All twelve matrix IDs, weight-repository references, tool declarations, and effort classes matched the public catalog snapshot fetched on 2026-11-28. Seven planning documents passed whitespace checks. These checks validate artifacts, catalog transcription, and delta compatibility, not account access, unimplemented runtime behavior, or model quality. No live model evaluation was performed.

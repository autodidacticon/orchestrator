# Proposal

## Why

Issues can name a model and effort from one provider while the operator runs workers from another. Today `model:claude-sonnet-5-5` passes the Codex model-shape check and can reach the wrong CLI unchanged; a `provider/model` selector can instead disappear into the run default. Neither preserves the issue author's requested worker profile reliably.

## What Changes

- Add an opt-in, versioned equivalency matrix for model roles and effort. Extend the Opus/Astra, Sonnet/Sol, and Haiku/Luna rows with 12 open-weight candidates from DeepSeek, Kimi, GLM, MiniMax, Qwen, Mistral, OpenAI GPT-OSS, and NVIDIA Nemotron, served through OpenCode/OpenRouter or explicitly configured self-hosted endpoints. These are configurable workload-policy choices, not measured claims of equal quality, cost, or reasoning tokens.
- In pull mode, translate the requested runner, model, and effort to an alternate claiming session's execution profile, including an explicit issue runner. Emit a visible warning naming the original and effective profiles. Treat OpenCode as a harness that can use several providers.
- In spawn mode, preserve the issue's profile. If its runner is known to be unavailable, hold it without spending an attempt, warn, and propose concrete alternatives for the operator to choose. Mixed mode keeps these exact-selection semantics in the first version.
- Keep issue labels and graph payloads unchanged. Use one resolver for preview and claim negotiation; finalize an alternate pull profile atomically with its first successful claim, before its worker receives executable artifacts. Attaching a session never rewrites the daemon's global runner setting.
- Preserve same-provider model versions. Translate known cross-provider models through named roles, and map effort separately using explicit per-model support. Hold unresolved or lossy mappings instead of silently substituting a default or spending a failed attempt.
- Distinguish model author, serving provider, and inference endpoint policy. Support nested OpenCode model IDs such as `openrouter/deepseek/deepseek-v4.1-flash-1017`. Require a selected target, verified tools/effort support, and enforced gateway routing constraints; an OpenRouter account is not authorization for every model or endpoint.
- Record exact, remapped, and unadjustable effort separately. Models without an effort control require an exact omission rule plus explicit lossy policy; never emit a fake reasoning variant. Public catalog metadata is dated evidence, not a live dependency or proof of account access.
- Record the original request, resolved profile, mapping rule, matrix digest, and any loss of effort. Show them in status, briefs, claims, events, and milestone review evidence. Account for usage using the resolved model. Bind repeated negotiated claims to the same worker credential and claim key.
- Expose matrix policy through configuration and operator tools. Existing runs keep today's behavior with the feature off; legacy parked launches and already claimed launches are never retargeted in place.

## Capabilities

### New Capabilities

None. This extends the existing model-selection boundary.

### Modified Capabilities

- `model-selection`: Optional provider-aware resolution, open-weight role/effort cells, nested OpenCode IDs, route constraints, unresolved-profile holds, configuration surfaces, and requested versus bound profile provenance.
- `pull-runner`: Worker execution profiles, atomic claim binding, idempotent negotiation, rebuilding runner-specific artifacts including gateway policy and optional effort transport, and worker-specific availability so alternate workers find eligible tasks.
- `graph-import`: An exact-profile issue label that opts a task out of pull translation, plus nested OpenCode model selectors, while preserving the original request.

## Impact

Expected implementation touches `src/runner/selection.ts`, a new pure equivalence resolver and bundled policy data, `src/config.ts`, `src/runs/resolve.ts`, graph/import selector diagnostics, `src/loop/orchestrator.ts`, admission and preparation, launch records, briefs, claims, review/status output, operator CLI/MCP schemas, and the three host skills. The graph and tracker keep their original selectors. No new runner, provider SDK, live model-discovery dependency, or database table is required.

This proposal does not implement the feature, alter the active M6 run, or accept its follow-up proposals. Translated workers use the target runner's existing authorized sandbox, commit policy, permissions, and credentials. The design contains the initial matrix, mode rules, claim protocol, and acceptance examples; adversarial-review.md records failure cases and the resulting safeguards.

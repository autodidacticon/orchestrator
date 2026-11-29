# Design

## Context

See proposal.md for the problem. `selectorsOf` in `src/import/mapping.ts` extracts `runner:`, `model:`, and `effort:` labels. `selectionOf` in `src/loop/orchestrator.ts` checks syntax and runner-wide effort sets; it has no provider identity or model role. Claude Code and Codex accept the same model-name syntax.

Pull launches currently have their runner, model, effort, commit policy, worktree, and brief fixed before a worker claims them. Claims filter by that stored runner. The Codex/OpenCode loop, Claude workflow, and remote worker loop also use `workByKind` to decide whether work exists. Changing only the model string would leave dispatch, claims, briefs, commit policy, and accounting inconsistent.

The OpenCode model validator currently allows exactly one slash, which rejects OpenRouter's `openrouter/author/model` selectors. OpenCode command composition already permits an omitted variant, but current selection requires an effort. Negotiated bindings must represent that omission deliberately instead of feeding an unsupported variant to a non-thinking model.

The owner selected this policy on 2026-11-28: translate all three selectors for an alternate pull session, with a warning; preserve them in spawn mode, warning and proposing alternatives if the runner is unavailable.

## Goals / Non-Goals

**Goals:** Preserve the issue's workload intent across an alternate pull execution environment, keep the original request auditable, and make warning-only substitution safe under retries, crashes, and concurrent sessions.

**Non-Goals:** Equal benchmark scores, prices, token budgets, or outputs; automatic installation or authentication of runners; arbitrary provider discovery; changing the operator chat's model; reassigning a live launch; translating in mixed mode in version one; parsing prose for model instructions; modifying the active M6 run.

## Decisions

### 1. Execution mode controls substitution

| Mode and condition | Behavior | User-visible result |
| --- | --- | --- |
| Pull, matching worker profile | Preserve the requested profile | Normal claim; original and effective profiles recorded |
| Pull, alternate worker profile, complete mapping | Translate runner, model, and effort, including an explicit issue runner | Warning with both profiles, rule ID, and any allowed loss of effort |
| Pull, unknown mapping, unsupported effort, or incompatible execution environment | Do not grant this worker the task; leave it available to compatible workers | Named reason and concrete configuration alternatives |
| Spawn, requested runner available | Keep the issue's requested runner/model/effort | Normal spawn; changing the operator's provider has no effect |
| Spawn, requested runner known unavailable | Hold before launch; do not spend an attempt | Warning and mapped alternatives; operator chooses a change |
| Mixed | Preserve exact selections on both claim and spawn paths | Warning that alternate-provider translation requires pull mode |

Existing kind-specific effort normalization, such as legacy `ultra` to `max`, remains unchanged with this feature off. In spawn mode this proposal does not introduce any new rewriting of issue settings. The existing profile confirmation and runtime error behavior remain applicable.

Mixed mode has both a claimant and a timeout-driven spawn path. Deferring translation there avoids a race in which a translated Codex brief is later spawned by a Claude runner. A future change can extend negotiation after specifying that race explicitly.

### 2. Proposed model equivalency matrix, coding-v1

These rows are routing policy inferred from workload roles, not experimentally established equivalence. Exact IDs are versioned data and configurable per repository. Preserve an explicit model version when the source and destination provider match; the target column is used for cross-provider translation, not a same-provider upgrade.

| Workload role | Anthropic model | OpenAI model through Codex | OpenCode using Anthropic | OpenCode using OpenAI |
| --- | --- | --- | --- | --- |
| Complex reasoning | `claude-opus-5-5` | `gpt-6.2-astra` | `anthropic/claude-opus-5-5` | Configured OpenCode ID for the Astra cell |
| General coding | `claude-sonnet-5-5` | `gpt-6.2-sol` | `anthropic/claude-sonnet-5-5` | Configured OpenCode ID for the Sol cell |
| Economical, focused work | `claude-haiku-5-5` | `gpt-6-luna` | `anthropic/claude-haiku-5-5` | Configured OpenCode ID for the Luna cell |

The OpenCode OpenAI cells require explicit provider/model IDs and supported variants from that worker's configured inventory. Do not manufacture an OpenCode ID from a Codex slug or assume a provider prefix implies credentials. OpenCode's provider identifier and the canonical model provider are separate fields.

Recognize explicit, reviewed aliases rather than model-name substring matching. The initial alias inventory includes the IDs above plus the repository's existing `gpt-6-astra`, `gpt-6-sol`, and Claude `opus`/`sonnet`/`haiku` aliases. `gpt-6.1-sol` may be registered explicitly as general coding. Unknown models, future version suffixes, fine-tunes, and ambiguous aliases require a configured row; do not guess from `pro`, `mini`, `opus`, or a prefix alone. Visual/computer-use models such as Terra need a separate future role or an explicit repository rule.

#### Open-weight candidate cells

The following extends the unpublished coding-v1 draft. Model IDs and reasoning metadata were checked against the [OpenRouter catalog](https://openrouter.ai/api/v1/models) on **2026-11-28**; each model name links to its author's weight repository. Role placement is our proposed workload policy, not a benchmark result or recommendation to replace a stronger model without evaluation. Open weights do not imply free hosted inference or identical licenses.

| Proposed role / reference pair | Open-weight candidate and weights | OpenCode selector through OpenRouter | Effort class |
| --- | --- | --- | --- |
| Complex / Opus–Astra | [Kimi K3.1 Pro](https://huggingface.co/moonshotai/Kimi-K3.1-Pro) | `openrouter/moonshotai/kimi-k3.1-pro` | A |
| Complex / Opus–Astra | [GLM 5.3](https://huggingface.co/zai-org/GLM-5.3) | `openrouter/z-ai/glm-5.3` | A |
| Complex / Opus–Astra | [DeepSeek V4 Pro 0813](https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro-0813) | `openrouter/deepseek/deepseek-v4-pro-0813` | A |
| General coding / Sonnet–Sol | [DeepSeek V4.1 Flash 1017](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017) | `openrouter/deepseek/deepseek-v4.1-flash-1017` | A |
| General coding / Sonnet–Sol | [MiniMax M3.1 Flash](https://huggingface.co/MiniMaxAI/MiniMax-M3.1-Flash) | `openrouter/minimax/minimax-m3.1-flash` | B |
| General coding / Sonnet–Sol | [Qwen3 Coder Next](https://huggingface.co/Qwen/Qwen3-Coder-Next) | `openrouter/qwen/qwen3-coder-next` | E |
| General coding / Sonnet–Sol | [Devstral 2 123B](https://huggingface.co/mistralai/Devstral-2-123B-Instruct-2512) | `openrouter/mistralai/devstral-2512` | E |
| General coding / Sonnet–Sol | [GPT-OSS 120B](https://huggingface.co/openai/gpt-oss-120b) | `openrouter/openai/gpt-oss-120b` | C |
| Economical, focused / Haiku–Luna | [GLM 5.3 Flash](https://huggingface.co/zai-org/GLM-5.3-Flash) | `openrouter/z-ai/glm-5.3-flash` | A |
| Economical, focused / Haiku–Luna | [GPT-OSS 20B](https://huggingface.co/openai/gpt-oss-20b) | `openrouter/openai/gpt-oss-20b` | C |
| Economical, focused / Haiku–Luna | [Qwen3 Coder 30B A3B Instruct](https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct) | `openrouter/qwen/qwen3-coder-30b-a3b-instruct` | E |
| Economical, focused / Haiku–Luna | [Nemotron 3 Super 120B A12B](https://huggingface.co/nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-FP8) | `openrouter/nvidia/nemotron-3-super-120b-a12b` | D |

For direct OpenRouter API use, the model ID is the table selector without the leading `openrouter/`. For OpenCode, keep the full selector. These are catalog identities to verify against the actual worker inventory, not automatically enabled settings. Register canonical author IDs (`moonshotai`, `z-ai`, `deepseek`, `minimax`, `qwen`, `mistralai`, `openai`, `nvidia`) explicitly; the gateway `openrouter` is never the model author.

Select one target cell per role and execution route in the run policy, or provide an exact rule. A table row is a candidate, not an ordered fallback list. Multiple enabled candidates without an explicit selection are ambiguous and cannot claim. Thus a Sonnet task can map to a configured MiniMax cell, while a Codex task cannot silently become GPT-OSS merely because both were authored by OpenAI: that same-author family change needs an exact rule. Source OpenCode models also map back to the role's Claude/Codex cells when authorized.

For self-hosting, register the worker's real OpenCode provider/model ID, checkpoint revision, quantization, serving runtime, endpoint-policy ID, tool support, and effective context/effort limits. The upstream weight repository is evidence of identity, not an executable OpenCode ID. Do not inherit OpenRouter's effort controls for vLLM, Ollama, or another local server. Changing checkpoint or quantization requires a distinct inventory digest and evaluation; there is no claim that the large cells fit a workstation. Local-only execution constraints prohibit a cloud route even for the same weights.

Do not add an unverified closed hosted variant merely because its family has open weights. Mutable `latest`, `openrouter/auto`, and model-fallback lists are not target identities. `:free` and other routing variants require separately registered cells; do not silently append them. A newly released model or catalog change requires a reviewed policy revision after coding-v1 is published.

### 3. Effort is a separate, model-aware mapping

| Requested effort | Claude 5.5 cells | Codex Astra / Sol cells | Codex Luna cell | OpenCode cells |
| --- | --- | --- | --- | --- |
| `low` | `low` | `low` | `low` | Declared `low` variant |
| `medium` | `medium` | `medium` | `medium` | Declared `medium` variant |
| `high` | `high` | `high` | `high` | Declared `high` variant |
| `xhigh` | `xhigh` | `xhigh` | `xhigh` | Declared `xhigh` variant |
| `max` | `max` | `max` | `max` | Declared `max` variant |
| `ultra` | `max`, lossy | `ultra` | `max`, lossy | `max`, lossy, only if declared |

Matching level names preserve the requested relative effort category. They do not imply equal thinking time or quality. A target must satisfy both its runner's accepted levels and its declared model/variant support. The initial OpenCode runner does not accept `ultra`, even if a provider behind it does.

`allowLossyEffort` defaults to false. An `ultra` request therefore cannot silently become `max`; it stays unavailable to that target until the operator explicitly enables the loss or supplies another mapping. Enabling the policy is enough; each translated launch warns but does not ask for approval again. A missing effort uses the already-confirmed source profile's effort; a missing model uses its confirmed source default. Existing missing-default holds remain in place.

#### Open-weight effort matrix

Classes summarize the gateway's reported controls, intersected at claim time with the selected endpoint and worker's declared OpenCode variants. They do not assert that the author API or a local runtime exposes the same controls.

| Class | Reported adjustable levels used here | Preserve directly | Explicit remap candidates; never automatic |
| --- | --- | --- | --- |
| A: Kimi, GLM 5.3, DeepSeek rows | `low`, `high`, `max` | Those three levels | `medium → high`, `xhigh → max`, `ultra → max` |
| B: MiniMax M3.1 Flash | `low`, `medium`, `high`, `xhigh`, `max` | All five | `ultra → max` |
| C: GPT-OSS | `low`, `medium`, `high` | Those three levels | `xhigh`, `max`, or `ultra → high` |
| D: Nemotron 3 Super | `low`, `medium` | Those two levels | `high`, `xhigh`, `max`, or `ultra → medium` |
| E: Qwen Coder / Devstral rows | No adjustable reasoning level advertised | None | Omit effort only under a model-specific exact rule |

Every non-identity remap above requires an explicit rule and `allowLossyEffort: true`, including upward rounding, which can increase time or cost. This flag permits a named rule; it does not invent one. The existing bundled ultra-to-max rule is also subject to the flag. Never map `low` to reasoning-off. Catalog `none` is a reasoning toggle, not a replacement for a requested level or a new graph effort value. A missing supported-efforts field means no advertised selector; a null field is gateway-wide acceptance, not proof of native per-level behavior. Require an explicit adapter mapping before treating a toggle or token budget as an effort level.

For class E, default behavior is an unsupported-effort hold. An operator may configure a specific source-profile → target rule with `effortAction: omit` and enable loss. Only a negotiated OpenCode binding may then omit the launch/claim's final `effort`; its provenance carries `effective.effort: null`, `effortControl: unadjustable`, and the original requested level. Show “requested high; target has no adjustable effort,” not “running at high.” Emit no `--variant`, `#variant`, or reasoning-effort parameter, and verify layered OpenCode configuration cannot reinstate one. This is not a missing-source-default bypass or a new null task selector. Claude/Codex, spawn/mixed, and legacy claims keep their existing effort contracts. Clients must negotiate omission support or remain ineligible for such bindings.

For controlled efforts, persist the actual variant and translated request-options digest. Verify the installed OpenCode adapter honors it; a named variant alone is insufficient. Preserve reasoning/tool-call continuation data required by the provider through the existing OpenCode adapter; do not strip it in orchestration. Tool calling and the task's required context/modalities remain eligibility gates independent of role and effort.

### 4. Versioned policy and worker execution profiles

Proposed run configuration:

```yaml
runner:
  profileEquivalence:
    mode: pull-equivalent      # off by default
    matrix: coding-v1
    allowLossyEffort: false
    allowedTargets:
      - { runner: claude-code, provider: anthropic }
      - { runner: codex, provider: openai }
      # OpenCode routes also require servingProvider and endpointPolicy.
      # - { runner: opencode, provider: deepseek,
      #     servingProvider: openrouter, endpointPolicy: team-openrouter }
    endpointPolicies: []      # named authorized gateway/local route constraints
    aliases: []               # explicit source identity/role additions
    targets: []               # select a named role/author/runner/route cell
    rules: []                 # exact source-profile -> target-profile rules
```

Expose this object as `profileEquivalence` on MCP start/configure and the configuration HTTP route, and under `runner.profileEquivalence` in the file. CLI JSON-object settings reach the same validator. Overrides replace the complete policy object atomically; null restores the lower layer. Resolve and persist its contents and digest, not a mutable path to a matrix file. A new release must not silently change the content behind `coding-v1`.

A modern pull worker supplies `executionProfile` with protocol version, target runner, canonical provider, configured model inventory/variants, and a stable digest. This describes the executable worker environment, not the model of the coordinating assistant or cheap claimer. The existing `runner` filter remains; the target must be within that filter and the run's `allowedTargets`. An operator configures profiles for reusable worker loops. Host skills can derive the harness from their host but must not infer a worker model or its supported efforts from the conversational model.

For OpenCode inventory entries, separate canonical author, serving provider/configuration key, exact model ID, endpoint-policy ID and digest, model revision, capability evidence date, and adapter/options digest. A worker may inventory several authors behind OpenRouter; each candidate is authorized separately. Pin the selected entry in the successful binding. Catalog refresh is an explicit operator activity whose output becomes versioned configuration; neither preview nor claim needs a live discovery call.

An `endpointPolicies` entry names authorized destination configuration, not arbitrary worker-supplied request JSON: a unique ID, route kind, serving-provider configuration reference, authorized endpoint IDs or local base URL, fallback policy, required controls, and applicable existing access/data constraints. Validate references and persist a digest with the matrix policy. For OpenRouter, enforce a nonempty allowed endpoint/provider set with `provider.only` and `require_parameters: true`; disable provider fallbacks by default. An explicit policy may allow fallback only within that set, for the same bound model and required controls. Carry through existing region/data-handling restrictions without weakening them. For self-hosting, pin an authorized base URL and deployment identity; never substitute a public gateway when it is unreachable. Bind routing constraints, not one particular backend: record the actual returned backend when available. If the installed OpenCode adapter cannot enforce the policy, that route is ineligible.

Accept safe nested OpenCode IDs by splitting the first slash into provider and model; the model may contain more nonempty safe-name segments. Keep each segment's existing alphanumeric/dot/colon/underscore/hyphen rules, reject traversal segments, whitespace, shell metacharacters, and inline `#variant`, and keep Claude/Codex shapes unchanged. Apply this additive syntax consistently to graph/import, file/CLI/MCP/HTTP configuration, inventory, and price keys even when equivalence is off. Effort remains a separate selector. Do not concatenate an untrusted catalog value into a shell command.

The matrix and daemon policy, not a worker's arbitrary request, select the target model and effort. Worker inventories can narrow eligibility, never expand allowed targets, tools, sandbox, network access, credentials, or cost budgets. Duplicate aliases, duplicate exact rules, missing target metadata, unsupported runner shapes, and incompatible target/provider pairs fail configuration validation without a partial update.

### 5. Resolution order and compatibility

1. Capture the issue/graph's original selectors before applying any destination-kind fallback. Identify the source provider/model through the registry; when runner is absent, use its explicitly registered canonical source runner. Missing fields use confirmed source defaults; contradictory runner/provider metadata is unresolved. Keep labels and graph payloads byte-for-byte unchanged. In particular, a Codex ultra request must not first become max through the run's Claude default.
2. With the feature off, or in spawn/mixed mode, use existing selection behavior. Spawn availability diagnostics are additive and never substitute a profile.
3. For a modern pull request, validate its authenticated worker identity, execution profile, runner filter, access mode, and allowed target. Resolve the source model's canonical provider and role through the alias registry.
4. Prefer an exact configured source-profile/target rule. Otherwise preserve the model on the same canonical author, adapting only an explicitly registered harness-specific ID; across authors, select the explicitly chosen role cell for the worker's route. A shared OpenRouter gateway does not make two different authors the same provider. Map effort using the explicit per-model table, with exact omission rules handled only by supporting negotiated clients.
5. Reject an ambiguous or missing cell, undeclared target variant, disallowed loss, or unsupported execution policy for this worker. Never fall back to the run's unrelated default. Other compatible workers can still take the task.
6. Return the original/effective profile, policy digest, rule ID, and warning. Use the same pure resolver for preview and the claim's transactional recheck.

Legacy workers that send no execution profile keep exact-runner claim behavior and cannot take a translated claim. Tasks with insufficient source configuration retain existing profile holds; an alternate worker cannot accidentally bypass them. A malformed or ignored import label remains a diagnostic, not an invitation to reconstruct a selector from prose.

### 6. Bind once at the first successful claim

Reject the shortcut of rewriting a graph at import or mutating global `runnerKind` when another session attaches. Neither can serve concurrent worker providers, and both erase the issue's intent.

For a newly prepared, unclaimed pull launch, the stored source profile and source brief are provisional for negotiation. A negotiated claim has two durable steps:

1. In one store transaction, recheck the launch is claimable and unowned, the run is still pull, and the graph/policy revisions match the preview. Reserve a binding with the worker identity, hashed claim key, execution-profile digest, source/effective profiles, target policy snapshot, and warning. Pending bindings are excluded from other claims and from the spawn fallback.
2. Rebuild all runner-dependent artifacts in the existing workspace: brief JSON/Markdown, MCP config and runner environment, sandbox/commit-policy fields, and local or remote claim response. Record completion durably, then transition to live and start the lease. Only then return a successful claim with its launch token. If preparation is still pending, return 202 with a retry receipt, never executable secrets.

Preserve launch ID, branch, base SHA, dependency closure, scope reservation, and attempt. Do not run another model to negotiate. Existing preparation retries bound artifact failures; a binding timeout or failed negotiation releases its reservation without consuming a model attempt or destroying work. Recovery resumes or rolls back a recorded pending binding before serving another claim. Artifact writes are idempotent, temporary files are renamed atomically, and a live row references only the completed artifact revision.

After the first successful claim, runner/model/effort/commit policy and binding provenance are immutable. Repeat requests with the same credential and claim key receive the same binding even if the matrix changed. Reusing that identity with a different execution-profile digest returns 409. A legacy request cannot retrieve a negotiated claim by guessing a worker ID. Require a matching key even when the old idempotency path would otherwise return it.

A released or failed launch follows the existing release/retry semantics. A new launch may resolve afresh. Do not retarget an already live, waiting, submitted, or historically claimed launch in place. Upgraded daemons leave legacy parked launches exact-only; release/reprepare them through the existing path before negotiation. Refuse a mode change while a binding reservation is pending; a mode change after it is live affects only future/unclaimed work.

### 7. Discovery and warnings must reach the actual worker

Add a read-only `POST /v1/claims/preview` and matching operator tool. Inputs are the authenticated worker's runner filter, access, and execution profile; it returns eligible task candidates, translated profiles/warnings, incompatible reasons, and a worker-specific work verdict. It allocates no launch, token, lease, or attempt. Claim performs the same selection again under the store transaction; preview is not a reservation.

Keep `claimableByKind` and `workByKind` backward-compatible for exact legacy selection. Upgraded loops use the worker-specific verdict so a Codex session does not exit when all eligible issues were prepared with a Claude source runner. Candidate counts are per worker and may overlap; they are not additive fleet capacity. A completed eligible claim takes the normal global capacity and scope reservation once.

Emit one durable warning per translated binding and return it in the claim, brief, status, and review evidence. The worker loop prints it before executing the worker. A repeat response can carry the same warning ID without creating another event. A missing mapping is visible in preview/status and does not cause a tight claim/retry loop.

For spawn mode, perform a bounded, non-executing check that the requested runner adapter and configured executable exist. Do not start `claude`, `codex`, or `opencode` just to probe them. A confirmed missing executable holds admission with `runnerUnavailable`; a complex custom command or unverifiable authentication is `unknown`, not incorrectly classified as missing. Runtime login/model errors use normal health reporting and include alternatives, without automatic rerouting. Cache availability briefly and allow an operator refresh after installing a runner.

Warnings include original/effective runner, provider, model, effort, rule, matrix revision, and why substitution occurred. Spawn alternatives are concrete profiles generated from the same matrix and known available runners; applying one requires an explicit operator action. Merely warning is not consent to change spawn settings.

### 8. Provenance, safety, and accounting

Add optional `profileResolution` to launch documents and `launch.profileBound` events: requested selectors, confirmed source profile, effective profile, worker identity (no secret), policy and execution-profile digests, rule, and lossy-effort flags. Retain final `runner`, `model`, and controlled `effort` fields for downstream readers; negotiated omission bindings deliberately leave final effort absent and describe it explicitly in provenance. Include author, serving route, endpoint policy, checkpoint/quantization when known, effort control/action, and adapter/options digest. Events distinguish provisional preparation from the final binding. Old rows without metadata retain their historical meaning.

The target runner's existing authorized sandbox, permission, environment, and commit policy are rebuilt together. A remote launch is eligible only when the target supports its existing remote push/seal contract; never silently turn a remote agent commit into a local daemon commit. Credentials are resolved for the destination runner and are not copied from the source provider. Exact access/permission requirements remain hard constraints; inability to satisfy them leaves the task unavailable to that worker.

Price and usage use the final model ID. A report naming a different model is surfaced as a discrepancy and never priced as the requested source model. Existing unpriced/unmetered accounting and run cost limits stay in force; policy equivalence promises no cost equivalence. The effective profile must be durable before any credential-bearing claim response or worker execution.

Normalize the OpenCode prefix through the explicit catalog identity when matching a gateway usage report (for example, `openrouter/openai/gpt-oss-120b` versus `openai/gpt-oss-120b`). Prefer reported actual gateway cost; otherwise use a known route/model price or mark it unknown. Do not price a third-party GPT-OSS endpoint as the first-party OpenAI service, and do not equate missing self-hosted pricing with zero cost. A backend outside the bound route policy is a constraint violation, even if it serves the correct author/model.

## Adversarial Review

See adversarial-review.md. The review rejects a warning-only string substitution as insufficient: claim routing, execution policy, durable ownership, work discovery, and explicit pin intent must all be handled. The proposed design translates issue runner preferences only on the negotiated pull path and leaves spawn/mixed exact.

## Review v1 repairs

Review v1 at `2f529ed` was rejected, and four repairs answer it.

- **Workers did not enforce bound OpenCode routes.** The acceptance manifest had counted adapter helper fixtures as proof that they did.
  - Repair 7.1: both pull workers build the route from worker-held route material and the inventory, never from daemon digests alone.
  - They verify OpenCode's resolved configuration with the agent's exact environment before the model process starts.
- **A negotiated owner lost its binding when the policy changed.**
  - Repair 7.2: the preview has an additive `recovery` field.
  - Ownership is unchanged: credential, claim key and profile digest.
- **Twelve real-worker tests failed under an inherited environment.**
  - Repair 7.3: work.mjs keeps inherited empty variables.
- **The route-command parser was a denylist.**
  - The 7.1 parser could be bypassed by quoting, escaping and attached flags.
  - Repair 7.4 replaces it with a closed token grammar. It refuses rather than interprets anything outside the default template's vocabulary.
- **The acceptance runner checked only the named tests.**
  - It now also requires the whole Vitest run to be green, and it keeps the report.

The spec deltas gained three requirements for the repaired behaviour, so the manifest traces each one to worker-path tests.

## Risks / Trade-offs

- Role pairs are subjective and become stale → versioned policy, repository overrides, explicit alias inventory, and a small optional evaluation suite before adopting a new revision.
- An explicit runner can encode a hard tool or compliance requirement → preserve enforced access/permission constraints and document that the issue's runner label is a pull preference under the enabled policy; provide an exact task escape hatch `profilePolicy: exact` / `profile-policy:exact` to prohibit translation for that task.
- Claim negotiation adds a crash boundary → durable reservation, bounded artifact preparation, claim-key idempotency, and failure-injection coverage before enabling it.
- Concurrent provider sessions can disagree about intent → daemon-owned policy and transactionally bound winner; no attachment mutates global target selection.
- Spawn availability is only partly observable without side effects → distinguish missing executable from unknown credentials/model access; do not equate PATH presence with successful authentication.
- Older clients do not understand 202 or translated eligibility → protocol opt-in; preserve exact paths for old clients and upgrade all three worker loops before enabling negotiation.
- An open-weight model has different controls across hosts → intersect model, endpoint, and adapter capabilities; explicitly represent omitted effort; reject unverified target controls.
- Gateway routing changes the recipient or drops an option → bind an enforced endpoint allowlist and parameter requirements; reject routes whose adapter cannot carry them.
- Quantized deployments or dated aliases differ from the reviewed cell → record deployment identity and digest; refresh deliberately and evaluate independently.

## Migration Plan

Ship the resolver and data with `mode: off`; verify old snapshots and tests remain valid. Add versioned execution-profile/preview support to all hosts and local/remote worker loops. Enable `pull-equivalent` for a new run only after previewing its matrix against the available worker profiles. Existing parked launches require release/reprepare; live and submitted launches are never migrated.

Rollback by setting mode off after pending bindings settle or are rolled back. Keep prepared live bindings and their metadata so their work can finish. Do not downgrade to a daemon binary that lacks binding recovery while pending reservations exist. Restoring an old policy affects only subsequent claims or newly prepared launches, never an already bound one.

## Evidence and Calibration

Sources inspected on 2026-11-28:

- Repository `src/runner/selection.ts`, `src/loop/orchestrator.ts`, `src/import/mapping.ts`, the pull claims API, and the host/remote worker stop rules establish current behavior.
- The local Codex model cache lists GPT-6.2 Astra/Sol with low through ultra, and GPT-6 Luna with low through max. This is local availability evidence, not a promise for every account.
- [OpenAI model guidance](https://learn.chatgpt.com/docs/models) describes Astra for demanding work, Sol for everyday coding, and Luna for focused work. The proposed role pairing is an inference from that guidance and the Claude families, not a provider-endorsed equivalence.
- [Claude effort guidance](https://platform.claude.com/docs/en/build-with-claude/effort) documents model-specific effort behavior and recommends evaluation rather than assuming equal levels across versions.
- [OpenCode model documentation](https://opencode.ai/docs/models/) makes provider/model availability and variants configuration-specific. Validate actual configured IDs instead of synthesizing them.
- The [OpenRouter model catalog](https://openrouter.ai/api/v1/models) supplied the 12 listed model IDs, weight-repository links, tool declarations, and dated effort metadata. Public listing is not proof of access from this machine; no authenticated inventory or provider execution was performed.
- [OpenRouter reasoning controls](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens) distinguish supported levels, missing controls, and mandatory reasoning. The effort classes above are catalog observations; remap candidates are our explicit policy choices.
- [OpenRouter provider routing](https://openrouter.ai/docs/guides/routing/provider-selection) documents endpoint restrictions and parameter enforcement. [OpenCode gateway configuration](https://opencode.ai/docs/providers/#gateways) documents the full gateway selector and native adapter. The author weight repositories linked in the matrix distinguish these checkpoints from similarly named hosted-only models.

The initial matrix is a proposed baseline for review. Before publishing it as a bundled default, run representative repository tasks across its cells, record pass rate, cost, and latency, and adjust the policy in a new named revision. No benchmark or live provider run was performed for this proposal.

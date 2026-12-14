# Pull Runner Delta

## ADDED Requirements

### Requirement: Negotiated claim execution profile
A negotiated claim SHALL carry a versioned executionProfile identifying its runner, model inventory with authors, serving routes, endpoint-policy digests and controls, supported binding features, and profile digest, plus a secret claimKey. Its selected entry SHALL satisfy runner and access policy, and allowed-target policy for new work. Invalid or disallowed fields SHALL be refused before reservation; one inventory entry SHALL NOT authorize the others.

#### Scenario: Worker cannot widen its allowed targets
- **WHEN** a worker with no existing binding makes a new negotiated claim advertising a provider outside the run's allowed-target policy
- **THEN** the claim is refused, nothing is reserved, and no launch or task state changes

### Requirement: Worker-specific claim preview
`POST /v1/claims/preview` and its operator tool SHALL return eligible tasks, proposed effective profiles, warnings, incompatibility reasons, and a worker-specific work verdict for the supplied executionProfile, runner filter, and access. Preview SHALL use claim's resolver and authorization, allocate no lease or token, and make no reservation. Claim SHALL recheck current revisions and eligibility.

#### Scenario: Preview becomes stale
- **WHEN** a worker previews a task and another worker claims it before the first worker submits its claim
- **THEN** the first worker cannot acquire that launch using its stale preview

### Requirement: Alternate worker discovery
Upgraded worker loops SHALL use the worker-specific work verdict when requesting equivalence. Existing claimableByKind and workByKind SHALL retain their exact-selection meaning for legacy clients. Per-worker eligibility counts SHALL NOT be summed as fleet capacity. A worker SHALL NOT stop merely because no source launch names its runner when translated eligible work exists.

#### Scenario: Codex worker sees Claude task
- **WHEN** every parked task names Claude Code and at least one maps to the Codex worker's profile
- **THEN** that worker's preview reports claimable work and its loop proceeds to claim

### Requirement: Atomic negotiation reservation
Before rebinding artifacts, the daemon SHALL durably reserve an eligible unclaimed pull launch for one worker, recording its authenticated identity, claim-key hash, profile digest, source and effective profiles, policy digest, and target execution settings. Competing claims SHALL NOT reserve it. The transaction SHALL recheck mode, eligibility, graph revision, policy revision, and absence of a prior claim.

#### Scenario: Two providers race
- **WHEN** a Claude worker and a Codex worker concurrently negotiate for the same parked task
- **THEN** at most one reservation and one successful ownership grant occur, with one effective profile

### Requirement: Negotiated artifact preparation
A successful negotiated claim SHALL expose only runner-specific artifacts rebuilt for its effective profile, including briefs, environment/MCP configuration, commit policy, and response blocks. Pending preparation SHALL return 202 with a retry receipt and no executable credentials. Success SHALL follow durable artifact completion; only then SHALL the launch become live and its execution lease begin.

#### Scenario: Claude source becomes Codex
- **WHEN** a local Claude source launch binds to Codex under workspace-write and daemon commit policy
- **THEN** its successful response and briefs consistently name Codex and daemon commits and contain no stale Claude execution block

#### Scenario: Brief preparation still pending
- **WHEN** a worker repeats a negotiated claim while its reserved artifacts are still being prepared
- **THEN** it receives the same pending receipt, no launch token, and no additional model attempt

#### Scenario: OpenRouter policy reaches the executing adapter
- **WHEN** a Claude source binds to a selected OpenCode/OpenRouter model
- **THEN** the brief, claim, and generated settings carry the full model ID, effective effort action, enforced endpoint-policy digest, and target credential reference without source credentials

#### Scenario: Worker cannot represent omitted effort
- **WHEN** a candidate requires an authorized omission rule but the worker protocol lacks omission support
- **THEN** that worker is ineligible and no success response gives it a misleading default effort

### Requirement: Binding recovery and expiry
Pending bindings SHALL be recoverable across daemon crashes and have bounded preparation and reservation lifetimes. Recovery SHALL complete or roll back the recorded binding before another worker can claim it. Rollback SHALL restore claimability without consuming a model attempt, destroying work, or leaving partially translated executable artifacts visible. Repeated artifact failures SHALL use bounded preparation retries.

#### Scenario: Crash before response
- **WHEN** the daemon crashes after recording a binding but before returning a successful claim
- **THEN** recovery resumes that binding or rolls it back, and no second worker can execute the same launch concurrently

#### Scenario: Worker disappears during preparation
- **WHEN** a pending binding exceeds its reservation lifetime without its worker completing the claim
- **THEN** the reservation is rolled back and compatible workers can subsequently claim the task

### Requirement: Negotiated claim idempotency
Repeat access to a negotiated binding SHALL require its authenticated worker identity and claimKey, including through legacy request paths. A matching retry SHALL return the same binding and token without re-resolving the matrix. A changed execution-profile digest SHALL receive 409. A workerId alone SHALL NOT retrieve another worker's negotiated token or replace its profile.

#### Scenario: Impersonation through legacy claim
- **WHEN** another caller repeats a negotiated workerId without its claim key
- **THEN** no launch token is returned and no binding or lease is changed

#### Scenario: Matrix changes between retries
- **WHEN** a claim succeeds, the matrix is updated, and the same worker retries with its original claim key and profile digest
- **THEN** it receives its original effective profile and warning identity

### Requirement: Bound profile immutability
A negotiated runner/model/effort action, serving route, endpoint-policy digest, deployment identity, and commit policy SHALL become immutable at its first successful claim. A live, waiting, submitted, or previously claimed launch SHALL NOT be retargeted in place. Existing release/retry semantics SHALL apply; new launches may resolve again. Legacy parked launches SHALL remain exact-only until explicitly released and re-prepared.

#### Scenario: New session sees live work
- **WHEN** an alternate session attaches while a negotiated launch is live
- **THEN** the launch keeps its owner, effective profile, artifacts, and token

#### Scenario: Route or quantization changes during a retry
- **WHEN** a worker repeats a successful claim after changing its endpoint policy, quantization, or effort transport digest
- **THEN** the claim returns 409 without replacing the bound profile or its artifacts

### Requirement: Binding and mode changes
A pending negotiation reservation SHALL prevent a mode change that could activate the spawn path, returning 409 without changing mode. A later mode change SHALL NOT alter a completed live binding. Mixed-mode claims SHALL remain exact-only for new work, apart from a worker recovering its own existing binding, and no translated pending launch SHALL be eligible for timeout-driven spawning.

#### Scenario: Pull changes to mixed during preparation
- **WHEN** the operator requests mixed mode while a negotiated binding is pending
- **THEN** the change is refused without a partial update and no spawn occurs for that reservation

### Requirement: Translation preserves execution constraints
Negotiation SHALL preserve repository, branch, base SHA, dependency closure, scope reservation, and local/remote access. It SHALL use only the target runner's already authorized sandbox, permissions, credentials, and commit policy. A target unable to satisfy enforced task constraints or the remote push/seal contract SHALL be ineligible. Source-provider credentials SHALL NOT be copied into the destination environment.

#### Scenario: Remote policy is incompatible
- **WHEN** a remote task's required push/seal workflow cannot be executed under the advertised target runner policy
- **THEN** that worker cannot claim it and preview names the incompatibility without weakening access controls

### Requirement: Negotiation protocol compatibility
Only workers declaring the supported execution-profile protocol SHALL negotiate alternate profiles or receive pending-binding responses. Workers without it SHALL retain exact claims and response behavior. The three host loops and remote workers SHALL handle pending responses with bounded backoff, show translation warnings before execution, and preserve their claim key across retries.

#### Scenario: Old client claims
- **WHEN** a legacy worker sends only workerId, access, and its runner filter
- **THEN** it receives only exact-compatible work and is never handed a translated launch or a pending-negotiation response

### Requirement: Bound OpenCode route enforcement in pull workers
The local work loop and the remote worker loop SHALL start a negotiated OpenCode claim only on a route built from the worker's own route material and execution-profile inventory, under `runner.opencode.pure`, after OpenCode's resolved configuration in the launch worktree, read with the agent's exact environment, equals the route. Any refusal SHALL release the launch before a model process starts. A claim with no binding and no OpenCode profile SHALL run as a legacy exact launch.

#### Scenario: Gateway route runs in a pull worker
- **WHEN** a local or remote worker claims a negotiated OpenRouter binding with a controlled effort
- **THEN** OpenCode runs once, after the resolved-configuration check, with `--pure`, the bound model and variant, and a configuration whose routing allowlist, fallback control and parameter enforcement are the bound policy's

#### Scenario: Omission and local routes run in a pull worker
- **WHEN** a worker claims a negotiated gateway binding with effort omitted, or a local deployment binding
- **THEN** the omission run sends no variant and its model block declares no reasoning variants, and the local run uses only the declared local base URL and the bound variant options

#### Scenario: Conflicting configuration layer refused
- **WHEN** a project, `.opencode`, global or `OPENCODE_CONFIG` layer changes the serving provider block or gives an agent a model, variant or request options
- **THEN** the worker releases the launch before `opencode run` starts and names the conflict

#### Scenario: Worker without route material refused
- **WHEN** a worker holds no route material, its material or inventory lacks the bound route, or a bound digest or deployment differs from the worker's own
- **THEN** the launch is released before any model process starts

### Requirement: Supported OpenCode route command grammar
A pull worker SHALL run a bound OpenCode route only through a command template in the supported grammar: `opencode run` or an absolute `/…/opencode run`; printable ASCII words separated by spaces or tabs, with no quoting, escaping or expansion; exactly one `-m {model}` and one pure token; at most one each of `{variant}`, `--format json`, `--print-logs` and `--log-level`; ending in `< {brief}`. Any other template SHALL be refused before a model process starts.

#### Scenario: Unsafe route command refused
- **WHEN** the command template quotes or escapes a word, attaches or `=`-assigns a value to `-m` or another flag, repeats the model or pure token, negates or assigns a boolean such as `--no-pure` or `--pure=false`, uses `--`, a positional word, another program or subcommand, a non-ASCII or control blank, or a flag that moves the run elsewhere
- **THEN** the worker releases the launch before any model process starts, while the supported default template still runs

### Requirement: Negotiated claim recovery across policy changes
Under unchanged runner, access, credential, claim key and profile-digest checks, the worker holding a held or pending negotiated binding SHALL recover it after equivalence is turned off, the mode changes or its target leaves `allowedTargets`. The preview SHALL name it in a `recovery` field of public identifiers and offer no new work the policy in force forbids. Recovery SHALL allocate no launch, attempt, reservation or binding, and no other worker SHALL obtain the launch or its token.

#### Scenario: Equivalence turned off with a held binding
- **WHEN** the operator turns profile equivalence off while a negotiated launch is held or pending
- **THEN** its worker's preview names the recovery, the local and remote loops repeat the negotiated claim with their claim key, and the same launch continues

#### Scenario: Target removed from allowedTargets
- **WHEN** the bound target is removed from `allowedTargets`
- **THEN** the owner's preview answers with the recovery and no new eligible work, and the owner's claim continues the same binding

#### Scenario: Another worker cannot recover
- **WHEN** a different worker or a changed execution profile claims after the policy change
- **THEN** it receives no token and the binding and its launch are unchanged

## MODIFIED Requirements

### Requirement: Claim
Exact claims SHALL choose the oldest parked launch matching the runner filter, or the named task's parked launch. An absent launch SHALL give 404; a named non-claimable launch or wrong runner SHALL give 409. Negotiated claims SHALL instead match eligible effective profiles through the equivalence resolver. A worker already holding a launch SHALL receive it again subject to negotiated ownership and profile checks, without acquiring a second launch.

#### Scenario: Oldest first
- **WHEN** profile equivalence is off and T1 and then T2 were parked and a worker claims without a task id
- **THEN** it receives T1's launch, and a second worker receives T2's

#### Scenario: Named task not claimable
- **WHEN** profile equivalence is off and a worker claims T3 while T3's launch is live with a pid
- **THEN** the response is 409 naming `live` and no launch changes

#### Scenario: Nothing claimable
- **WHEN** profile equivalence is off and a worker claims while no launch is claimable
- **THEN** the response is 404 and no launch changes

#### Scenario: Claim makes the launch live
- **WHEN** profile equivalence is off and a worker claims T1's parked launch
- **THEN** the launch is `live` with the worker id and no pid, its lease expires `leaseTtlMs` later, and the token now authenticates

#### Scenario: Claim carries the selection
- **WHEN** profile equivalence is off and a worker claims the launch of a task that declares `effort: high` under the run default model
- **THEN** the response has `effort: "high"`, `model: "claude-opus-5-5"`, `runner: "claude-code"`, and `commitPolicy: "agent"`

#### Scenario: Codex claim carries the runner settings
- **WHEN** profile equivalence is off and a worker claims a `codex` launch under the default `runner.codex` keys
- **THEN** the response has `runner: "codex"`, `commitPolicy: "daemon"`, and `codex.settings.sandbox: "workspace-write"`, and `codex.env` carries the launch's `ORCH_TOKEN` and `ORCH_COMMIT_POLICY: "daemon"`

#### Scenario: OpenCode claim carries the runner settings
- **WHEN** profile equivalence is off and a worker claims an `opencode` launch under `runner.opencode.permission: allow` and `dataDir: launch`
- **THEN** the response has `runner: "opencode"`, `commitPolicy: "agent"`, no `codex` block, `opencode.settings` with that permission and data dir, `opencode.allowedTools` equal to the list the OpenCode runner is given, `opencode.maxWaitMs` and `opencode.retryWindowMs` from the daemon's configuration, and `opencode.env` carrying the launch's `ORCH_TOKEN` and `ORCH_API`

#### Scenario: Filter skips other kinds
- **WHEN** profile equivalence is off and T1's launch is parked for `claude-code` and T2's for `codex`, and a worker claims with `runner: "claude-code"`
- **THEN** it receives T1's launch; a second claim with `runner: "claude-code"` is 404 and T2's launch stays claimable

#### Scenario: Named task of another kind
- **WHEN** profile equivalence is off and a worker claims T2 with `runner: "claude-code"` while T2's launch is parked for `codex`
- **THEN** the response is 409 with `runner: "codex"` and no launch changes

#### Scenario: Null filter refused
- **WHEN** profile equivalence is off and a worker claims with `runner: null` or `runner: []`
- **THEN** the response is 400 naming the kinds, because only an absent `runner` means any kind

#### Scenario: No filter takes any kind
- **WHEN** profile equivalence is off and T1's launch is parked for `codex` and then T2's for `claude-code`, and a worker claims without `runner`
- **THEN** it receives T1's launch, oldest first as before

#### Scenario: Remote claim response
- **WHEN** profile equivalence is off and a remote worker claims T1's parked launch on a run with `runner.access: remote`
- **THEN** the response is 200 with `access: "remote"`, `launchId`, `taskId`, `token`, `branch`, `baseSha`, `repoUrl`, `integrationBranch`, `brief` equal to the stored `briefJson`, `briefMarkdown` equal to the stored text, `apiUrl`, `workerId`, and `leaseTtlMs`, and it has no `worktree` and no `briefPath`

#### Scenario: Repository URL for a remote worker
- **WHEN** profile equivalence is off and a remote claim is answered
- **THEN** `repoUrl` is `git.workerOriginUrl` when set, `git.originUrl` when only that is set, and the clone's `origin` URL when neither is

#### Scenario: Remote claim after a kept release
- **WHEN** profile equivalence is off and a remote worker claims the launch of a task whose carry holds `interrupted` with `headSha` and `priorBranch`
- **THEN** the response carries `carry.interrupted.headSha` and `carry.interrupted.priorBranch`, and a repeated claim carries them too

#### Scenario: Remote claim records no fingerprint
- **WHEN** profile equivalence is off and a remote worker claims a launch
- **THEN** the launch has no `fingerprint` and the workspace fingerprint is not read

#### Scenario: Remote worker clones the repository URL
- **WHEN** profile equivalence is off and a remote worker on a run with `git.pushIntegration: true` runs `git clone <repoUrl>`
- **THEN** the clone succeeds and `origin/<integrationBranch>` in it equals the claim's `baseSha`

### Requirement: Worker identity
workerId SHALL be opaque and unique within a run. Each worker SHALL hold at most one live launch. An exact replay SHALL return that launch and token if taskId is absent or matches, else 409. Receipt-bound destinations SHALL require the original private receipt and credential. Negotiated replays SHALL require the bound credential, claim key and execution-profile digest. Status SHALL list each worker with its launch.

#### Scenario: Idempotent re-claim
- **WHEN** profile equivalence is off, a worker claims without a selected destination, the response is lost, and it claims again with the same worker id
- **THEN** it receives the same launch id and token, and the lease and worker record are unchanged

#### Scenario: Re-claim carries the answer
- **WHEN** profile equivalence is off and a worker blocked with seq 2, its agent died, the operator answered, and a worker with the same id claims again
- **THEN** the response carries `pending` with seq 2 and the answer, and `block` with seq 2 returns the answer once admitted

#### Scenario: One launch per worker
- **WHEN** profile equivalence is off and a worker holding T1's launch claims T2 by name
- **THEN** the response is 409 naming T1's launch

### Requirement: Claim: request fields
POST /v1/claims SHALL accept workerId, optional taskId and access, and runner as one supported kind or a nonempty list. Unknown kinds SHALL give 400. Modern workers MAY also supply versioned executionProfile and claimKey for negotiated pull binding; those fields SHALL be validated together before any state change.

#### Scenario: Kind outside the runner kinds
- **WHEN** profile equivalence is off and a worker claims with `runner: "gemini"`, and then with `runner: ["claude-code", "codex"]` while only a `codex` launch is parked
- **THEN** the first claim answers 400 naming the kinds and the launch stays `claimable`, and the second hands over the `codex` launch

### Requirement: Claim: nothing to hand over
When no eligible launch exists for the request, or the run is paused, POST /v1/claims SHALL answer 404 with paused set accordingly. Exact claims SHALL leave other runner kinds parked. Negotiated claims SHALL report incompatibility reasons for requested candidates without changing them or spending attempts.

#### Scenario: Paused run and empty run answer 404
- **WHEN** profile equivalence is off and a worker that holds no launch claims while nothing is claimable, and another worker that holds no launch claims after the run is paused
- **THEN** both answers are 404, the first with `paused: false` and the second with `paused: true`

### Requirement: Claim: launch handed over
Handover SHALL make the launch live with worker id, claimedAt, no pid and a lease of leaseTtlMs. Return launchId, taskId, token, brief, baseSha, apiUrl, runner, commitPolicy and model. Include worktree and briefPath only for local claims, and effort unless the negotiated rule omits it. Exact claims SHALL use prepared values. Negotiated claims SHALL expose only the durably finalized profile and matching artifacts.

#### Scenario: Local claim response names the brief
- **WHEN** profile equivalence is off and a worker claims T1's parked launch on a local pull run
- **THEN** the response's `brief` holds T1's description from `brief.json`, `briefPath` names a file that exists, `worktree`, `baseSha` and `token` are the launch's, and the entry's lease expires `leaseTtlMs` after `worker.claimedAt`

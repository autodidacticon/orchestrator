# Claims preview

`POST /v1/claims/preview` (operator MCP tool `claims_preview`) tells one worker what it could claim right now and gives
it its own work verdict. It does not claim anything. It is part of provider-profile-equivalence task 2.3. See
`openspec/changes/provider-profile-equivalence/specs/pull-runner/spec.md`, "Worker-specific claim preview" and
"Alternate worker discovery".

## Authorization

The preview is a worker route, like `POST /v1/claims`. When auth is on it needs `ORCH_WORKER_TOKEN`, and the operator
token is refused. `clientAuthHeaders` sends the worker token on it. The local work loop (`hosts/codex/bin/work.mjs`) sends the worker token here and on
`GET /v1/status`, so a loop with only `ORCH_WORKER_TOKEN` can preview, claim, read status and release (GH-244). The daemon then checks the request in the same order
as a claim:

1. `access` must match the run's access (409 otherwise) and be `local` or `remote` (400 for anything else).
2. A sent `attachment` must be live (409 otherwise).
3. `workerId` and `attachment` must be storable ids (400 otherwise).
4. The `runner` filter must be one kind or a non-empty list of kinds (400 otherwise).
5. A sent `executionProfile` must pass the negotiated claim's validation (`parseProfileField`, 400
   `invalidNegotiation`) and `checkNegotiation`. A runner filter that the profile contradicts gets 400. An inventory entry
   outside `allowedTargets` gets 409 `disallowedTarget`.

A preview takes no `claimKey`: one sent with it is refused with 400. The key is a secret that only the claim needs.

## Request

```json
{
  "workerId": "codex-1",
  "access": "local",
  "runner": "codex",
  "executionProfile": {
    "protocol": 1,
    "runner": "codex",
    "inventory": [{ "runner": "codex", "author": "openai", "model": "gpt-6.2-astra",
                    "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max", "ultra"] } }]
  }
}
```

Every field is optional. Without `executionProfile` the preview is a legacy, exact preview. Without `workerId` there is
no `held` launch and no `pendingBinding`.

## How candidates are decided

The preview decides each candidate with the same rule the claim it advertises uses. `claimWith` names that claim.

- **`claimWith: "negotiated"`**: an `executionProfile` was sent, the run is in pull mode, and
  `runner.profileEquivalence.mode` is `pull-equivalent`. Each parked launch goes through `eligibilityFor`, the same
  method the negotiated claim calls: `resolveProfile` with the launch id as the binding key, then `bindingOf`. As a
  result:
  - a candidate's `effective`, `ruleId` and `warning.id` are exactly what a reservation at the same revisions records;
  - candidates come oldest first, which is the order the claim tries them in;
  - launches whose task no longer owns them are skipped.

  One exception: the negotiated claim declines a `profilePolicy: exact` task even when it is on the worker's own runner.
  Such a task is still listed, with `claim: "exact"`, because an exact claim that names it (`taskId`, plus
  `runner: exactRunner`) takes it. The worker does not read as idle while that work is parked.
- **`claimWith: "exact"`**: no profile was sent, or the run cannot negotiate (equivalence off, or spawn or mixed mode;
  `negotiation.code` is then `negotiationUnavailable`), or the worker already holds a live launch. A held launch is
  handed back only by an exact claim; a negotiated one is refused with `workerHoldsLaunch`. A launch is a candidate when
  its prepared runner is in `exactRunner`: the runner filter, narrowed to the profile's runner when a profile was sent.
  That is the exact claim's own filter. Nothing is ever translated on this path. Send `exactRunner` as the claim's
  `runner`, so that an exact claim cannot take a kind this worker does not run.

Launches that another negotiated claim has reserved are listed under `reserved` and are never candidates. A negotiating
worker's own reservation is reported as `pendingBinding`, with the claim-key hash removed.

### Recovery of the worker's own negotiated binding

Since PPE repair 7.2 the preview keeps recovering existing work apart from eligibility for new work. Suppose this
worker id holds a negotiated launch, or has an unexpired reservation of its own, and the record was made for the same
execution-profile digest. Then the preview answers 200 with:

```json
"recovery": { "claim": "negotiated", "state": "held", "launchId": "d3e4716c-…", "taskId": "T1", "bindingId": "…" }
```

- **`state`** is `"held"` for a bound launch and `"pending"` for a reservation still being prepared.
- **When it applies:** with equivalence turned off, after the run left pull mode, and after the bound target was
  removed from `allowedTargets`.
- **Target removed:** `negotiation` reads `{ "available": false, "code": "disallowedTarget" }` and `eligible` is
  empty, so no new candidate is offered. The worker's own reservation counts as claimable, not as reserved.
- **Fields:** only public identifiers. There is no token, key, brief or worktree.

The worker continues by sending the negotiated claim with its original credential, claim key and profile digest. That
claim reuses the one reservation, binding, launch and attempt. Another worker id, another key, a changed profile or an
exact request gets no token.

A worker with nothing to recover still gets 409 `disallowedTarget`. A worker that holds an exact launch gets a 200
preview with `held` and no `recovery`, and its exact claim hands the launch back. All three host loops act on
`recovery` first; see docs/local-profile-negotiation.md "Recovery across policy changes" and
docs/remote-profile-negotiation.md.

A preview is not a reservation. The claim rechecks mode, policy, graph revision and eligibility. A launch that another
worker claims or reserves after the preview is refused, with 409 `reserved` or `notClaimable`. Send the preview's
`graphRev` and `policyDigest` with a negotiated claim to have a stale preview refused (`staleGraph`, `stalePolicy`).

## Worker verdict and counts

`verdict` is `workVerdict` (src/loop/verdict.ts). It is computed from the same run facts as `status.workByKind`, which
now share one helper, with this worker's counts:

- **`claimable`**: the number of candidates.
  - It adds 1 for the worker's own pending reservation on the negotiated path, since a repeated claim answers with it.
  - It adds 1 for a live launch the worker holds, since the exact claim it is told to send hands it back.
- **`preparing`**: launches not yet parked that this worker could take, plus parked launches reserved by others, which
  come back when the reservation expires.
  - On the exact path, it counts launches being prepared, prepare retries and ownership holds of the worker's kinds.
  - On the negotiated path, it counts the tasks among those that the resolver binds to this worker.
- **`working`**: live, working launches of the worker's kinds (the filter on the exact path, the profile's runner on
  the negotiated path), plus the launch it holds, whatever its kind.

On the exact path, a preview without a profile reports the same counts and verdict as `status.workByKind[kind]` for a
single-kind filter.

### Counts overlap: they are not fleet capacity

Counts are per worker. The same parked launch is counted by every worker that could take it. In the example below, a
Codex worker and a Claude worker both count T1, T2 and T3 under pull-equivalent, and the Claude worker also counts T4:
3 + 4 = 7 candidates for 4 parked launches. Do not add per-worker counts to size a fleet. A claim takes the normal global capacity and scope reservation
once. `status.claimableByKind` and `status.workByKind` keep their exact, per-kind meaning for legacy clients, and the
preview never changes them.

## What a preview allocates

A preview allocates nothing. It writes no event, and it creates or changes no launch, token, lease, attempt,
reservation, configuration override or attachment. It also does not wake the loop. Responses never carry a launch
token, a claim key or its hash, a brief, or an environment.

## Response examples

Pull-equivalent run, Codex worker, with tasks T1 and T2 on Claude Code by default, T3 on `codex/gpt-6.2-astra`, and T4
`profilePolicy: exact`. The response is abridged, and T2 matches T1:

```json
{
  "ok": true, "preview": true, "reservation": false, "mode": "pull",
  "graphRev": "67696ef7…", "policyMode": "pull-equivalent", "policyDigest": "sha256:aa015980…", "matrixDigest": "sha256:7e356d68…",
  "worker": { "workerId": "codex-1", "access": "local", "runner": ["codex"], "executionProfileDigest": "sha256:ab368568…", "profileRunner": "codex" },
  "negotiation": { "requested": true, "available": true },
  "claimWith": "negotiated",
  "verdict": "claim",
  "counts": { "claimable": 3, "preparing": 0, "working": 0 },
  "eligible": [
    { "taskId": "T1", "launchId": "d3e4716c-…", "claim": "negotiated", "outcome": "translated",
      "source": { "runner": "claude-code", "author": "anthropic", "model": "claude-opus-5-5", "effort": "medium", "role": "complex", "requested": {} },
      "ruleId": "coding-v1.complex.codex",
      "warning": { "id": "pw-6aaa660f5e2d38d0", "ruleId": "coding-v1.complex.codex", "effortLoss": null,
                   "message": "profile translated from claude-code/claude-opus-5-5/medium to codex/gpt-6.2-astra/medium under coding-v1 rule coding-v1.complex.codex; roles are routing policy, not measured equivalence" },
      "effective": { "runner": "codex", "author": "openai", "model": "gpt-6.2-astra", "effort": "medium", "effortControl": "controlled", "effortAction": "preserve", "commitPolicy": "daemon" } },
    { "taskId": "T3", "launchId": "ef3bf02c-…", "claim": "negotiated", "outcome": "exact",
      "effective": { "runner": "codex", "author": "openai", "model": "gpt-6.2-astra", "effort": "medium", "effortControl": "controlled", "effortAction": "preserve", "commitPolicy": "daemon" } }
  ],
  "incompatible": [
    { "taskId": "T4", "launchId": "14c5b491-…", "reason": "exact-policy", "detail": "the task is profilePolicy: exact on claude-code; a codex worker cannot translate it" }
  ],
  "reserved": [],
  "paused": false,
  "note": "counts are for this worker only and may overlap other workers; do not sum them as fleet capacity"
}
```

In the same run, `status.workByKind.codex` stays `{ "verdict": "claim", "claimable": 1, "preparing": 0, "working": 0 }`,
which counts only T3. A Codex loop that reads only `workByKind` sees one task. Its preview sees three, so it does not stop
when every parked task names Claude Code.

Equivalence off (the default), the same profile:

```json
{
  "policyMode": "off",
  "negotiation": { "requested": true, "available": false, "code": "negotiationUnavailable",
                   "reason": "runner.profileEquivalence is off; claim without executionProfile for exact work" },
  "claimWith": "exact",
  "verdict": "claim",
  "counts": { "claimable": 1, "preparing": 0, "working": 0 },
  "eligible": [
    { "taskId": "T3", "launchId": "a83fe069-…", "claim": "exact", "outcome": "exact",
      "effective": { "runner": "codex", "model": "gpt-6.2-astra", "effort": "medium", "commitPolicy": "daemon" } }
  ],
  "incompatible": [
    { "taskId": "T1", "launchId": "fae8009e-…", "reason": "runner-filter", "detail": "the launch is prepared for claude-code; this worker takes codex exactly" }
  ]
}
```

## Limitations

- A missing source default (`missing-source-default`) is normally kept from parked launches, because the profile hold
  leaves such tasks unprepared. When one does reach a parked launch, it is listed under `incompatible` with that reason.
  Tasks still being prepared are counted, not listed.
- The three host loops and the remote worker call the preview (tasks 4.1 and 4.2) and honor `recovery` (task 7.2).


## Destination dispatch

A selected session or pool can post its total simultaneous worker capacity to
`POST /v1/dispatch/ready` using worker authentication. The body accepts
`capacity`, an optional integer `after` cursor (default zero), and the preview
fields `runner`, `access`, `executionProfile`, and `workerId`. The owning
session supplies its attachment and `native: true`. Capacity zero suspends
new grants. The daemon supplies headless capacity directly.

Persist each returned wave and its cursor together before acting on it.
Each offer includes an opaque `offerId`, `launchId`, `taskId`, `destination`,
`effective`, `claim`, and `cursor`. A poll from the same cursor replays
still-eligible offers. A poll with no offers gives a `retryAfterMs` delay.
Changing the advertised inventory or graph can supersede an offer.

Use the existing claims route and name the offer. Persist a unique worker id
and a random secret before sending the claim. Exact offers use `receiptKey`
(16–256 characters). Negotiated offers use the same execution profile and
`claimKey` as negotiated claims elsewhere. A 202 receipt supplies the delay
for the next retry. An identical successful claim recovers the private
launch token and handoff, including after a lost response. Once the
destination starts polling, new claims require a ticket.

Before spawning, send `{"operation":"begin"}` to
`POST /v1/launches/:id/dispatch-receipt` with the launch bearer. Only a
`spawn` response authorizes starting the process. Use the launch id to find
it after a disconnect. A `reconcile` response requires a host lookup. For
a located worker, send `{"operation":"confirm","workerRef":"<stable id>"}`
to the same route. The confirmed worker is returned with `observe` on
subsequent calls. If the host establishes that the worker is gone, release
the launch with the existing keep policy. While the host is uncertain, it
must retain the handoff and avoid starting another process.

Use the launch bearer on renew and agent report. On worker-authenticated
release and usage requests, send the launch token in `x-orch-launch-token`.
A native owner may use its registered attachment. Keep private handoffs and
ticket ids out of operator messages and traces.

## MODIFIED Requirements

### Requirement: Verifier loop
The package SHALL ship the bin `orchestrator-verifier` (`dist/src/verifier/loop.js`, from `src/verifier/loop.ts`, whose first line is `#!/usr/bin/env node`). It SHALL require `ORCH_API`, claim with `POST /v1/verify/claims` and the body `{ verifierId, claimKey }`, and work a claim answered 200 as one job, one job at a time. It SHALL open no store and never read `/v1/status`.

#### Scenario: One job per granted claim
- **WHEN** a verifier loop with no `ORCH_WORKER_TOKEN` claims and the daemon answers 200 with a job
- **THEN** the claim body was exactly `{ verifierId, claimKey }` with no `Authorization` header, and the loop works that job before it claims again

### Requirement: Verifier loop: claim answers and waits
A 404 SHALL wait: the first delay is `ORCH_VERIFIER_BACKOFF_MS`, each next one doubles up to `ORCH_VERIFIER_BACKOFF_MAX_MS`. A 400 or a 401 SHALL print `claim-refused`, write the answer to stderr and end the loop with exit 1. Any other answer SHALL print `claim-refused` once until the next granted claim and wait as a 404 does. A claim with no answer within the retry window SHALL be written to stderr and wait as a 404 does; it MUST NOT end the loop.

#### Scenario: Refusals and no answer
- **WHEN** claims are answered 409, 409 and 503, and then a claim gets no answer within the retry window
- **THEN** one `claim-refused` line is printed, each claim is followed by a wait and another claim, and the loop does not return

#### Scenario: Claim answered 401
- **WHEN** the first claim is answered 401 (no worker token, or a wrong one)
- **THEN** the loop prints `claim-refused` and exits 1 after that one claim

### Requirement: Verifier heartbeat
From the claim until the result post is answered, the loop SHALL send `POST /v1/verify/<jobId>/heartbeat` with the job token in the `X-Orch-Job-Token` header, every `lease.renewEveryMs` of the claim answer, else every third of `leaseTtlMs`, each timed from the answer to the one before, so two never overlap. No heartbeat SHALL be sent after the result post is answered.

#### Scenario: Three heartbeats
- **WHEN** the claim answer has `lease.renewEveryMs` 20000 and the job ends after three heartbeats
- **THEN** each heartbeat carries the job token in `X-Orch-Job-Token` and, with no worker token, no `Authorization` header; each was scheduled 20000 ms after the answer to the one before, and none follows the result post's answer

### Requirement: Verify claim
`POST /v1/verify/claims` with `{ verifierId }` and an optional `claimKey` SHALL grant the oldest claimable job, in `listJobs` order. One transaction SHALL set `token` to 48 random hex characters and `verifier` to `{ id, claimedAt: now, expiresAt: now + leaseTtlMs }`, and append `verify.claimed` with `jobId`, `verifierId` and `expectedHead`, naming the job's `taskId` and `launchId`. The claim is a worker route.

#### Scenario: Grant
- **WHEN** verifier `v1` claims an offered job
- **THEN** the answer is 200 with `repeated: false` and a 48-character hex `token`, the row holds `verifier.id` `v1` with `claimedAt` at the clock and `expiresAt` at the clock plus `leaseTtlMs`, and exactly one `verify.claimed` event names the job, `v1`, the `expectedHead`, the task and the launch

#### Scenario: Oldest job first
- **WHEN** two jobs are offered and the one with the later id has the older `createdAt`
- **THEN** a claim grants the job with the older `createdAt`

### Requirement: Verify claim: repeated claim
A verifier that holds an unapplied `checking` job with its id in `verifier.id` and no `result` SHALL get the same job and token again with `repeated: true` only when it sends the `claimKey` of its first claim, also when its lease has run out but the tick has not ended it. The repeat SHALL move `verifier.expiresAt` to now plus `leaseTtlMs`, change nothing else and append no event. The claim SHALL look again after resolving the URL and await nothing between that look and the grant.

#### Scenario: Same verifier claims again
- **WHEN** `v1` claims a job with a `claimKey`, the clock advances 1000 ms, and `v1` claims again with the same `claimKey`
- **THEN** the answer names the same `jobId` and `token` with `repeated: true`, `expiresAt` and `leaseExpiresAt` are the new clock plus `leaseTtlMs`, and no second `verify.claimed` is appended

#### Scenario: Another verifier while the job is held
- **WHEN** `v1` holds the only offered job and `v2` claims
- **THEN** the claim answers 404 and writes nothing

### Requirement: Verify job token
The heartbeat, result and release routes SHALL accept a request only when the job named in the path exists, is unapplied and `checking`, and its `token` equals the `X-Orch-Job-Token` header, compared in constant time; anything else SHALL answer 401 `{ error: "unauthorized" }`. A missing header SHALL read as the empty token, and a job without a token SHALL never pass. With authentication on, these worker routes also need the worker token.

#### Scenario: Refused tokens
- **WHEN** a heartbeat, result or release is sent with a wrong token, an empty token, for an unknown job, for a claimed job set back to `queued`, or for a claimed job dropped by a cascade with its own token
- **THEN** each answers 401 `{ error: "unauthorized" }`, while the right token on the claimed job answers 200

#### Scenario: No header over HTTP
- **WHEN** heartbeat, result and release are sent over HTTP without an `X-Orch-Job-Token` header
- **THEN** each answers 401

## ADDED Requirements

### Requirement: Verifier loop: claim key and worker token
The loop SHALL draw one `claimKey` of 48 random hex characters when it starts and send it with every claim. It SHALL send `ORCH_WORKER_TOKEN` as `Authorization: Bearer` on every call when that variable is set (blank is unset), and no `Authorization` header otherwise; the job routes carry the job token in `X-Orch-Job-Token` beside it.

#### Scenario: One key per loop
- **WHEN** a loop claims nine times with nothing to verify
- **THEN** every claim carries the same 48-character hex `claimKey`

#### Scenario: Worker token on every call
- **WHEN** the loop runs with `ORCH_WORKER_TOKEN=wtok` and works one job
- **THEN** its claims and its result post carry `Authorization: Bearer wtok`, and the result post carries the job token in `X-Orch-Job-Token`

### Requirement: Verify claim: claim key
A claim MAY send `claimKey`, a string of 16 to 256 characters; anything else SHALL answer 400 naming `claimKey` before anything is written. A grant with a key SHALL store its SHA-256 hex as `verifier.keyHash`. Neither the key nor the hash SHALL appear in an answer, an event, a log line or the status.

#### Scenario: Malformed claim key
- **WHEN** a claim sends `claimKey` 12, `short`, or a string of 257 characters
- **THEN** each answers 400 with `field: "claimKey"` and no event is appended

#### Scenario: Only the hash is stored
- **WHEN** `v1` is granted a job with a `claimKey`
- **THEN** the row's `verifier.keyHash` is 64 hex characters, and neither the row nor any event holds the key

### Requirement: Verify claim: repeated claim without the key
A claim whose `verifierId` holds a job but that sends no `claimKey`, another key, or any key for a job granted without one SHALL answer 409 `{ ok: false, code: "claimNotOwned", reason, jobId }`, compared in constant time. It SHALL carry no token, renew no lease, grant no other job and write nothing: the public `verifierId` alone never retrieves a job token or takes over a claim.

#### Scenario: The verifierId alone
- **WHEN** `v1` holds a job claimed with a key, and a claim names `v1` with no key, another caller's key, or the key plus one character
- **THEN** each answers 409 `claimNotOwned` with the `jobId` and no `token`, the row and the event sequence are unchanged, and a heartbeat without the token answers 401

#### Scenario: A claim made without a key
- **WHEN** `v1` was granted a job with no `claimKey` and claims again, with or without a key
- **THEN** each repeat answers 409 `claimNotOwned` with no token

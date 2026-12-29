## ADDED Requirements

### Requirement: Verified results and protected paths
A `verified` result SHALL be held instead of published when integration-pipeline "Protected paths hold a green job" applies. After an accept at an unchanged head the daemon SHALL publish the stored verified commit with no new offer; a moved head SHALL offer the job again.

#### Scenario: Accept at an unchanged head
- **WHEN** the operator accepts a held remote job and the integration head has not moved
- **THEN** the stored verified commit is published and the job is not offered again

## MODIFIED Requirements

### Requirement: Verify ref
A `verified` result whose `rebasedSha` is `expectedHead` SHALL be `published` there with no fetch. Otherwise the daemon SHALL fetch `refs/verify/<jobId>` into the same ref of its clone, check it and record `rebasedSha`. It SHALL publish at `expectedHead` if `noChanges` holds and the trees match, else record `verifiedSha` `rebasedSha` and publish as integration-pipeline "Squash with trailers" and "Compare-and-swap publication" say, unless "Protected paths hold a green job" holds it.

#### Scenario: Verified and published
- **WHEN** a verifier pushes the rebased commit to `refs/verify/<jobId>` and posts `verified`
- **THEN** origin's main gains one commit whose parent is `expectedHead`, whose tree is the rebased tree and which carries the trailers, and the job's `verifiedSha` is the rebased commit

### Requirement: Remote verification outcomes: job fields
Every job write that sets `queued`, `held`, `published`, `failed` or `conflict` SHALL remove `offer`, `verifier`, `token` and `result`. Progress records and drops SHALL keep them.

#### Scenario: Published job
- **WHEN** a remote job is published
- **THEN** its row has none of `offer`, `verifier`, `token` and `result`

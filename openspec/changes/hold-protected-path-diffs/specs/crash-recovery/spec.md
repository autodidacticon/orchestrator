## ADDED Requirements

### Requirement: Recovery of held jobs
Recovery SHALL leave a `held` job as it is, under both verifier modes, and its ref to the verified commit with it. A ref whose job has ended SHALL be deleted by the next sweep.

#### Scenario: Restart while held
- **WHEN** the daemon restarts while a job is held
- **THEN** the job is still held and its ref remains

## MODIFIED Requirements

### Requirement: Recovery of verifier jobs before publishing: offered job kept
Under `verifier.mode: remote`, recovery SHALL leave unchanged an unapplied `checking` job that has an `offer` and either a stored `result` or a `verifier` whose lease runs past the recovery's clock. Every other `checking` or `verified` job SHALL go back to `queued` without `offer`, `verifier`, `token` and `result`. Under `verifier.mode: local` no `checking` or `verified` job SHALL be kept. A `held` job SHALL stay held under both modes.

#### Scenario: Live lease
- **WHEN** the daemon under `verifier.mode: remote` restarts while an offered job is claimed by a verifier whose lease has not run out
- **THEN** the job is still `checking` with its `offer`, `verifier` and `token`

#### Scenario: Stored result with an expired lease
- **WHEN** the daemon under `verifier.mode: remote` restarts while an offered job holds a stored result and its verifier's lease has run out
- **THEN** the job is still `checking` with its `result`

#### Scenario: Expired lease without a result
- **WHEN** the daemon under `verifier.mode: remote` restarts while an offered job's verifier lease has run out and no result is stored
- **THEN** the job is `queued` without `offer`, `verifier`, `token` and `result`

#### Scenario: Local mode
- **WHEN** the daemon under `verifier.mode: local` restarts while an offered job is claimed with a live lease
- **THEN** the job is `queued` without `offer`, `verifier`, `token` and `result`

## ADDED Requirements

### Requirement: Neutral harness claim block
Every `200` claim response from `POST /v1/claims` SHALL include a neutral `harness` object carrying `{ kind, settings, maxWaitMs, retryWindowMs, env }` (plus `allowedTools` and bound `profile` when applicable) for the launch's effective runner kind, while preserving legacy `codex` and `opencode` blocks for older worker loops and omitting `harness` from `202` pending responses.

#### Scenario: Claim carries neutral harness block and legacy block
- **WHEN** a worker claims a parked `codex` or `opencode` launch via `POST /v1/claims`
- **THEN** the `200` response contains `harness` with `kind` matching the launch's runner alongside the legacy `codex` or `opencode` block, and a `202` pending binding response omits `harness`

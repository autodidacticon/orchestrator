## ADDED Requirements

### Requirement: Per-kind remote worker usage and supervision
`orchestrator-work` and `orchestrator-worker` SHALL supervise spawned agent process groups through the shared supervisor and parse finished launch output with the claimed runner kind's usage parser before posting to `POST /v1/launches/:id/usage`.

#### Scenario: Supervisor and kind usage parser handle non-Claude output
- **WHEN** a supervised worker process exceeds its silence limit under fake time, or exits after printing `codex` or `opencode` JSONL usage in `orchestrator-worker`
- **THEN** the supervisor signals the process group after the configured silence window (excluding clock gaps), and `usagePostBody` extracts the runner kind's token counts

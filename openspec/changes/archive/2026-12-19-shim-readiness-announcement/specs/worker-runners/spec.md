## ADDED Requirements

### Requirement: Unannounced shim startup classification
When a launch with an announcing MCP shim exits without a report across the daemon, `orchestrator-work`, or `orchestrator-worker`, and recorded neither `shimReadyAt` nor shim API contact, the executor SHALL classify the failure as `mcpStartupFailed` unless a stronger failure diagnosis or missing CLI exit `127` applies. Executors SHALL NEVER reclassify reported launches, legacy non-announcing shims, or native session workers.

#### Scenario: Bad shim without log pattern classifies as mcpStartupFailed
- **WHEN** a launch under `claude-code`, `codex`, or `opencode` runs with a broken shim command, prints no MCP error line, and exits `0` without reporting or announcing
- **THEN** the executor classifies the failure as `mcpStartupFailed`

#### Scenario: Stronger failure outranks missing announcement
- **WHEN** a launch exits without reporting and without announcing, and its output diagnoses `authFailed`, `unknownModel`, `unknownFlag`, `printTimeout`, or `startupContended`
- **THEN** the executor preserves that stronger failure reason instead of `mcpStartupFailed`

#### Scenario: Reported launch, legacy shim, and native worker are not misclassified
- **WHEN** a launch reports before exiting despite a lost `/ready` request, or runs with a legacy non-announcing shim or as a native session worker and exits without reporting
- **THEN** none of those launches is classified as `mcpStartupFailed`

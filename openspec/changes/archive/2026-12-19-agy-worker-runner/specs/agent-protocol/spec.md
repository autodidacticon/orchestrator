## ADDED Requirements

### Requirement: Antigravity (`agy`) agent environment allowlist and check-environment denial
The built-in `AGENT_ENV` allowlist SHALL list the exact Antigravity CLI environment variables (`AGY_CLI_DISABLE_AUTO_UPDATE`, `AGY_ACCOUNT`, `AGY_ADC_AUTH`, `AGY_LLM_GATEWAY_MODELS`, `ANTIGRAVITY_PROJECT_ID`, `ANTIGRAVITY_CONFIG_REL_DIR`, `ANTIGRAVITY_EXECUTABLE_DATA_DIR`, `GEMINI_API_KEY`) without `AGY_*` or `ANTIGRAVITY_*` wildcards, and `CHECK_DENIED_ENV` SHALL deny `AGY_*` and `ANTIGRAVITY_*` alongside `GEMINI_*` and `GOOGLE_API_KEY`.

#### Scenario: Exact `agy` variables reach agents while check commands and unallowlisted variables are stripped
- **WHEN** the daemon, `orchestrator-work`, or `orchestrator-worker` builds an agent or verifier child environment
- **THEN** agents receive only the exact listed `agy` variables (never arbitrary `AGY_*`/`ANTIGRAVITY_*`, store, operator, or verifier secrets), and check/prepare commands strip `AGY_*` and `ANTIGRAVITY_*` even if `verifier.env` includes wildcards

### Requirement: Antigravity (`agy`) brief rules
When composing a brief for `runner.kind: "agy"`, `composeBrief` SHALL describe the Antigravity permission rules in Workspace and instruct the worker in Reporting to invoke the `orchestrator` MCP tools via `call_mcp_tool` (`ServerName: "orchestrator"`, `ToolName: "heartbeat" | "report" | "block" | "inbox" | "log"`).

#### Scenario: `agy` Workspace and Reporting brief sections
- **WHEN** a brief is composed for an `agy` launch
- **THEN** Workspace states the derived `agy` `--settings` command/file rules and `needsAccess` guidance, and Reporting names `call_mcp_tool` with `ServerName: "orchestrator"`

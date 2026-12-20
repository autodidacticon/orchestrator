## ADDED Requirements

### Requirement: Antigravity (`agy`) runner command, shim registration, permissions, and exit classification
The `agy` runner (`runner.kind: "agy"`) SHALL invoke `agy` with `--input-format stream-json --output-format stream-json`, `--print-timeout`, `--disable-slash-commands`, `--add-dir` sorting after the worktree, derived `--settings` permission rules, and a `0600` stdin JSONL brief file outside the worktree (never `-p`), passing credentials only via `--orch-env-file` (`0600`) and classifying `authFailed`, `unknownModel`, `unknownFlag`, `printTimeout`, `permissionDenied`, and `mcpStartupFailed`.

#### Scenario: Stream-JSON stdin brief and external `--orch-env-file` shim registration
- **WHEN** the daemon, `orchestrator-work`, or `orchestrator-worker` starts an `agy` launch
- **THEN** it writes `{"event":"user","message":{"role":"user","content":"..."}}` to a `0600` file outside the worktree, registers `orchestrator` in a `0700` `--add-dir` sorting lexicographically after the checkout (`<runDir>/zz-agy/<launchId>` or `<clone>_zz_agy/<launchId>`) with `timeoutSeconds` above `ceil(maxWaitMs / 1000)` and `--orch-env-file` (`0600`, no token in `mcp_config.json`), and removes both directories on exit and startup sweep

#### Scenario: Derived `--settings` rules, worker isolation, and exit failure classification
- **WHEN** an `agy` launch runs under derived permissions
- **THEN** `--disable-slash-commands` is passed, `--settings` allows `command(...)` rules, trailing-slash `write_file`/`read_file` checkout rules without `*`, and `mcp(orchestrator/*)` while denying `mcp(*_orchestrator_operator/*)` and `mcp(orchestrator_operator/*)`, and post-exit logs classify OAuth prompts as `authFailed`, `invalid model selection` as `unknownModel`, exit 2/bad flags as `unknownFlag`, `print_timeout` as `printTimeout`, `denied_actions` as `permissionDenied`, and unannounced silent exit 0 as `mcpStartupFailed`

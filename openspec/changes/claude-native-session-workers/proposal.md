## Why

Claude's workflow spends model turns claiming and releasing work. The plugin can claim offers directly and place actual workers in the interactive session's task list.

## What Changes

- Attach a supported Claude Code session to a local destination and drive its ready feed from a function-hook module.
- Use native task identities and durable spawn receipts to reconcile completion, interruption and usage.
- Preserve the previous workflow for legacy runs.

## Impact

The Claude plugin, operator MCP bridge and daemon use the same session identity and host runner when granting native work. Existing Codex session and remote worker protocols remain supported.

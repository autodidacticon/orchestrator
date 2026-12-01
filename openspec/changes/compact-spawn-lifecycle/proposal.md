## Why

The M24 coordinator used 215,143 tokens despite an unattended run with one actionable wait. Repeated status snapshots and a model-mediated start/import/status sequence contributed context on every subsequent turn.

## What Changes

- Compose start, resume and conditional graph import in a Codex operator MCP call.
- Return configuration once and report intervention or completion through compact actionable waits.
- Record per-tool calls and reply characters alongside coordinator elapsed time in live benchmark evidence.

## Impact

The Codex run skill and live benchmark use the same installed MCP entry point. Existing detailed status, import, start and wait calls remain available.

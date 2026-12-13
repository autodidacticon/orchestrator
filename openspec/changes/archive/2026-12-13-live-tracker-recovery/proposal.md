## Why

The lost-acknowledgement recovery cases could grade scripted sessions, but the installed Codex session could not read or update their disposable tracker.

## What Changes

Expose the attempt's tracker over loopback MCP. Both recovery variants and their offline controls use that connector, and the previous operator and grader read the same tracker. Record bounded installed-plugin attempts.

## Capabilities

### Modified Capabilities

- `host-integration` gains a fixture connector for live tracker recovery evaluation.

## Impact

The change affects the plugin evaluation harness, cases and evidence. Live runs require an explicit operator selection.

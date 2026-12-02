## Why

A terminal or CI job can select headless workers through the public run command. This path needs coverage from CLI startup through publication, including interrupted processes and final usage.

## What Changes

- Exercise the daemon's Claude Code, Codex and OpenCode adapters through an unattended graph.
- Ensure that overlapping final usage reads publish a single record.

## Impact

Affects destination-dispatch acceptance and subprocess usage settlement.

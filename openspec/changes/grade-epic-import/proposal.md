## Why

GH-249 evaluates whether the installed import skill preserves another account’s unfinished work when importing a GitHub epic.

## What Changes

Add a GitHub MCP fixture to the installed-plugin eval harness and a case that compares the normalized import, the tracker write journal and the accepted daemon graph.

## Capabilities

### Modified Capabilities

- `host-integration` gains an offline epic import evaluation.

## Impact

Test harness and fixtures only.

## Why

The installed Codex runtime supplies the issuing thread identity on the MCP request. A process-only lookup prevented the parent and its children from using batch dispatch.

## What Changes

- Accept host-provided request metadata and retain the per-chat environment fallback.
- Exercise the same dependency graph at the public destination entry points and retain measured host and transport boundaries.

## Impact

- Affected specs: host-integration
- Affected code: operator MCP server and host acceptance fixtures

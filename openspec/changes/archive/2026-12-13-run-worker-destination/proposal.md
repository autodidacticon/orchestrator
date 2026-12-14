## Why
Operators need to choose where workers run without translating that choice into scheduler modes or reimporting their graph.

## What Changes
Add destination selection and idempotent resume to the CLI and operator MCP run command. Persist the session owner and selected destination with the run.

## Capabilities
### Modified Capabilities
- `operator-control` gains a destination-aware run command on both operator surfaces.

## Impact
The daemon, operator CLI, MCP server and installed run workflows share this selection.

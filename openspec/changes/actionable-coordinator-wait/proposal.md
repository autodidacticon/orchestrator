## Why

Nine waits in the milestone 23 ledger run woke on routine progress. Each triggered an empty tracker read.

## What Changes

Add an opt-in actionable wait for spawn coordinators and include the current outbox availability and comment-relay policy in every wait digest. Keep detailed events accessible through the existing wait filters.

## Impact

Affects the operator MCP wait and its daemon digest. Existing wait filters and the default remain compatible.

## Why

An operator following a run needs to see what a task depends on and which tasks depend on it. The existing status view groups tasks by state and omits those relationships.

## What Changes

Serve a browser viewer at `/graph` and an operator-authenticated snapshot at `GET /v1/graph`. Refreshing reads the active revision and current task states. Selecting a node inspects its relationships in the browser.

## Impact

The daemon ships the viewer assets with its compiled entry point. Existing graph imports continue to use `PUT /v1/graph`.

## Why

A ledger coordinator rendered its graph twice, submitted equivalent content a third time, and read 45,743 characters of run instructions. The daemon already validates complete graph documents and the coordinator already has the requirements.

## What Changes

- Accept an operator-supplied repository-relative path on `import_graph` and forward its contents through the existing validation route.
- Give the Codex run skill a short spawn entry point linking the detailed configuration, worker, intervention and tracker instructions.
- Mount the unchanged benchmark graph read-only inside the coordinator repository and name it in the prompt.

## Impact

The existing content and node-list interfaces, graph model, fixture, grader and operator confirmation rules remain available.

## Why

The verifier runs the check command on the rebased tree, so a worker's own edits to tests, test configuration and the manifest that defines the check are part of what judges its work. A worker can turn a red check green by weakening the check, and nothing in the pipeline records that it did (GitHub issue #286 cites the evidence: models cheat on tasks whose tests cannot be passed honestly, and hiding or protecting the tests stops it). A path list is imprecise, so a match asks for a look instead of failing the task.

## What Changes

- Add `verifier.protectedPaths`: globs relative to the repository root, empty by default. Empty, every job behaves as before and the status gains no field.
- When a job's check passes and its rebased diff modifies or deletes an existing file that matches, the job is held instead of published: the task stays `submitted`, the job is `held`, and one `verify.held` event names the files. A file the job only adds never holds it.
- `status.heldForAccept` and the wait digest's `heldForAccept` name each held task, its job and its files; both are absent while nothing is held.
- `accept-held` publishes the verified tree with the usual trailers. When the integration head moved while the job was held, the job is rebased and checked again first. `reject-held` fails the task with the operator's reason, and the next brief carries it.
- The hold is a job row, so it survives a restart and is never published without an accept. A hold keeps a ref to the verified commit so a garbage collection cannot remove it.
- The run skill of every host tells the user which files held the job and waits.

Not proposed: restoring protected files from the integration head before the check (a task that rightly changes a test with its code would fail), and failing the task on a match.

## Capabilities

### Modified Capabilities
- `integration-pipeline`: a new requirement for the hold, accept and reject.
- `operator-control`: the status field and the two operator actions.
- `operator-mcp`: the digest field and the two tools.
- `host-integration`: the run skill's handling.

## Impact

`src/config.ts`, `src/verify/{verifier,job}.ts`, `src/loop/{orchestrator,tick}.ts`, `src/operator/{routes,mcp-server,mcp-client,cli}.ts`, `src/state/{store,status,gate}.ts`, `src/workspace/git.ts`, `src/main.ts`, the four host run skills, `test/slice/protected-paths.test.ts`, `test/host/protected-paths-skills.test.ts`.

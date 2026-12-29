## Why

A task's declared `scope` defers overlapping candidates at admission, and the brief shows it to the worker, but nothing compares the sealed diff with it. A worker that edits outside its scope is found only when a later job conflicts, or never (GH-258 measured one such case: a retry cost another 121,970 tokens). Declared scope is a hint (strict enforcement failed closed on 46 of 90 executions in the cited measurement), so the first step is to see where it was wrong, not to block on it.

## What Changes

- At publication the daemon compares the job's changed files with the task's declared scope and records the files that match no glob as `outOfScopeFiles` on the job. A task without a scope records nothing. Publication is never held or failed by it.
- One `verify.outOfScope` event is written per job that has such files.
- `status.outOfScope`, the wait digest's `outOfScope` and the review index's per-task `outOfScopeFiles` name those files.
- The changed files are listed by NUL-delimited Git output, with both paths of a rename, and every path that publishes a job supplies them, including a commit already on origin.
- Matching is exact and bounded: a glob compiles to a small automaton, with no expansion of brace alternatives and no recursion, so no glob delays or fails a publication.
- A job that recovery publishes from its launch trailer records the same list.
- scheduling-policy states how a file is matched against a scope glob (`**`, a literal path, a brace pattern); the overlap rule's static-prefix comparison does not answer that.

Not proposed: holding or failing a job for an out-of-scope file, and widening a held scope while the task runs.

## Impact

- Capabilities: `scheduling-policy` (ADDED `Scope glob matching`), `integration-pipeline` (ADDED `Out-of-scope files`), `operator-control` (ADDED `Status report: out-of-scope files`, `Review bundle: index entry out-of-scope files`), `operator-mcp` (ADDED `Wait digest: outOfScope`).
- Code: `src/loop/{scope-match,scope-report,schedule,orchestrator}.ts`, `src/verify/verifier.ts`, `src/workspace/git.ts`, `src/launch/recovery.ts`, `src/operator/{routes,review,mcp-server}.ts`, `src/state/store.ts`, and the review skills of each host.
- Tests: `test/loop/scope-match.test.ts`, `test/slice/out-of-scope.test.ts`, `test/slice/durable-publish.test.ts`, `test/slice/origin-failures.test.ts`.

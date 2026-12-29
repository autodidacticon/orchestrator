## 1. Daemon

- [x] 1.1 Add `verifier.protectedPaths` and pass it to the verifier backends.
- [x] 1.2 Hold a green job at publication, with a ref to its verified commit.
- [x] 1.3 Accept and reject a held job; report held jobs in the status and the wait digest.
- [x] 1.4 Hold again when a recheck changes the protected change; fail closed on an unreadable diff; discard a hold of a cancelled task; sweep ended refs; count held jobs as human waits.

## 2. Hosts

- [x] 2.1 Add the held-job step to the run skill of every host and pin it in a host test.

## 3. Tests

- [x] 3.1 `test/slice/protected-paths.test.ts`: unset, modified, deleted, added, accept (head unmoved and moved), reject, restart.

## 1. Matching and recording

- [x] 1.1 Add `src/loop/scope-match.ts` (`inScopeGlob`, `outOfScope`) and `src/loop/scope-report.ts`
- [x] 1.2 Record `outOfScopeFiles` and `verify.outOfScope` when a job is published, by the verifier outcome and by recovery

## 2. Reporting

- [x] 2.1 Add `outOfScope` to the status and the wait digest, and `outOfScopeFiles` to the review index and task view

## 3. Verification

- [x] 3.1 `test/loop/scope-match.test.ts` for the matching scenarios
- [x] 3.2 `test/slice/out-of-scope.test.ts` for publication, the status, the MCP wait tool and the review index, no-scope and in-scope tasks; recovery and already-landed publication in `test/slice/durable-publish.test.ts` and `test/slice/origin-failures.test.ts`

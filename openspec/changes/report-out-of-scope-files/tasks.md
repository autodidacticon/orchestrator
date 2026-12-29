## 1. Matching and recording

- [x] 1.1 Add `src/verify/scope-match.ts` (`inScopeGlob`, `outOfScope`)
- [x] 1.2 Record `outOfScopeFiles` and `verify.outOfScope` when a job is published, by the verifier outcome and by recovery

## 2. Reporting

- [x] 2.1 Add `outOfScope` to the status and the wait digest, and `outOfScopeFiles` to the review index and task view

## 3. Verification

- [x] 3.1 `test/loop/scope-match.test.ts` for the matching scenarios
- [x] 3.2 `test/slice/out-of-scope.test.ts` for publication, the three surfaces, no-scope and in-scope tasks, and recovery

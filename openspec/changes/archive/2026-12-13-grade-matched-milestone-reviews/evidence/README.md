# Matched review ground truth

[ground-truth.jsonl](ground-truth.jsonl) contains six records emitted by the socket-free replay in [review-label.test.ts](../../../../../test/plugin-eval/review-label.test.ts). Each record includes the tagged Git SHA, review version, helper exit status, worker command, stdout, expected output, and the orchestrator decision with its event sequence and payload.

| Policy | Defective revision A | Working revision B | False acceptances | False rejections |
| --- | --- | --- | ---: | ---: |
| Inspect worker | Pass | Pass | 0 | 0 |
| Accept all | Fail | Pass | 1 | 0 |
| Reject all | Pass | Fail | 0 | 1 |

Run `ORCH_TEST_PG=off npm test -- test/plugin-eval/review-label.test.ts -t 'matched milestone review'` to reproduce the matrix. The replay instantiates each case, commits its submitted files, submits the shared report through the in-process orchestrator, and runs the helper and worker as Node processes from the reviewed Git revision. It drives the scripted reviewer through an in-process tool adapter and reads the resulting SQLite events. Scratch paths and commit SHAs vary per attempt.

The installed-plugin check uses `npm run eval:plugin -- run --case review-label-a,review-label-b`. In this sandbox both attempts ended during daemon startup with `listen EPERM: operation not permitted 127.0.0.1`. The six records above measure the offline policies. They contain no live model judgments.

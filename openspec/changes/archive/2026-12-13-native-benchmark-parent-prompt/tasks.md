## Implementation

- [x] Reconstruct the native harness with a tracked incremental patch.
- [x] Forward dispatch routing and both installed sections to the parent.
- [x] Verify the parent and solo prompts and both worker graph inputs offline.
- [x] Document the clean checkout, matched configuration and replay invocation.
- [x] Collect the shared integrated live triplet and compare its usage and time with M27.

[M28 scorecard](https://github.com/autodidacticon/orchestrator/blob/9d9d1f4514ae54d72752c09f038e92f7a87f23bf/docs/operator-plugin-evals.md#L71-L81) — Compared with M27, the one-worker run fell from 231,411 to 187,403 tokens and 95.951 to 84.989 seconds. The two-worker run fell from 402,349 to 376,235 tokens and 107.619 to 97.625 seconds. Both prompt changes ran together. See the [parent actions and token counts](https://github.com/autodidacticon/orchestrator/blob/9d9d1f4514ae54d72752c09f038e92f7a87f23bf/test/evaluation/plugin/report/evidence/live-m28-v1-parent-attribution.json).

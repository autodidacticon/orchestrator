## 1. Implementation

- [x] 1.1 Document the direct authenticated batch call and preserve launch guidance.
- [x] 1.2 Exercise the forwardable section and its substituted example in the host tests.
- [x] 1.3 Operator verifies actual first actions, lookup counts, parent token usage, publication and grading in the shared matched replay after integration.

[M28 scorecard](https://github.com/autodidacticon/orchestrator/blob/9d9d1f4514ae54d72752c09f038e92f7a87f23bf/docs/operator-plugin-evals.md#L71-L81) — Both parents received a batch first, with zero lookup calls. Parent usage was 51,269 and 69,870 tokens. Every worker published and all three arms passed 12 held checks. See the [parent actions and token counts](https://github.com/autodidacticon/orchestrator/blob/9d9d1f4514ae54d72752c09f038e92f7a87f23bf/test/evaluation/plugin/report/evidence/live-m28-v1-parent-attribution.json).

## Implementation

- [x] Put component verification and submission guidance alongside the declared scope.
- [x] Exercise passing workers in independent checkouts and validate the assembled result.
- [x] Exercise a broken component and verify the publication gate rejects it.
- [x] Record worker suite invocations, sibling reads, tool output characters, tokens and elapsed time against M24 in the coordinator's integrated live comparison.

[M25 scorecard](https://github.com/autodidacticon/orchestrator/blob/9d9d1f4514ae54d72752c09f038e92f7a87f23bf/docs/operator-plugin-evals.md#L111-L145) — Neither split worker ran the full suite or read its sibling module. Their replies totaled 5,161 and 4,920 characters. The comparison includes worker tokens and elapsed time against M24.

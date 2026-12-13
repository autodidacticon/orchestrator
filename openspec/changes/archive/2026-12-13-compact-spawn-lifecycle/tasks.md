- [x] Compose the installed run tool and preserve full status.
- [x] Implement compact actionable waits with configuration changes, failures and completion IDs.
- [x] Exercise fresh import, resume, a hold and a configuration change through the plugin launcher.
- [x] Route the live benchmark through the installed skill and record call counts, response characters and coordinator elapsed time.
- [x] Compare the integrated live pair with the retained M24 pair under matched inputs and budgets.

[M25 scorecard](https://github.com/autodidacticon/orchestrator/blob/9d9d1f4514ae54d72752c09f038e92f7a87f23bf/docs/operator-plugin-evals.md#L111-L145) — On the same fixture and budget, the two-worker coordinator went from seven calls in M24 to one `run` and one `wait` in M25. Replies fell from 14,786 to 760 characters.

## Decisions

- The comparison runs where the daemon applies a published outcome, beside the one that stores `changedFiles`, because only the daemon holds the graph and the verifier backends (in-process and remote) share that point.
- A glob that matches a directory covers the files beneath it, so a scope of `src/api` does not report `src/api/a.ts`. The overlap rule is unchanged.
- The list is written with the published status in one transaction with its event, so a crash never leaves one without the other.

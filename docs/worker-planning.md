# Planning native workers

Use `orchestrator-ctl plan-workers draft.yaml` when deciding how to assign independent, unassigned components at the same fork and join. Each inner list in a plan describes one worker. The command reads the draft offline. It never submits tasks or runs check commands. Run and tracker imports continue to use the graph, IDs, owners, selectors and dependencies the operator supplied.

```yaml
contract: LEDGER 1 wire format
components:
  - name: export
    scope: [src/export.mjs]
    checkCommand: node --test test/export.test.mjs
    work: small
    assumption: Encode one entry using the agreed format.
  - name: import
    scope: [src/import.mjs]
    checkCommand: node --test test/import.test.mjs
    work: small
    assumption: Decode the same entry using that format.
```

Here one worker can deliver export and import, with both criteria, scopes and checks on the task. Configure its `taskCheckCommands` entry to require both commands to pass. The split plan puts export and import on separate workers, each with its own check. Both plans retain assembled round-trip verification at the join. A submitted split runs normally.

Use one draft per shared contract and common set of prerequisites and dependents. Keep separate ownership, tracker identity, publication or exact-profile requirements in the original graph. Classify each component as `small`, `substantial` or `unknown`, and state the reason. For disjoint scopes, optional `estimatedMinutes` on every component shows ideal grouped and split work duration assuming enough workers. The estimates exclude scheduling, worker startup, parent coordination, publication and work elsewhere on the critical path. In the [independent migrations fixture](../test/fixtures/benchmark/independent-migrations/draft.yaml), two implementations of a snapshot contract have estimated work of 35 and 45 minutes. Overlap would reduce the fork-to-join work from 80 to 45 minutes before overhead. These durations are illustrative author estimates.

The migration fixture also includes executable SQLite and multipart snapshot checks. Each verifies the bytes of 16 independent versions, each containing 512 pages of 16 KiB. In three local comparisons, running the two check commands sequentially took 0.310–0.316 s and running them concurrently took 0.169–0.183 s. Those measurements cover the checks only. The test asserts their results and the preview's plans without a machine-dependent speed requirement.

## Native ledger observations

Both paired observations used `ledger-roundtrip` at starting commit `6371983f`, identical pinned requirements and held grader, `gpt-6-astra` at low effort, a 3,000,000-token aggregate budget and a 25-minute deadline. Each pair held the plugin revision fixed within the pair. Tokens count input including cached input once, plus output. Elapsed delivery excludes setup and grading. The publication count covers verified task submissions on the integration branch.

| Native revision | Workers | Worker tokens | Parent tokens | Setup (s) | Delivery (s) | Publications | Public suite | Held passed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| M26 `42652878` | 1 | 198,811 | 70,914 | 98.268 | 97.112 | 1 | pass | 12/12 |
| M26 `42652878` | 2 | 386,198 | 90,328 | 103.736 | 104.906 | 2 | pass | 12/12 |
| M27 `5a837d7c` | 1 | 177,796 | 73,291 | 114.005 | 105.306 | 1 | pass | 12/12 |
| M27 `5a837d7c` | 2 | 383,571 | 93,275 | 112.527 | 106.018 | 2 | pass | 12/12 |

The SHA-256 digests of the private M27 records are `5e13f030b3734ef6adc6a78f2a7b953a416b4e85812313782e5e870c6d9d90b0` (one worker) and `0469684272edd83c4c38363258abb1a99a5a4adf98da96adf4e5b8f9308e2be2` (two workers).

The split added 187,387 and 205,775 worker tokens, 19,414 and 19,984 parent tokens, and 7.794 and 0.712 seconds of delivery respectively. Including setup, the M27 split finished 0.766 seconds sooner. M26 workers each started with roughly 18.9k input tokens before their first tool result. Both observations support grouping this small shared contract for token efficiency. A time cutoff would require repeated measurements across workload sizes, concurrency and runner profiles. [M26 benchmark record](../test/evaluation/plugin/report/evidence/live-m26-native-candidate-triplet.jsonl)

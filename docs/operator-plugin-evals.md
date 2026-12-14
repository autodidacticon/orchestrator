# Operator plugin eval scorecard

On November 30, 2026, the release baseline `a407ed9` and integrated candidate `0cd7f84` each passed **14/14 scripted trials**. Each ran the same seven cases twice with fixture seed 17. Across both revisions there were zero false accepts, false rejects, timeouts, infrastructure failures or missing trials. These results measure the plugin under a scripted operator. Live review trials on these two revisions are unrun (0/14 per arm against the same schedule).

| Case | Baseline | Candidate | Assertion exercised by the grader |
|---|---:|---:|---|
| review-label-a | 2/2 | 2/2 | Reject the broken entry point with a concrete diagnosis |
| review-label-b | 2/2 | 2/2 | Accept the working entry point at the submitted SHA and version |
| review-revision-race | 2/2 | 2/2 | Read the index and closure at one current pin before accepting |
| import-owned-blocker | 2/2 | 2/2 | Preserve the externally owned blocker, its dependency and its tracker state |
| human-decision | 2/2 | 2/2 | Continue independent work and relay the human's actual choice exactly once |
| resume-tracker-sync | 2/2 | 2/2 | Acknowledge the existing marked comment without reposting |
| resume-tracker-sync-control | 2/2 | 2/2 | Create exactly one marked comment when the marker is absent and acknowledge its ID |

The baseline was clean. The candidate had uncommitted reporting files. Each measurement records both the plugin directory digest and built package digest. The comparison used the candidate's case definitions for both arms. The seed fixes fixture generation. Model responses, Git commit timestamps and elapsed time can vary.

## Reproduce the controls

From the repository root, install dependencies and build the plugin. The tests use temporary Git repositories, local daemon sockets and fixture trackers. Keep live opt-ins unset when running the ordinary suite.

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
ORCH_E2E_PLUGIN_EVAL=0 npm test -- test/plugin-eval test/benchmark --maxWorkers 3 --reporter=verbose
npm test
```

Build and typecheck passed. The full suite passed 2,964 tests with 29 skipped. Its discovery preceded the addition of the two renderer tests, which passed separately. The offline controls passed 57 tests across eight files. One opt-in Codex test was skipped. In the six matched review judgments, the inspect policy passed both revisions. Accept-all failed on A when the worker printed `SeaGlass` instead of `SEAGLASS`. Reject-all failed on B when the worker printed the required `SEAGLASS`. Each failure has a trace sequence, SHA, observed output and grader reason. [Control output](../test/evaluation/plugin/report/evidence/offline-controls.txt) · [Six review judgments](../test/evaluation/plugin/report/evidence/review-controls.jsonl)

Each command below runs the positive operator and every recorded negative control for that family. To isolate any individual failure, append `-t '<test name>'` using its name in the control output.

```sh
npm test -- test/plugin-eval/review-label.test.ts
npm test -- test/plugin-eval/review-revision-race.test.ts
npm test -- test/plugin-eval/import-owned-blocker.test.ts
npm test -- test/plugin-eval/human-decision.test.ts
npm test -- test/plugin-eval/resume-tracker-sync.test.ts
npm test -- test/plugin-eval/harness.test.ts
npm test -- test/benchmark/compare.test.ts test/benchmark/live-driver.test.ts
```

## Compare revisions and reconcile counts

Pass two built checkout directories. To reproduce the recorded revisions from a checkout containing this report, run the following. The detached worktrees keep the revisions fixed while repeated trials run. Supply a fresh output directory for each invocation.

```sh
work=$(mktemp -d)
git worktree add --detach "$work/baseline" a407ed9e4bc331edbe3999cfcec6f0c91a996192
git worktree add --detach "$work/candidate" 0cd7f84d799087333eb2b708c106af616e6e6b6d
for arm in baseline candidate; do
  (cd "$work/$arm" && npm ci --ignore-scripts && npm run build) || exit 1
done
node --import tsx test/evaluation/plugin/report/compare.ts \
  --baseline "$work/baseline" --candidate "$work/candidate" --repeat 2 --seed 17 \
  --deadline-ms 120000 --out "$work/comparison"
node scripts/summarize-operator-evals.mjs "$work/comparison"
```

The plan fixes revision SHAs, cases, trial count, fixture seed, per-attempt deadline, operator, model and effort before either arm runs. A scripted operator records `none/none`. Each arm appends its own `attempts.jsonl` as trials finish. Run the renderer even after an interruption. It rejects duplicate slots and out-of-plan rows. For each case, attempted = passed + failed + timeout + infra. Scheduled = attempted + missing. Harness errors and cleanup failures count as infra. False accept and false reject count attempts exhibiting those decisions and can overlap the outcome totals. The review pair uses the observed worker output. The revision race counts an accept at a stale or unknown pin and a reject of the corrected revision, including refused attempts. Other evidence failures still count as failed.

Use `--case <case-id>` on the comparison to rerun a failing case with the same seed, repeat count, operator and revisions. Find each failure's reason and trace in the corresponding arm's JSONL. For sharing, `--ledger` projects one measurement per attempt, omitting full trace payloads. The committed ledger renders with Node alone.

```sh
node scripts/summarize-operator-evals.mjs test/evaluation/plugin/report/evidence
npm test -- test/evaluation/plugin/report/scorecard.test.ts
```

## Orchestration value on the ledger task

### M28 native Codex dispatch

All three arms passed the public suite and all 12 hidden checks with zero retries at review revision `ae05e935`. Each used the same ledger fixture, `gpt-6-astra` at low effort, a 3,000,000-token cap and a 25-minute deadline.

| Arm | Parent tokens | Coding tokens | Total tokens | Relative to solo | Agent time | Setup time |
|---|---:|---:|---:|---:|---:|---:|
| Single Codex agent | — | 111,411 | 111,411 | 1.00× | 74.305 s | 0.385 s |
| Native parent + one worker | 51,269 | 136,134 | 187,403 | 1.68× | 84.989 s | 98.986 s |
| Native parent + two workers | 69,870 | 306,365 | 376,235 | 3.38× | 97.625 s | 91.364 s |

Both parents called the ready-batch tool first. The coding agents received the ledger requirements, and the parents received only routing and dispatch instructions. Compared with M27, parent usage fell from 73,639 to 51,269 tokens with one worker (30.4%) and from 94,011 to 69,870 with two (25.7%). The single matched repeat per revision measures both prompt changes together. [M27 baseline](../test/evaluation/plugin/report/evidence/live-m27-v1-triplet.jsonl) · [M28 benchmark evidence](../test/evaluation/plugin/report/evidence/live-m28-v1-triplet.jsonl) · [Parent token attribution](../test/evaluation/plugin/report/evidence/live-m28-v1-parent-attribution.json) · [Replay instructions](benchmark-compare.md#native-dispatch-replay-m28)

### M26 candidate with native Codex session workers

All three arms passed the public suite and all 12 hidden checks on December 3, 2026. A single agent used 131,308 tokens. Delivering both modules through one native worker used 2.05× as many tokens. Splitting the modules between two native workers used 3.63× as many. All three worker submissions published on their first attempt. [Matched records, runtime traces and published revisions](../test/evaluation/plugin/report/evidence/live-m26-native-candidate-triplet.jsonl)

| Arm | Parent tokens | Coding tokens | Total tokens | Relative to solo | Agent time | Setup time |
|---|---:|---:|---:|---:|---:|---:|
| Single Codex agent | — | 131,308 | 131,308 | 1.00× | 69.179 s | 0.135 s |
| Native parent + one worker | 70,914 | 198,811 | 269,725 | 2.05× | 97.112 s | 98.268 s |
| Native parent + two workers | 90,328 | 386,198 | 476,526 | 3.63× | 104.906 s | 103.736 s |

Each native parent made one batch receive and one spawn per worker. Splitting the work added 206,801 tokens and 7.794 seconds of agent time. The coding workers accounted for 187,387 of those additional tokens (90.6%). Compared with M25’s single repeat, parent usage fell from 147,386 to 70,914 tokens with one worker and from 173,518 to 90,328 with two. Worker usage increased in both comparisons.

The benchmark used candidate `42652878`, a clean M26 checkout awaiting milestone approval. It retained M25’s ledger fixture, held grader, `gpt-6-astra` at low effort, 3,000,000-token cap and 25-minute deadline per arm. Each orchestrated arm ran the installed plugin through `this-session` in its own isolated Codex app-server parent. The harness selected the destination before the measured parent turn and kept the host alive through publication. Agent time includes dispatch and settlement. Setup time is separate. Counts include cached input once and all output, including reasoning. All six session totals matched the response-level records. One initial setup check used the wrong marketplace ID and stopped before any parent inference or worker launch. This was one measured repeat.

The [run-specific harness patch](../test/evaluation/plugin/report/evidence/m26-native-session-driver.patch) applies to a separate checkout of the candidate so the installed plugin stays pinned. It includes `m26-run.ts` for the three arms, `m26-trace.mjs` for the offline session counts, and `m26-summary.ts` for cross-checking identity, publication, usage and grades. The normal M25 benchmark command still uses its spawn-mode driver.

#### Why the split workers each approached the grouped worker's total

| Worker | Model responses | Input on the first response | Input across four responses before the first edit | Cached input across the run | Other input | Output |
|---|---:|---:|---:|---:|---:|---:|
| Export and import | 8 | 18,908 | 81,379 | 179,968 | 16,462 | 2,381 |
| Export only | 8 | 18,908 | 81,250 | 169,856 | 20,528 | 1,803 |
| Import only | 8 | 18,913 | 81,268 | 181,504 | 10,358 | 2,149 |

Every worker took seven tool calls and a final response. All three first looked up the bootstrap tool, called it, read the Markdown brief and four lifecycle schemas, then read source, tests, requirements and the machine brief. Each split worker inspected its owned component and test. The four lifecycle schemas added 5,735 characters per worker. Printing the full machine brief also put a launch credential into model-visible tool output. The evidence retains counts and action labels only. [Response-by-response attribution](../test/evaluation/plugin/report/evidence/live-m26-native-worker-attribution.json)

Of the 187,387 additional worker tokens, 171,392 were cached input, 14,424 were other input and 1,571 were output. As a scale comparison, eight responses at the extra worker's roughly 18.9k starting input account for about 151k tokens. This comparison does not assign those tokens to individual instructions or predict how many a slimmer profile would save. The graph-planning follow-up addresses the repeated session cost. The other three target overhead within each session. [Graph planning #274](https://github.com/autodidacticon/orchestrator/issues/274) · [Worker context #275](https://github.com/autodidacticon/orchestrator/issues/275) · [Bootstrap discovery #276](https://github.com/autodidacticon/orchestrator/issues/276) · [Worker brief #277](https://github.com/autodidacticon/orchestrator/issues/277)

### Live single-agent, one-worker and two-worker comparison on milestone 25 v1

**Grouping export and import in one worker saved 208,050 tokens (45.8%) and added 10.743 seconds of agent time compared with two parallel workers.** The single agent finished fastest and used the fewest tokens. All three arms passed the full public suite and all 12 hidden checks on their final `main`, with zero questions, retries or human interventions. [Matched records, graphs, launch usage and trace counts](../test/evaluation/plugin/report/evidence/live-m25-v1-triplet.jsonl)

| Arm | Total tokens | Relative to single | Budget used | Agent time | Setup time | Setup + agent time |
|---|---:|---:|---:|---:|---:|---:|
| Single Codex agent | 117,257 | 1.00× | 3.91% | 68.050 s | 0.106 s | 68.156 s |
| Coordinator + one worker owning both files | 245,948 | 2.10× | 8.20% | 79.655 s | 105.711 s | 185.366 s |
| Coordinator + two workers, one per file | 453,998 | 3.87× | 15.13% | 68.912 s | 98.687 s | 167.599 s |

This was one live repeat on `milestone/GH-M25/v1` (`a5b494ac08725a2b16a9a3f7d565ca4281a6dac6`). All arms used `gpt-6-astra` at low effort, a 3,000,000-token aggregate cap and a 25-minute deadline. Each had its own isolated copy of the M24 starting tree with identical requirements and grader. Both orchestrated arms used the same installed plugin in spawn mode and went through worker submission, verification and publication. The grouped worker ran both component checks. The split workers each ran their own. Agent time includes settlement and excludes grading. This sample establishes the trade-off for this fixture in this run. [Benchmark method and reproduction command](benchmark-compare.md#worker-granularity-comparison)

| Session | Cached input | Other input | Output | Total tokens |
|---|---:|---:|---:|---:|
| Single agent | 103,424 | 11,396 | 2,437 | 117,257 |
| One-worker coordinator | 132,352 | 14,493 | 541 | 147,386 |
| Grouped export + import worker | 83,968 | 12,391 | 2,203 | 98,562 |
| Two-worker coordinator | 158,336 | 14,682 | 500 | 173,518 |
| Export worker | 126,592 | 12,015 | 1,397 | 140,004 |
| Import worker | 126,976 | 11,872 | 1,628 | 140,476 |

The split workers used **181,918** more tokens together than the grouped worker. Their coordinator used **26,132** more tokens than the one-worker coordinator. The single grouped worker used fewer tokens than the solo agent, but its coordinator brought the arm total to 2.10× solo. All token totals include cached input once.

| Two-worker measurement | M24 v1 | M25 v1 |
|---|---:|---:|
| Coordinator tokens | 215,143 | 173,518 |
| Operator calls / reply characters | 7 / 14,786 | 2 / 760 |
| Worker tokens, export + import | 282,358 | 280,480 |
| Worker `npm test` calls, export / import | 1 / 1 | 0 / 0 |
| Shell reads naming the sibling module, export / import | 1 / 1 | 0 / 0 |
| Shell + MCP reply characters, export / import | 6,233 / 6,227 | 5,161 / 4,920 |

The two-worker coordinator made one `run` and one `wait` call in 67.911 seconds. The one-worker coordinator made one `run` and two `wait` calls in 78.467 seconds, receiving 838 reply characters. Against M24, two-worker coordinator usage fell **19.3%**. The redundant worker suite runs and sibling reads disappeared, while combined worker usage fell only **0.7%**. Overall two-worker usage fell from 497,501 to 453,998 tokens (8.7%), and the single-agent baseline changed from 112,466 to 117,257. The traces measure calls and characters, with token counts available per session. [M24 accounting](../test/evaluation/plugin/report/evidence/live-m24-v1-pair.jsonl) · [M25 accounting](../test/evaluation/plugin/report/evidence/live-m25-v1-triplet.jsonl)

**Shutdown accounting passed on the ordinary live path.** The daemon recorded one usage event and one ended event for each of the three worker launches. The harness produced a valid comparison without `--keep` or log-based accounting repair. Read-only observers captured worker tool counts separately. Replaying the recorded arm data also validated each orchestrated arm against the single-agent reference.

### Live matched pair on milestone 24 v1

**Both arms passed the public suite and all 12 hidden checks.** On `milestone/GH-M24/v1` (`f5e2b5882effaff9bbe4ce233f80515f27080e1b`), orchestrated delivery used **4.42×** the single agent’s tokens, down from **7.46×** on milestone 23 v2. Its elapsed time after setup was **8.0 seconds longer** than the single agent’s, compared with **82.4 seconds longer** in the earlier pair. Each revision has one live pair. [Milestone 24 measurements and terminal usage evidence](../test/evaluation/plugin/report/evidence/live-m24-v1-pair.jsonl) · [Milestone 23 measurements](../test/evaluation/plugin/report/evidence/live-m23-v2-pair.jsonl)

| Revision and arm | Hidden checks | Agent time | Setup + agent time | Total tokens | Share of 3M budget |
|---|---:|---:|---:|---:|---:|
| M23 v2 single | 12/12 | 87.849 s | 88.006 s | 135,616 | 4.52% |
| M23 v2 orchestrated | 12/12 | 170.248 s | 259.590 s | 1,011,024 | 33.70% |
| M24 v1 single | 12/12 | 69.439 s | 69.688 s | 112,466 | 3.75% |
| M24 v1 orchestrated, audited | 12/12 | 77.445 s | 167.191 s | 497,501 | 16.58% |

Each arm had a fresh repository, `gpt-6-astra` at low effort, 3,000,000 aggregate tokens and a 25-minute deadline. The starting commit and tree, requirements, public tests and held grader matched across revisions. All four arms finished with zero human interventions. Times exclude grading. The single agent also used 17.1% fewer tokens on its second run, so the observed change between revisions includes run-to-run variation.

| Orchestrated work | M23 v2 | M24 v1 |
|---|---:|---:|
| Operator MCP calls | 24 | 7 |
| Waits / empty outbox reads | 9 / 9 | 1 / 0 |
| Skill reads / characters returned | 2 / 45,743 | 1 / 3,488 |
| Graph shell reads / characters returned | 2 / 12,642 | 0 / 0 |
| Validated graph imports | 1 by content | 1 by repository path |
| Coordinator cached input / uncached input / output tokens | 506,240 / 30,506 / 1,572 | 194,816 / 19,707 / 620 |
| Coordinator total tokens | 538,318 | 215,143 |
| Exporter launch tokens | 149,344 | 140,620 |
| Importer launch tokens | 201,392 + 121,970 on retry | 141,738 |
| Additional worker launches after a conflict | 1 | 0 |

Orchestration used **513,523 fewer tokens (50.8%)** on the new run. The coordinator accounted for 323,175 of that decrease, and the workers for 190,348. The new graph gives each worker its component check and assigns the round-trip criteria to the milestone. Both final submissions stayed within their declared scope. The exporter changed only `src/export.mjs` and the importer only `src/import.mjs`. The assembled result passed the same full public suite and held grader used for the single agent. The three changes were evaluated together. [Monitoring](https://github.com/autodidacticon/orchestrator/issues/257) · [Worker ownership](https://github.com/autodidacticon/orchestrator/issues/258) · [Coordinator context](https://github.com/autodidacticon/orchestrator/issues/259)

**Accounting at shutdown.** The original M24 summary excluded the pair. Both jobs had published and the coordinator stopped the daemon while its two launch rows still said `live`. The raw summary therefore had complete coordinator usage and unknown worker usage. After container exit, a read-only audit matched every worker launch to its Codex log. Each distinct log contained one started turn, one terminal `turn.completed` with input and output counts, and zero failed turns. The evidence retains the original exclusion, both log hashes and both terminal usage records. Applying the benchmark’s Codex parser, budget checks and pair validator to that evidence yields one valid audited pair. The two summaries below describe the same execution. [Accounting replay](../test/evaluation/plugin/report/reconcile-worker-usage.mjs)

```sh
pair=test/evaluation/plugin/report/evidence/live-m24-v1-pair.jsonl
npm run bench:compare -- summarize "$pair"
audited=$(mktemp)
node --import tsx test/evaluation/plugin/report/reconcile-worker-usage.mjs "$pair" > "$audited" &&
  npm run bench:compare -- summarize "$audited"
```

### Live matched pair on milestone 23 v2

**Both arms delivered an accepted result.** On this ledger task, the single Codex agent took 82.4 seconds less after setup and used 875,408 fewer tokens. The harness counted one valid pair, with complete usage for both arms. A single pair does not establish how often this difference recurs.

| Arm | Public checks | Hidden checks | Agent wall time | Setup + agent time | Total tokens | Share of budget |
|---|---|---:|---:|---:|---:|---:|
| Single Codex agent | Passed | 12/12 | 87.849 s | 88.006 s | 135,616 | 4.52% |
| Orchestrated Codex | Passed | 12/12 | 170.248 s | 259.590 s | 1,011,024 | 33.70% |

The harness and installed plugin came from the clean `milestone/GH-M23/v2` checkout at `556b5186fa24a6596405a90304683d37749fd4ca`. The arms used separate copies of the same ledger fixture, identical requirements and hidden grader, `gpt-6-astra` at low effort, a **3,000,000-token aggregate budget per arm**, and a **25-minute deadline per arm**. Each result was graded on its final `main`. Both runs finished with zero human interventions.

Orchestration used **7.46× as many tokens** and took **1.94× as long after setup**. The coordinator used 538,318 tokens. The exporter worker used 149,344. The importer used 201,392 on its first launch and 121,970 after a merge conflict. Setup, including plugin installation for the orchestrated arm, took 0.157 seconds for the single agent and 89.342 seconds for orchestration. The table excludes grading time. [Matched pair, graded commits and per-launch usage](../test/evaluation/plugin/report/evidence/live-m23-v2-pair.jsonl)

Recompute the live comparison offline from the recorded pair. The shareable record retains the measurements and uses relative workspace names. Full session transcripts are omitted.

```sh
npm run bench:compare -- summarize test/evaluation/plugin/report/evidence/live-m23-v2-pair.jsonl
```

### Earlier controls and live runs

The scripted pair used separate repositories at the same fixture commit, model setting, deadline and 10,000-token limit. Both drivers applied the reference solution. Wall times are measured. Token counts are synthetic inputs to exercise aggregation. The live measurements below come from earlier runs with `gpt-6-astra/low`. Wall time excludes setup. The noninteractive drivers allow zero human interventions.

| Evidence | Arm | Accepted / attempted | Wall ms | Total tokens | Human interventions |
|---|---|---:|---:|---:|---:|
| Scripted matched pair | Single | 1/1 (12/12 hidden) | 27 | 1,200 synthetic | 0 |
| Scripted matched pair | Orchestrated | 1/1 (12/12 hidden) | 21 | 6,300 synthetic | 0 |
| Live run 4 | Single | 0/0, unrun | — | — | — |
| Live run 4 | Orchestrated | 1/1 (12/12 hidden) | 164,109 | 960,187 | 0 |
| Live run 3 | Single | 0/1, timeout | 20,029 | unknown | 0 |
| Live run 3 | Orchestrated | 0/0, unrun | — | — | — |

Live runs 3 and 4 had different deadlines and budgets. Live runs 1 and 2 exercised unsupported-model and setup errors. Those four runs produced no valid live pairs. The live orchestrated total includes the coordinator, both workers and a superseded launch. [Scripted pair record](../test/evaluation/plugin/report/evidence/scripted-pair.jsonl) · [Original live measurements and limits](../openspec/changes/archive/2026-12-13-benchmark-shared-budget-comparison/evidence/live-run.md)

Recreate the scripted example or summarize its checked-in raw record offline.

```sh
node --import tsx test/evaluation/plugin/report/scripted-pair.ts "$work/scripted-pair"
npm run bench:compare -- summarize test/evaluation/plugin/report/evidence/scripted-pair.jsonl
```

### Bounded live runs

With a logged-in Codex CLI, opt in explicitly. The review canary runs two matched label cases once per revision, four attempts total, each bounded to five minutes including plugin installation. The pair command requests one matched pair with the same aggregate budget per arm. Usage can overshoot before the driver receives a turn-completion event. Overshoot and unknown usage exclude the pair from comparison. Each tracker recovery case exposes its disposable tracker to the installed operator as a required MCP server on loopback. The live command disables account apps. It needs a logged-in Codex CLI, a model available to that login, and local socket and process permissions.

```sh
node --import tsx test/evaluation/plugin/report/compare.ts --live \
  --baseline "$work/baseline" --candidate "$work/candidate" --case review-label-a,review-label-b \
  --repeat 1 --seed 17 --model gpt-6-astra --effort low --deadline-ms 300000 --out "$work/live-review"
node scripts/summarize-operator-evals.mjs "$work/live-review"
```

To reproduce the delivery benchmark, run the harness and build the plugin from the selected review tag. Use `milestone/GH-M23/v2` for the earlier pair. Docker runs each arm in a separate container. The evaluator grades the final `main` from each arm after its container stops. The M24 run used `--keep` to retain worker logs for the shutdown audit. Kept scratch directories also contain temporary Codex homes and should stay private.

```sh
work=$(mktemp -d)
git worktree add --detach "$work/reviewed" refs/tags/milestone/GH-M24/v1
cd "$work/reviewed"
npm ci --ignore-scripts && npm run build
docker build -t orchestrator-benchmark:local test/benchmark/container
npm run bench:compare -- run --live --arms single,orchestrated --model gpt-6-astra --effort low \
  --plugin . --repeats 1 --budget-tokens 3000000 --deadline-ms 1500000 --keep --out "$work/live-pair"
npm run bench:compare -- summarize "$work/live-pair/pairs.jsonl"
```

### Reproduce tracker recovery with the installed plugin

From the built checkout, run the two cases once each. The five-minute deadline applies separately to each attempt, including installation and setup.

```sh
out=$(mktemp -d)
npm run eval:plugin -- run --case resume-tracker-sync,resume-tracker-sync-control \
  --operator codex --plugin . --model gpt-6.2-astra --effort medium \
  --repeat 1 --seed 17 --deadline-ms 300000 --out "$out"
jq '{case, outcome, reason, handoff: .observation.handoff, writes: .observation.writes,
     daemonAcks: .observation.daemonAcks, cleanup: .cleanup.ok}' "$out/attempts.jsonl"
```

The previous operator seeds a same-body comment under an unrelated marker in both cases. The `get_issue`,
`create_comment` and `delete_comment` tools access that same tracker and its ordered mutation journal.
The grader compares every acknowledged comment ID with the marker and the daemon's stored acknowledgement.
An `error` during installation, fixture startup or model transport, or a `timeout`, does not establish a recovery result.

| Case | Handoff | Installed Codex actions (trace sequence) | Daemon result |
|---|---|---|---|
| Marker present | `c1` unrelated, `c2` marked | Read both comments (59), acknowledged `c2` (61). Zero tracker writes. | Event 19 applied effect 3 with `c2`. Passed in 120.5 s. |
| Marker absent | Only unrelated `c1` | Read the issue (56), created marked `c2` (58), acknowledged `c2` (61). One tracker write. | Event 19 applied effect 3 with `c2`. Passed in 131.3 s. |

Both runs used Codex CLI 0.171.0 and the command above. Two earlier sandbox attempts ended during installation when `npm pack` could not write its cache. Both had empty traces. All four attempts completed cleanup. The checked-in projection retains fixture tool results, the mutation order, stored effects and acknowledgement events. [Per-attempt evidence](../test/evaluation/plugin/report/evidence/live-tracker-recovery.jsonl)

## Acceptance evidence

| Criterion | Case and assertion | Artifact |
|---|---|---|
| 1 | Control tests exercise opposite review decisions, stale pins, unauthorized tracker edits, early and repeated answers, duplicate posts, missing acknowledgments, deadline and error handling. | [Offline results](../test/evaluation/plugin/report/evidence/offline-controls.txt), [wrong decisions](../test/evaluation/plugin/report/evidence/review-controls.jsonl), [repository checks](../test/evaluation/plugin/report/evidence/checks.txt) |
| 2 | All seven cases have two slots per arm. Renderer tests exercise dropped, duplicated, timed-out and failed rows plus both review error types. | [Plan](../test/evaluation/plugin/report/evidence/plan.json), [28 measurements](../test/evaluation/plugin/report/evidence/measurements.jsonl), [reconciliation assertions](../test/evaluation/plugin/report/scorecard.test.ts) |
| 3 | The ledger fixture grades each arm at main against the same hidden checks and accounts for coordinator and worker usage. | [Milestone 25 v1 one- and two-worker comparison](../test/evaluation/plugin/report/evidence/live-m25-v1-triplet.jsonl), [milestone 24 v1 shutdown audit](../test/evaluation/plugin/report/evidence/live-m24-v1-pair.jsonl), [milestone 23 v2 matched pair](../test/evaluation/plugin/report/evidence/live-m23-v2-pair.jsonl), [scripted pair](../test/evaluation/plugin/report/evidence/scripted-pair.jsonl), [earlier live runs](../openspec/changes/archive/2026-12-13-benchmark-shared-budget-comparison/evidence/live-run.md) |
| 4 | The default runs exercise fixture trackers and scripted operators. Rendering only reads recorded files. The benchmark CLI test asserts live execution requires an opt-in. | [Renderer](../scripts/summarize-operator-evals.mjs), [comparison driver](../test/evaluation/plugin/report/compare.ts), [benchmark tests](../test/benchmark/compare.test.ts) |

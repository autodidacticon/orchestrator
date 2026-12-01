# Verification on macOS with OrbStack

On November 30, 2026, all 35 tests in the three suites passed in 31.60 seconds. The bounded Docker run used an ARM64 Linux image based on Node 22, Linux Codex CLI 0.171.0, and the installed orchestrator plugin built from this checkout. The test used an empty Codex home and scripted model turns. The real Codex shell sandbox, installed plugin launcher, daemon, worker processes, Git publication, usage reader and candidate evaluator all ran. No paid model comparison was performed.

Reproduce from the checkout with a local Docker engine:

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
docker build -t orchestrator-benchmark:local test/benchmark/container
ORCH_TEST_PG=off ORCH_BENCHMARK_DOCKER_TEST=1 npm test -- test/benchmark/live-driver.test.ts test/benchmark/compare.test.ts test/evaluation/benchmark-fixture.test.ts
openspec validate isolate-live-benchmark-arms --strict
```

The probe verifies that every target exists on the evaluator host before building a disposable probe image containing only their path names, a held blob ID and the probe programs. Ten paths existed on this linked-worktree host. They covered both the linked checkout and original checkout, their held acceptance, reference and mismatch sources, evaluator script, original Git HEAD and a sibling evaluator-only canary. Each of the single agent, coordinator and a real daemon-spawned worker opened none of those paths, and read the requirements, source and public test. The public Git root was `6371983f56c17289a3296032706d7aea664e5b3f`. The hidden blob was absent from the public Git database.

The single and orchestrated stand-ins published harmless edits leaving the fixture stubs in place. The evaluator graded single-arm commit `aa48cdf1afdf668a2ccac671883e850f2b05472e` and orchestrated commit `1f27f990b616159b98a5b490449d1c0dc298f149` as failed. The full reference passed all 12 held checks, the partial control failed all 12, and the interface-mismatch control passed the public tests and six of the 12 held checks. The suite also verified unknown usage on a timeout during an open turn and on a failed turn, plus failure without a host fallback when Docker was unavailable.

The repository's unrelated PostgreSQL global setup initially failed with macOS shared-memory exhaustion. The SQLite-only bounded run explicitly disabled that setup. Without the Docker-test opt-in the live isolation cases are marked skipped.

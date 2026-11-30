## 1. Fixture

- [x] 1.1 Starting tree `test/fixtures/benchmark/ledger-roundtrip/start/`: the requirements, the CLI, two stubs, and offline public checks per component
- [x] 1.2 Held material `held/`: the reference, the mismatch importer and the hidden acceptance checks; the partial and mismatch variants are composed in `fixture.json`
- [x] 1.3 Manifest `fixture.json`: tasks, the integration requirement, the git identity and date, and the pinned tree and commit

## 2. Runner interface

- [x] 2.1 `scripts/benchmark-fixture.mjs describe | materialize | accept`: JSON output; exit codes 0, 1 and 2
- [x] 2.2 `materialize` refuses a destination inside the checkout or one that is not empty, and fails when the pin drifts
- [x] 2.3 `accept` takes only `src/` from the candidate and judges it in a pristine copy outside the workspace

## 3. Tests and docs

- [x] 3.1 `test/evaluation/benchmark-fixture.test.ts` covers criteria 1 to 3
- [x] 3.2 `docs/benchmark-fixture.md` documents the runner invocation

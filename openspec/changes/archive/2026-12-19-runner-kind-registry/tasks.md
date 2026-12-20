## 1. Registry, Adapter & Supervisor

- [x] 1.1 Create pure-domain `src/runner/registry.ts` and drive `src/runner/selection.ts` and `src/runner/availability.ts` from it
- [x] 1.2 Create `src/runner/adapter.ts` (`HarnessAdapter`, `AdapterRunner`, `buildMultiRunner`, `parseUsageByKind`, `classifyFailureByKind`) and wire `src/main.ts`
- [x] 1.3 Create `src/runner/supervisor.ts` with fake-time-testable `silenceClock`, `watchVerdict`, `killProcessGroup`, and `superviseProcess`

## 2. Config, Brief, Negotiation & Splits (< 600 lines)

- [x] 2.1 Split `src/config.ts` (`src/config-store.ts`), `src/runs/resolve.ts` (`src/runs/overrides.ts`), and `src/operator/mcp-server.ts` (`src/operator/mcp-client.ts`) below 600 lines and drive per-kind namespaces/leaves from `RUNNER_DESCRIPTORS`
- [x] 2.2 Split `src/runner/equivalence.ts`, `src/runner/resolve-profile.ts`, and `src/launch/negotiation.ts` below 600 lines and drive kind tables from `RUNNER_DESCRIPTORS`
- [x] 2.3 Drive `src/brief/compose.ts` and `workerPreamble` from `RUNNER_DESCRIPTORS` with `test/fixtures/brief/*.md` byte-identical
- [x] 2.4 Emit neutral `harness` claim block alongside legacy `codex`/`opencode` blocks (`src/loop/claim-harness.ts`) and wire `orchestrator-work` and `orchestrator-worker` onto the adapter, supervisor, and `parseUsageByKind`

## 3. Verification

- [x] 3.1 Add `test/runner/registry-supervisor.test.ts` covering descriptor invariants, `AdapterRunner`, `harness` claim blocks, `parseUsageByKind`, and fake-time `superviseProcess`
- [x] 3.2 Pass `openspec validate runner-kind-registry --strict`, `test/host/openspec-strict`, brief goldens, and guardrails

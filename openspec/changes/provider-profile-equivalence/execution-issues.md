# Execution issue map

Created 2026-11-28 for [parent issue #211](https://github.com/autodidacticon/orchestrator/issues/211) in [Orchestrator: cloud-native runtime](https://github.com/users/autodidacticon/projects/3). The parent is imported as gated milestone `GH-211`; the 27 children map one-to-one to tasks.md. Native GitHub blocking relations are authoritative for the imported dependency graph.

Workers retain the existing spawn profile: `claude-code`, `claude-opus-5-5`, `medium`. All issues pin these selectors. Capacity remains 3. Exact source paths and task-specific test/evidence directories replace blanket scopes; see [execution-scopes.json](execution-scopes.json). New workers write `evidence/task-<number>.md`; the coordinator consolidates checklist entries after integration, and task 6.3 reconciles them before strict validation. The already-running task 3.1 may finish its own checklist entry. Workers must request a scope extension before editing an unlisted path.

The run preserves all 198 prior graph nodes, including the pending M6 milestone GH-M13 and its proposals. This implementation does not accept M6 or enable profile equivalence on the active run. Model benchmarks remain optional and must be reported as unperformed unless actually run.

| OpenSpec task | GitHub issue | Blocked by |
| --- | --- | --- |
| 1.1 | [#212](https://github.com/autodidacticon/orchestrator/issues/212) | None |
| 1.2 | [#213](https://github.com/autodidacticon/orchestrator/issues/213) | [#212](https://github.com/autodidacticon/orchestrator/issues/212) |
| 1.3 | [#214](https://github.com/autodidacticon/orchestrator/issues/214) | [#213](https://github.com/autodidacticon/orchestrator/issues/213) |
| 1.4 | [#215](https://github.com/autodidacticon/orchestrator/issues/215) | None |
| 2.1 | [#216](https://github.com/autodidacticon/orchestrator/issues/216) | [#212](https://github.com/autodidacticon/orchestrator/issues/212) |
| 2.2 | [#217](https://github.com/autodidacticon/orchestrator/issues/217) | [#215](https://github.com/autodidacticon/orchestrator/issues/215), [#214](https://github.com/autodidacticon/orchestrator/issues/214) |
| 2.3 | [#221](https://github.com/autodidacticon/orchestrator/issues/221) | [#214](https://github.com/autodidacticon/orchestrator/issues/214), [#216](https://github.com/autodidacticon/orchestrator/issues/216), [#217](https://github.com/autodidacticon/orchestrator/issues/217), [#219](https://github.com/autodidacticon/orchestrator/issues/219), [#220](https://github.com/autodidacticon/orchestrator/issues/220) |
| 2.4 | [#218](https://github.com/autodidacticon/orchestrator/issues/218) | [#214](https://github.com/autodidacticon/orchestrator/issues/214), [#216](https://github.com/autodidacticon/orchestrator/issues/216) |
| 2.5 | [#219](https://github.com/autodidacticon/orchestrator/issues/219) | [#212](https://github.com/autodidacticon/orchestrator/issues/212), [#216](https://github.com/autodidacticon/orchestrator/issues/216) |
| 3.1 | [#220](https://github.com/autodidacticon/orchestrator/issues/220) | [#214](https://github.com/autodidacticon/orchestrator/issues/214), [#216](https://github.com/autodidacticon/orchestrator/issues/216), [#219](https://github.com/autodidacticon/orchestrator/issues/219) |
| 3.2 | [#222](https://github.com/autodidacticon/orchestrator/issues/222) | [#220](https://github.com/autodidacticon/orchestrator/issues/220), [#221](https://github.com/autodidacticon/orchestrator/issues/221) |
| 3.3 | [#223](https://github.com/autodidacticon/orchestrator/issues/223) | [#222](https://github.com/autodidacticon/orchestrator/issues/222) |
| 3.4 | [#224](https://github.com/autodidacticon/orchestrator/issues/224) | [#223](https://github.com/autodidacticon/orchestrator/issues/223) |
| 3.5 | [#225](https://github.com/autodidacticon/orchestrator/issues/225) | [#224](https://github.com/autodidacticon/orchestrator/issues/224) |
| 3.6 | [#226](https://github.com/autodidacticon/orchestrator/issues/226) | [#225](https://github.com/autodidacticon/orchestrator/issues/225) |
| 3.7 | [#227](https://github.com/autodidacticon/orchestrator/issues/227) | [#226](https://github.com/autodidacticon/orchestrator/issues/226) |
| 4.1 | [#228](https://github.com/autodidacticon/orchestrator/issues/228) | [#227](https://github.com/autodidacticon/orchestrator/issues/227), [#221](https://github.com/autodidacticon/orchestrator/issues/221) |
| 4.2 | [#229](https://github.com/autodidacticon/orchestrator/issues/229) | [#227](https://github.com/autodidacticon/orchestrator/issues/227), [#221](https://github.com/autodidacticon/orchestrator/issues/221) |
| 4.3 | [#232](https://github.com/autodidacticon/orchestrator/issues/232) | [#228](https://github.com/autodidacticon/orchestrator/issues/228), [#229](https://github.com/autodidacticon/orchestrator/issues/229), [#230](https://github.com/autodidacticon/orchestrator/issues/230), [#218](https://github.com/autodidacticon/orchestrator/issues/218), [#231](https://github.com/autodidacticon/orchestrator/issues/231) |
| 4.4 | [#230](https://github.com/autodidacticon/orchestrator/issues/230) | [#227](https://github.com/autodidacticon/orchestrator/issues/227), [#219](https://github.com/autodidacticon/orchestrator/issues/219), [#215](https://github.com/autodidacticon/orchestrator/issues/215) |
| 5.1 | [#231](https://github.com/autodidacticon/orchestrator/issues/231) | [#227](https://github.com/autodidacticon/orchestrator/issues/227) |
| 5.2 | [#233](https://github.com/autodidacticon/orchestrator/issues/233) | [#231](https://github.com/autodidacticon/orchestrator/issues/231) |
| 6.1 | [#236](https://github.com/autodidacticon/orchestrator/issues/236) | [#228](https://github.com/autodidacticon/orchestrator/issues/228), [#229](https://github.com/autodidacticon/orchestrator/issues/229), [#232](https://github.com/autodidacticon/orchestrator/issues/232), [#230](https://github.com/autodidacticon/orchestrator/issues/230), [#233](https://github.com/autodidacticon/orchestrator/issues/233), [#218](https://github.com/autodidacticon/orchestrator/issues/218), [#235](https://github.com/autodidacticon/orchestrator/issues/235) |
| 6.2 | [#237](https://github.com/autodidacticon/orchestrator/issues/237) | [#236](https://github.com/autodidacticon/orchestrator/issues/236), [#234](https://github.com/autodidacticon/orchestrator/issues/234) |
| 6.3 | [#238](https://github.com/autodidacticon/orchestrator/issues/238) | [#237](https://github.com/autodidacticon/orchestrator/issues/237) |
| 6.4 | [#234](https://github.com/autodidacticon/orchestrator/issues/234) | [#213](https://github.com/autodidacticon/orchestrator/issues/213) |
| 6.5 | [#235](https://github.com/autodidacticon/orchestrator/issues/235) | [#230](https://github.com/autodidacticon/orchestrator/issues/230), [#228](https://github.com/autodidacticon/orchestrator/issues/228), [#229](https://github.com/autodidacticon/orchestrator/issues/229), [#227](https://github.com/autodidacticon/orchestrator/issues/227), [#219](https://github.com/autodidacticon/orchestrator/issues/219) |

Verification: `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`, without retries. Final task 6.3 also validates the change and a temporary merge with pending spec deltas; no archive or milestone acceptance is automatic.

## Parallel execution boundaries

- Task 6.4 is a standalone opt-in evaluation recipe using the completed registry. It records evaluation fields without depending on task 5.2 runtime accounting, so it can run alongside claim-core work. No live evaluations are authorized by this change.
- Spawn availability (2.4), claim preview (2.3), and binding tasks (3.x) still share daemon/control-plane files and remain serialized where they overlap.
- After binding completes, local harness (4.1), Claude/remote harness (4.2), OpenCode adapter (4.4), and daemon provenance (5.1) have disjoint ownership. Up to three can run at once under existing capacity; shared skills/READMEs are consolidated by task 4.3.
- New tests belong in unique task directories or explicitly named regression files. The scheduler compares static glob prefixes: a filename wildcard does not isolate a file inside a shared test directory.
- Scope extensions must be reflected in GitHub and the active graph before edits; never remove a real file collision merely to admit more work. Functional acceptance criteria, model/effort pins, verification, and milestone gates remain unchanged.

## Review v1 repairs (2026-11-29)

Review v1 at `2f529ed4fa32bd9164e59a6832e2311e99758b4b` was rejected. The four repairs below retain the explicit spawn profile and are assigned to `autodidacticon`. Tasks 7.1 and 7.3 have disjoint initial scopes and start in parallel; 7.2 waits for 7.1 to avoid shared worker-loop edits. Task 7.4 integrates all repair evidence and validation before coordinator review. Existing 228 graph nodes and all prior completion reports are preserved.

| Task | GitHub issue | Blocked by |
| --- | --- | --- |
| 7.1 | [#240](https://github.com/autodidacticon/orchestrator/issues/240) | None |
| 7.2 | [#241](https://github.com/autodidacticon/orchestrator/issues/241) | #240 |
| 7.3 | [#242](https://github.com/autodidacticon/orchestrator/issues/242) | None |
| 7.4 | [#243](https://github.com/autodidacticon/orchestrator/issues/243) | #240, #241, #242 |

Task 7.4 reconciliation (2026-11-29):

- Each repair's integrated commit is recorded in tasks.md: 7.1 at 338182e, 7.2 at caa1884, and 7.3 at ce2831b with fix ddbe28b.
- On the coordinator's review of the 7.1 submission, #243 was extended to own the remaining route-command bypasses. Its scope was extended to `src/runner/opencode-policy.ts`, `src/runner/opencode.ts`, the two task-7.1 loop tests, `docs/opencode-profile-adapter.md` and `docs/claims-preview.md`.
- 7.4 edited only those files and its declared planning, spec, doc and test paths.
- `docs/remote-profile-negotiation.md` (owned by 7.1/7.2) still calls the route command "one plain opencode invocation". The grammar it must follow is defined in `docs/opencode-profile-adapter.md`.

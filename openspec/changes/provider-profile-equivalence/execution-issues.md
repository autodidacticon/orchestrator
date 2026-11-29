# Execution issue map

Created 2026-11-28 for [parent issue #211](https://github.com/autodidacticon/orchestrator/issues/211) in [Orchestrator: cloud-native runtime](https://github.com/users/autodidacticon/projects/3). The parent is imported as gated milestone `GH-211`; the 27 children map one-to-one to tasks.md. Native GitHub blocking relations are authoritative for the imported dependency graph.

Workers retain the existing spawn profile: `claude-code`, `claude-opus-5-5`, `medium`. All issues pin these selectors. Capacity remains 3; overlapping scopes, including the shared task checklist, serialize launches. Each task records evidence under `evidence/task-<number>.md` and checks only its own task after validation.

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
| 6.4 | [#234](https://github.com/autodidacticon/orchestrator/issues/234) | [#213](https://github.com/autodidacticon/orchestrator/issues/213), [#233](https://github.com/autodidacticon/orchestrator/issues/233) |
| 6.5 | [#235](https://github.com/autodidacticon/orchestrator/issues/235) | [#230](https://github.com/autodidacticon/orchestrator/issues/230), [#228](https://github.com/autodidacticon/orchestrator/issues/228), [#229](https://github.com/autodidacticon/orchestrator/issues/229), [#227](https://github.com/autodidacticon/orchestrator/issues/227), [#219](https://github.com/autodidacticon/orchestrator/issues/219) |

Verification: `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`, without retries. Final task 6.3 also validates the change and a temporary merge with pending spec deltas; no archive or milestone acceptance is automatic.

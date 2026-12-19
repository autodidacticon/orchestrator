## ADDED Requirements

### Requirement: Runner descriptor registry and harness adapter
The runner subsystem SHALL define one descriptor per supported runner kind in a single registry driving `RUNNER_KINDS`, default models, effort sets and fallbacks, model patterns, CLI program names, override namespaces, and brief fragments. The daemon SHALL construct its `MultiRunner` from the registered harness adapters without changing existing runner defaults or golden briefs.

#### Scenario: Selection tables and MultiRunner derive from the registry
- **WHEN** `RUNNER_KINDS`, `DEFAULT_MODEL_BY_KIND`, `EFFORT_LEVELS_BY_KIND`, `zeroByKind`, and `buildMultiRunner` are evaluated
- **THEN** every registered kind is present with its descriptor's defaults, effort set, model pattern, and `AgentRunner` adapter, and `test/fixtures/brief/*.md` remain byte-identical

# Graph Import Delta

## ADDED Requirements

### Requirement: Exact profile selector label
An import label `profile-policy:exact`, with a case-insensitive prefix, SHALL set `profilePolicy: exact` and remain in labels. It SHALL prohibit pull-profile translation without changing the issue's runner/model/effort selectors. An unsupported value SHALL be an import error naming the issue and label, rather than silently dropping a protection against translation.

#### Scenario: Exact profile imported
- **WHEN** an issue carries `runner:claude-code`, `model:claude-opus-5-5`, `effort:high`, and `profile-policy:exact`
- **THEN** the graph preserves all four labels and carries the three requested selectors plus `profilePolicy: exact`

#### Scenario: Typo cannot weaken exactness
- **WHEN** an issue carries `profile-policy:excat`
- **THEN** the import fails naming the issue and invalid label and the active graph is unchanged

### Requirement: Import preserves the provider request
Import SHALL retain the original recognized runner/model/effort values independently of the operator session's provider and runner mode. It SHALL NOT rewrite the tracker or task payload with a matrix result. Model-equivalence lookup and negotiated pull execution SHALL occur after import; ignored malformed selector labels SHALL remain diagnostics.

#### Scenario: Same issue imported by two hosts
- **WHEN** Claude Code and Codex operators import the same issue carrying valid explicit profile labels
- **THEN** both imports produce identical requested selectors, even when their pull workers later negotiate different execution profiles

#### Scenario: OpenRouter selector is retained whole
- **WHEN** an issue has `runner:opencode`, `model:openrouter/deepseek/deepseek-v4.1-flash-1017`, and `effort:high`
- **THEN** import retains the entire nested model ID, runner, effort, and original labels rather than rejecting the extra slash or replacing the model with a default

#### Scenario: Unsafe nested selector remains a diagnostic
- **WHEN** an issue has a model label containing an empty path segment, traversal, shell syntax, or an inline hash variant
- **THEN** import reports the label as ignored under existing malformed-selector behavior and does not normalize it into a valid execution profile

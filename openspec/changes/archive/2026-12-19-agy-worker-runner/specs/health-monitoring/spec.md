## ADDED Requirements

### Requirement: Antigravity (`agy`) token usage and unpriced cost accounting
For `runner.kind: "agy"`, usage parsing (`UsageSource` `"agy"`) SHALL read the final `result.usage` from `stream-json` logs with `input = input_tokens + cache_read_tokens`, `cachedInput = cache_read_tokens`, and `output = output_tokens` (omitting `reasoningOutput` because `agy` `output_tokens` already includes `thinking_tokens`), and SHALL report no `costUsd` so unpriced `agy` models count as unpriced rather than free.

#### Scenario: Inclusive input tokens, non-duplicated thinking tokens, and priced vs unpriced cost ceiling
- **WHEN** an `agy` launch finishes and its `stream-json` output (including fragmented, duplicate, or truncated streams) is parsed
- **THEN** `tokens.input` equals `input_tokens + cache_read_tokens`, `tokens.cachedInput` equals `cache_read_tokens`, `tokens.output` equals `output_tokens`, launches without a `budgets.prices[<model>]` entry increment `unpricedLaunches` without charging `$0`, and launches with a `budgets.prices[<model>]` entry compute `costUsd` and enforce `budgets.maxRunCostUsd`

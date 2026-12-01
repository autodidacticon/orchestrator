## MODIFIED Requirements

### Requirement: Codex usage parsing
`CodexRunner.readUsage` SHALL parse the full launch log as JSON Lines, skipping lines that fail JSON parsing. It SHALL sum token fields across completed turns and return unknown usage if any turn is open, failed, or completed without valid input and output counts.

#### Scenario: Probe log with stderr interleaved
- **WHEN** the log holds the probe's JSONL with stderr lines between them
- **THEN** the usage is `tokens { input: 40361, cachedInput: 32128, cacheWriteInput: 0, output: 260, reasoningOutput: 0 }` with `source: 'codex'`

#### Scenario: Two turns sum
- **WHEN** the log holds two `turn.completed` lines
- **THEN** each token field is their sum: `input_tokens` maps to `input` (already including cached input), `cached_input_tokens` to `cachedInput`, `cache_write_input_tokens` to `cacheWriteInput`, `output_tokens` to `output`, and `reasoning_output_tokens` to `reasoningOutput`

#### Scenario: No turn.completed
- **WHEN** the log was cut off before `turn.completed`, or is a Claude log
- **THEN** no usage is read

#### Scenario: Incomplete later turn

- **WHEN** a completed turn is followed by a failed or incomplete turn
- **THEN** the launch has unknown usage.

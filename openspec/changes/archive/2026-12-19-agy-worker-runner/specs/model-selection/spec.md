## ADDED Requirements

### Requirement: Antigravity (`agy`) model and effort selection and multi-author inventory metadata
For `runner.kind: "agy"`, the default model SHALL be `gemini-4-neon` at `medium` effort (`commit: "agent"`), accepted efforts SHALL be `low`, `medium`, `high`, and `xhigh` (`max` and `ultra` falling back to `xhigh`), unsupported or conflicting model-effort pairs SHALL be refused before spawning without falling through to Claude or Codex, and `agy` inventory entries SHALL name `author` (`google`, `anthropic`, or `openai`), `servingProvider: "antigravity"`, and the configured slug ID.

#### Scenario: Base names, effort-suffixed slugs, and pre-spawn refusal of unsupported combinations
- **WHEN** an `agy` launch is composed
- **THEN** base model names pass `--model <base> --effort <effort>` (refusing `xhigh` on 3-step `gemini-4-carbon`/`claude-*` families and non-`medium` on `gpt-oss-120b`), effort-suffixed slugs (`-(low|medium|high|xhigh)`) and fixed `gemini-pro-orchestrator*` slugs omit `--effort` and refuse conflicting explicit efforts before spawning, and requested vs effective selections remain recorded

#### Scenario: Multi-author inventory entries via `antigravity` without `coding-v1` substitution
- **WHEN** an execution profile or policy validates `runner: "agy"` targets or inventory entries
- **THEN** each entry names `servingProvider: "antigravity"`, its model author (`google`, `anthropic`, or `openai` matching vendor prefixes), and its configured slug ID, while the frozen `coding-v1` matrix remains unmapped for `agy`

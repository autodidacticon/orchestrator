<!-- BEGIN AGENT-RIG CONTRACT -->
# Agent Engineering Contract (`Dune` + `pstack`)

This repository enforces mechanical guardrails across **Antigravity**, **Codex**, **Claude Code**, and **OpenCode**. Prose instructions decay over long sessions; structural rules and verification gates are enforced automatically on turn-end (`Stop` hook) and `git commit`.

## 1. The Five `Dune` Architecture Rules

1. **The conventional path requires fewer decisions than a shortcut.** Colocate feature work inside its owned feature folder (`src/features/<name>/` or `features/<name>/`) so 80%+ of changes stay in one directory.
2. **Forbidden dependencies fail mechanically.** Never import another feature's private files—only its public entrypoint (`index`, `public`, `mod`, `__init__`, `api`, `types`). Never import server/DB/main-process code into UI/renderer code, and never import feature/app code into core/framework modules.
3. **Every durable value has one obvious writer.** Mutate state behind explicit named commands/actions rather than scattered side effects.
4. **New product work adds isolated files rather than branches in shared roots.** Prefer file/directory conventions over giant central registries so parallel worktree agents merge cleanly without conflicts.
5. **Exceptions are narrow, explicit, and reviewed as architecture changes.** Every repeated review correction belongs in `.agents/guardrails.json`, types, or lints—never as another prose warning.

## 2. Hard Mechanical Rules (Checked Automatically)

- **No inline narrative comments** (`no-narrative-comments`): Delete conversational narration, section banners, `TODO`s without issue links, and commented-out code. Rename symbols and tighten types so code explains itself.
  - *Allowed exceptions*: Public API docstrings/JSDoc/`///`/`//!`, SPDX/license headers, formatter directives (`prettier-ignore`, `rustfmt::skip`, `fmt: skip`), issue/RFC links, and explicit constraint prefixes (`EXTERNAL: <reason>`, `SAFETY: <invariant>`, `INVARIANT: <rule>`, `EFFECT-JUSTIFIED: <external sync>`).
- **No unjustified suppressions or escape hatches**:
  - **TypeScript**: No `@ts-ignore`, no `: any` / `as any`, no empty `catch {}`, and no raw React `useEffect` (derive state during render or run effects in event handlers; external DOM/subscription sync requires `// EFFECT-JUSTIFIED: <reason>`).
  - **Python**: No bare `except:` or silent `except ...: pass`, no mutable default arguments, no unannotated `Any`, and `# type: ignore[code] -- EXTERNAL: <reason>` / `# noqa: RULE -- EXTERNAL: <reason>` must name both the code and reason.
  - **Rust**: No `.unwrap()` or `todo!()` / `unimplemented!()` outside test modules (`#[cfg(test)]` / `tests/`), every `unsafe` block/fn requires `// SAFETY: <invariant>`, and every `#[allow(...)]` requires `// EXTERNAL: <reason>`.

## 3. Verification Bar ("Prove It Works")

- **Fast check (runs automatically at turn-end)**:
  `python3 .agents/bin/guardrails.py --stage fast`
- **Full verification (runs on pre-commit and before shipping)**:
  `.agents/bin/verify --full` (includes OpenSpec 2.x dry-run `--strict` archive & executable backlink check via `python3 .agents/skills/openspec-gate/openspec_runner.py --audit --require-backlinks` when `openspec/config.yaml` is present)
- **Runtime proof**:
  Use `.agents/bin/control-app.py` (and `.agents/skills/verify-app/SKILL.md` + its `references/features/` Feature Map) to run `doctor`, exercise the real user surface in an isolated port/data-dir when inside a git worktree (`test -f .git`), and save durable evidence to `.agents/evidence/`.

## 4. Skills & Playbooks (`.agents/skills/`)

Load on-demand skills from `.agents/skills/<skill>/SKILL.md` (and cross-harness tool mappings in `.agents/docs/harness/`):
- `poteto-mode`: Structured engineering dispatcher with 22 playbooks (`bug-fix`, `feature`, `refactoring`, `perf-issue`, `eval`, `hillclimb`, `shipping`, etc.).
- `how` / `why` / `architect`: Deep root-cause codebase investigation and minimal-diff architectural shaping before writing code.
- `verify-app` / `create-verification-skill` / `maintain-verification-skill`: Worktree-isolated runtime verification and scoped Feature Map maintenance.
- `blind-eval`: Disguised-directory subagent evaluation and cross-model hill-climbing for testing skills and workflows without evaluation bias.
- `no-comments` / `unslop`: Strip narrative prose and workaround code into clean structural fixes.
- `openspec-gate`: OpenSpec 2.x (`openspec/config.yaml`) pre-archive `MODIFIED` `<= 500`-char & `SHALL`/`MUST` validator, scratch-copy `openspec` `2.x` CLI `--strict` archive runner, and executable test/`verify-app` traceability gate.
<!-- END AGENT-RIG CONTRACT -->

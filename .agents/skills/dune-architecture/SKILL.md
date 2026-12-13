---
name: dune-architecture
description: "Design, refactor, or audit TypeScript, Python, and Rust modules using Lauren Tan's 5 Dune rules for agent-friendly architecture, mechanical boundaries, and zero-registry feature colocation."
---

# Dune Architecture Playbook (TypeScript, Python, Rust)

An AI coding agent optimizes for what fits in its immediate context: copy the nearest working file, choose the shortest path that compiles, avoid deleting callers it cannot see, and edit files already open. **Dune architecture aligns the codebase so the shortest path is mechanically the right path.**

## 1. The Five Rules

1. **The conventional path requires fewer decisions than a shortcut.**
2. **Forbidden dependencies fail mechanically** (enforced in `.agents/guardrails.json` and `.agents/bin/guardrails.py`).
3. **Every durable value has one obvious writer** (named commands/actions, never ad-hoc cross-component side effects).
4. **New product work adds isolated files rather than branches in shared roots** (prevents merge conflicts across parallel worktrees).
5. **Exceptions are narrow, explicit, and reviewed as architecture changes** (`EXTERNAL:`, `SAFETY:`, `INVARIANT:`, `EFFECT-JUSTIFIED:`).

## 2. Standard Feature Layouts by Stack

### TypeScript / React (`src/features/<feature-name>/`)
- `index.ts` — **Sole public contract** imported by other features. Re-exports public types, entrypoints, and named commands.
- `commands.ts` — Single-writer state mutations and RPC calls.
- `view.tsx` / `cards/*.tsx` — Pure render surfaces. Derive values inline during render; run side effects in event handlers (raw `useEffect` fails `guardrails.py` unless preceded by `// EFFECT-JUSTIFIED: <external DOM/subscription reason>`).
- `*.test.ts` — Behavior-level tests exercising public entrypoints.

### Python (`src/features/<feature_name>/` or `features/<feature_name>/`)
- `__init__.py` or `api.py` — **Sole public contract** (`__all__` explicitly declared).
- `commands.py` / `domain.py` — Typed `dataclass` / `Protocol` / Pydantic models (`Any` fails `guardrails.py`). No mutable default arguments; no bare or silent `except`.
- `entrypoints.py` — CLI subcommands, HTTP routes, or worker handlers auto-discovered by module convention.

### Rust (`src/features/<feature_name>/` or workspace `crates/<feature-name>/`)
- `mod.rs` / `lib.rs` — **Sole public contract** (`#![forbid(unsafe_code)]` by default; keep internal submodules private without `pub mod`).
- Propagate all fallible paths via `Result<T, DomainError>` and `?` (`.unwrap()` and `todo!()` outside `#[cfg(test)]` / `tests/` fail `guardrails.py`).
- Any FFI/low-level `unsafe` block MUST carry `// SAFETY: <exact aliasing/lifetime invariant>` immediately above it.

## 3. Turning Review Feedback into Hard Rules

Whenever you or a reviewer catch an agent making a structural mistake:
1. **Never** leave an inline code warning (`// Don't import X here`). Narrative comments are mechanically rejected.
2. Encode the boundary in `.agents/guardrails.json` under `architecture.forbidden_layer_imports` or `feature_roots`, or encode the invariant in a type/compiler rule.
3. Run `python3 .agents/bin/guardrails.py --stage full --scope all` (or `--write-baseline` in `ratchet` mode if migrating legacy code incrementally).

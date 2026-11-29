# Design

## Context

See proposal.md and the 2026-11-27 probe report. Codex exposes native collaboration tools but no Workflow runtime. MCP servers are per-thread while desktop threads share a process ancestor. Existing claim/report/renew/usage routes already support most worker behavior.

## Goals / Non-Goals

**Goals:** visible interactive workers with one child and one resolved profile per launch; exact thread cleanup; automatic lease maintenance; authoritative, once-only accounting; recoverable permission failures.

**Non-Goals:** implementing a Codex UI, replacing shell workers, changing remote worker authentication, or promising workers survive host shutdown.

## Decisions

1. Attachments gain optional `session: { host: "codex", id }`. A new `attach_session` MCP tool explicitly binds the caller's `CODEX_THREAD_ID`; this avoids assuming MCP servers inherit a per-thread environment. Binding is immutable for that server. Registration echoes the identity and native capability version; old daemons cannot silently enable native workers. A scoped end matches exactly that identity, without ancestry fallback. An ancestry-only end ignores scoped attachments. Codex's hook forwards its input `session_id`; with none, it does nothing. Other hosts retain their existing hook. The existing own-server transport-close and dead-process cleanup remain.
2. Coordinator claims with `native: true`, requiring the scoped capability handshake and local access. Native claims stay owned by the coordinator attachment. Children never re-claim them. Ending a child cannot end its coordinator's claims; ending the coordinator releases all its claims with keep. A registering caller cannot erase/change another attachment identity or revive an ended attachment before reconcile has released its work.
3. Native claims start a bounded renewal loop in that operator server, using the claim's token and renew interval. Renewal is not progress. A revoked/completed claim stops renewal; transport shutdown clears timers. The child still reports progress and consumes notices. This separates lease continuity from model/tool timing without a detached worker process.
4. `launch_bind_child` records a child's UUID against the coordinator-owned Codex launch and worker. The same child cannot be used for another launch. Repeated identical binding is idempotent; wrong attachment, runner, worker, or another child is refused. Status exposes the mapping. The coordinator reads the claim before spawning, so every child gets the resolved model/effort with `fork_turns: none`.
5. `launch_usage` reads only the bound child's persisted rollout beneath the local Codex home. It validates thread identity, direct parent identity, terminal task completion and runtime-authored usage records, deduplicates response IDs, and posts through the existing first-write-wins usage route. No model-supplied counts or arbitrary file paths are accepted. Missing, unfinished, inconsistent or unsupported records return an explicit unmetered/pending reason and write no zero usage. One fresh child per launch prevents whole-thread reuse. The runtime format is version-sensitive, so invalid data fails closed; the shell path stays available.
6. `orchestrator-work` skill is the interactive coordinator. It registers identity and checks capabilities/permissions before claiming; limits concurrency to requested workers, daemon capacity and available collaboration slots; creates named children; binds their IDs; handles question/review/configuration holds; collects completed usage; releases a child that ended without reporting with keep. It uses the current kind verdict and never interprets final chat text as submission. Run invokes this skill for interactive pull/mixed work; unavailable prerequisites select the existing fallback explicitly. Fresh runs keep their existing spawn default unless native work is requested, preserving file and running-daemon choices.
7. Worktree write permission is checked by a small create/remove probe in the claimed directory before meaningful work. Denial releases with keep and reports the exact narrow directory to add; the workflow never silently widens permissions. Daemon commits avoid protected Git metadata. No changes to the installed plugin or active project run are needed to implement or test this checkout.

## Risks / Trade-offs

- Delayed hooks and shared processes -> exact host/session matching, fail-closed missing identity, live-sibling regressions.
- End/register race -> ended attachments cannot be revived until released; existing retry logic can re-register afterwards.
- Runtime history format changes -> strict identity/terminal checks and unmetered fallback, plus versioned real probes.
- Coordinator disappears -> scoped SessionEnd, transport close and daemon process/lease recovery; no unattended guarantee.
- Usage arrives after final output -> return pending and retry boundedly after child completion rather than post partial totals.

## Migration Plan

Ship updated daemon, Codex operator tools/hook and skills together. Native setup verifies daemon support before any claim. Existing ancestry-only attachments continue working for other hosts. Rollback uses the existing shell/spawn path; optional stored metadata remains readable by the journal.

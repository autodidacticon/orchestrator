---
name: autonomous-mode
description: "Execute multi-stage plans and evidence-gated builds end to end without mid-run human checkpoints. Resolves reversible choices by fixed precedence, bounds external spend and host scratch state under an upfront lease envelope, prunes failing tracks instead of relaxing gates, and logs every autonomous decision to a show-me-your-work trail audited before handback. Use for /autonomous-mode, 'run autonomously', or converting interactive Stop/checkpoint plans into unattended execution."
---

# Autonomous mode

Drive multi-stage plans to verified completion without synchronous stops. Delegate execution structure to [figure-it-out](../figure-it-out/SKILL.md), reversibility judgment to [principle-never-block-on-the-human](../principle-never-block-on-the-human/SKILL.md), unit ordering to [principle-sequence-verifiable-units](../principle-sequence-verifiable-units/SKILL.md), and the decision ledger to [show-me-your-work](../show-me-your-work/SKILL.md).

## 1. Lease envelope

Adopt the user's explicit bounds at start, or apply these defaults when omitted:

- **Git**: work on a dedicated branch or worktree. Never force-push, push to protected branches (`main`, `master`, `production`, `prod`, `release`), or publish packages.
- **Model spend**: at most 15 probe or E2E runs and 750,000 inclusive tokens on flash, economical, or free models (`gemini-3.8-flash-low`, `opencode/big-pickle`), within 15 minutes cumulative active model runtime. Enforce cumulative counters in the runner before each launch.
- **Host scratch state**: temporary directories outside the repository (such as `~/.gemini/config/plugins/orch-probe-<nonce>/`) require pre/post SHA-256 checks on existing user configuration files and deterministic `finally` cleanup. Never rewrite shared host state files (`~/.gemini/config/config.json`). When host mutation is unavailable, skip that check and mark the surface `unverified`.
- **Secrets**: test environment presence non-interactively (`test -n "${VAR:-}"`) and never print values. Run the check when set; mark `unverified` when unset. Pause for a missing credential only when every deliverable requires it.

## 2. Decision hierarchy

When a plan or prompt specifies an interactive checkpoint (`Stop A`, `Stop B`, `AskQuestion`), resolve each item without pausing in this order:

1. **Frozen contract or invariant**: obey active specs, immutable versioned tables (`coding-v1`), and mechanical guardrails (`.agents/guardrails.json`).
2. **Empirical probe**: settle testable CLI, protocol, or host claims with a bounded scratch experiment. Unrun flags and documentation claims do not count.
3. **Structural health over baseline debt**: split cohesive modules below `max_file_lines` (600) rather than growing oversized files or refreshing `.agents/guardrails-baseline.json`.
4. **Repository precedent**: match existing sibling implementations in identifier naming, CLI flags, commit policy, and test layout.

## 3. Maximal-valid-subset routing

Prune scope, never gates:

- Keep pre-committed grading rules frozen.
- Order work as stacked, independently verifiable units: probe evidence first, cross-cutting prerequisites second, independent tracks next, conditional tracks last.
- Drop any track that fails a hard safety, isolation, or ownership criterion (orphan processes, dirty worktrees, unverified session identity) and deliver the remaining passing subset.
- Accept a partial criterion only when a lossless mechanical classification or fallback exists without weakening security or durability boundaries.
- Halt early only when:
  1. An action requires an irreversible external side effect outside the lease envelope.
  2. Every requested deliverable fails its empirical gate (`subset == none`).

## 4. Decision trail and handback audit

1. Initialize `.agents/.local/audit/<task-slug>.tsv` (or a committed path when requested) via [`../show-me-your-work/scripts/log.sh`](../show-me-your-work/scripts/log.sh).
2. Append one row for each replaced checkpoint question, empirical gate verdict, scope prune, reversal of a prior record, and landed unit. Prefix high-attention decisions with `[REVERSAL]`, `[ACCEPTED-PARTLY]`, or `[SCOPE-PRUNED]`.
3. Before handback, audit every logged row against the raw evidence files, git diff, and conversation transcript per [show-me-your-work](../show-me-your-work/SKILL.md). Run an independent verification subagent (or [interrogate](../interrogate/SKILL.md) on contested code) to verify that no failing gate was relaxed and every unrun surface is marked `unverified`.
4. Report the active lease envelope, the trail path, every `[REVERSAL]`, `[ACCEPTED-PARTLY]`, and `[SCOPE-PRUNED]` row, verification command outcomes, and `unverified` surfaces.

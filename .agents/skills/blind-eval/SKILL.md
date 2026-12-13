---
name: blind-eval
description: "Evaluate and hill-climb skills, prompts, or agent workflows across disguised git worktrees so worker subagents cannot detect they are being evaluated, scored by a cross-model judge."
---

# Blind Eval & Hill-Climb Skill

Agents alter their behavior when directory names, branch names, or prompts contain words like `eval`, `benchmark`, `rubric`, or `score`. This skill runs **disguised blind evaluations** and iterative hill-climbing loops (Lauren Tan's `pstack` eval pattern).

## Workflow

1. **Define Tasks & Rubric (Coordinator Only — Never Shown to Workers)**
   - Pick 2–5 realistic tasks that exercise the target skill or guardrail.
   - Write an explicit 10-point rubric (e.g., *root-cause read before edit [2pt], zero guardrail violations [2pt], runtime verification evidence captured [3pt], minimal atomic diff without dead code [3pt]*).

2. **Provision Disguised Worktrees**
   - Run the helper script to create clean, innocuously named git checkouts outside any `eval` path:
     ```bash
     python3 .agents/skills/blind-eval/scripts/stage_blind_eval.py stage --count 3 --prefix patch
     ```
   - Output gives realistic paths like `/tmp/ws-<repo>-patch-a1f9` on neutral branches (`fix/patch-a1f9`).

3. **Dispatch Blind Worker Subagents in Parallel**
   - Spawn one worker subagent per staged directory (`invoke_subagent` in Antigravity, `Agent` in Claude Code, `Task` in Codex, `@general` in OpenCode).
   - **Rule**: Give each worker ONLY the realistic user prompt and its working directory path. Never mention scoring, rubrics, other workers, or skill testing.

4. **Collect Mechanical Signals & Judge With a Different Model**
   - Harvest diffs, guardrail results, and evidence artifacts across all staged directories:
     ```bash
     python3 .agents/skills/blind-eval/scripts/stage_blind_eval.py collect --manifest /tmp/<manifest>.json
     ```
   - Feed the collected JSON + your rubric to a **separate judge subagent/model** to prevent self-preference bias.

5. **Hill-Climb & Teardown**
   - Tighten the `SKILL.md` or `.agents/guardrails.json` rule for every rubric deduction, clean up the staged worktrees (`stage_blind_eval.py cleanup --manifest ...`), and repeat until every trial scores **10/10**.

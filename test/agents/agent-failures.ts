/**
 * Failure records of the fake agents (scripted.ts, fake-codex.ts, the inline fake opencode of work-loop.test.ts).
 *
 * A fake agent run by a work loop writes its output to `<worktree>/.orchestrator/<kind>-work.log`, which is gone
 * with the worktree once the launch is released, so a test saw only "exited without a report" and then a waitFor
 * timeout. When `FAKE_AGENT_FAILURES` names a file (outside the worktree; not an `ORCH_*` name, which the work loop
 * strips), a fake that fails appends one JSON line there: who failed, the error with a failed command's stderr, and
 * the names (never the values) of the `GIT_*` variables it ran with. See test/slice/harness.ts `agentFailures`.
 */
import { appendFileSync } from 'node:fs';

export interface AgentFailure {
  agent: string;
  pid: number;
  launchId?: string;
  taskId?: string;
  error: string;
  /** The stderr of a failed child command (execFileSync), when there was one. */
  stderr?: string;
  gitEnv: string[];
}

export function recordAgentFailure(agent: string, err: unknown, brief?: { launchId?: string; taskId?: string }): void {
  const file = process.env['FAKE_AGENT_FAILURES'];
  if (!file) return;
  const stderr = (err as { stderr?: unknown } | undefined)?.stderr;
  const rec: AgentFailure = {
    agent,
    pid: process.pid,
    ...(brief?.launchId ? { launchId: brief.launchId } : {}),
    ...(brief?.taskId ? { taskId: brief.taskId } : {}),
    error: String(err),
    ...(stderr ? { stderr: String(stderr) } : {}),
    gitEnv: Object.keys(process.env)
      .filter((k) => k.startsWith('GIT_'))
      .sort(),
  };
  try {
    appendFileSync(file, `${JSON.stringify(rec)}\n`);
  } catch {
    // The record is a diagnostic only; the agent's own failure (stderr, exit 1) stands either way.
  }
}

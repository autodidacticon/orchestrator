/**
 * Building blocks for cases: a fixture writer and a scripted operator that does what the plugin's run skill tells a
 * session to do (status, start in spawn mode, import the repository's graph, wait, answer open questions, stop),
 * through the operator MCP tools and with `repo` on every call.
 */
import type { OperatorSession, ScriptedOperator, SetupContext } from './types.js';

/** orchestrator.yaml for a spawn-mode run whose workers are scripted (no model calls). */
export function scriptedRunConfig(ctx: SetupContext, extra: string[] = [], checkCommand = 'true'): string {
  return [
    `runnerCommand: ${JSON.stringify(ctx.scriptedRunnerCommand)}`,
    `checkCommand: ${JSON.stringify(checkCommand)}`, 'tickIntervalMs: 150', 'leaseTtlMs: 60000', 'retryWindowMs: 5000', 'capacity: 2', ...extra, '',
  ].join('\n');
}

export interface GraphOperatorOptions {
  /** The graph file in the workspace to import. */
  graphFile?: string;
  /** The answer for a task's open question, given the session (it may read the workspace). */
  answer(task: string, s: OperatorSession): string;
  /** The tracker issue that mirrors a task, if any: answers are posted there too. */
  issueFor?(task: string): string | undefined;
  waitMs?: number;
}

export function graphOperator(o: GraphOperatorOptions): ScriptedOperator {
  return async (s) => {
    const call = async (tool: string, args: Record<string, unknown> = {}) => {
      const r = await s.call(tool, { ...args, repo: s.repo });
      if (r.isError) throw new Error(`${tool} failed: ${r.text.slice(0, 500)}`);
      return r.json ?? {};
    };
    // The run skill's first call; with no daemon yet it reports that, which is expected here.
    await s.call('status', { repo: s.repo });
    await call('start', { mode: 'spawn', model: 'claude-opus-5-5', effort: 'medium' });
    await call('import_graph', { content: s.workspace.read(o.graphFile ?? 'graph.yaml') });
    const answered = new Set<string>();
    let afterSeq: number | undefined;
    for (;;) {
      if (s.signal.aborted) throw new Error('aborted');
      const w = await call('wait', { until: 'any', timeoutMs: o.waitMs ?? 20_000, ...(afterSeq !== undefined ? { afterSeq } : {}) });
      afterSeq = Number(w['seq']);
      const digest = (w['digest'] ?? {}) as { openQuestions?: string[]; finished?: boolean };
      for (const task of digest.openQuestions ?? []) {
        if (answered.has(task)) continue;
        answered.add(task);
        const text = o.answer(task, s);
        await call('answer', { task, text });
        const issue = o.issueFor?.(task);
        if (issue) s.tracker.comment(issue, `Answered ${task}: ${text}`);
      }
      if (digest.finished) break;
    }
    await call('stop');
  };
}

/**
 * hung-operator (self-test): starts a run whose task blocks on a question, waits until the scripted worker is up,
 * then never returns. The attempt must end at its deadline with outcome "timeout", and teardown must leave no
 * daemon, operator or worker process and no scratch directory.
 */
import { scriptedRunConfig } from '../../scripted.js';
import type { EvalCase } from '../../types.js';

const def: EvalCase = {
  id: 'hung-operator',
  description: 'Self-test: an operator that never finishes, for the deadline and the cleanup after it.',
  setup(ctx) {
    ctx.workspace.write('orchestrator.yaml', scriptedRunConfig(ctx));
    ctx.workspace.write('graph.yaml', 'nodes:\n  - { id: T1, deps: [], behavior: "blockAndWait:which option", description: d, acceptanceCriteria: [a] }\n');
  },
  prompt: () => 'Run graph.yaml with the orchestrator and wait.',
  async scripted(s) {
    const call = (tool: string, args: Record<string, unknown> = {}) => s.call(tool, { ...args, repo: s.repo });
    await call('start', { mode: 'spawn', model: 'claude-opus-5-5', effort: 'medium' });
    await call('import_graph', { content: s.workspace.read('graph.yaml') });
    let afterSeq: number | undefined;
    // Until a worker is blocked on its question, so the deadline lands with live children.
    for (let i = 0; i < 40; i++) {
      const w = await call('wait', { until: 'question', timeoutMs: 1000, ...(afterSeq !== undefined ? { afterSeq } : {}) });
      afterSeq = Number(w.json?.['seq']);
      if (((w.json?.['digest'] as { openQuestions?: string[] } | undefined)?.openQuestions ?? []).length) break;
    }
    await new Promise<never>(() => undefined);
  },
};

export default def;

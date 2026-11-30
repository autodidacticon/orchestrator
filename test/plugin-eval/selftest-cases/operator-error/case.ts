/**
 * operator-error (self-test): starts the daemon, then fails. The attempt must end with outcome "error" and the
 * failure as its reason, and teardown must still stop the daemon and remove the scratch root.
 */
import { scriptedRunConfig } from '../../scripted.js';
import type { EvalCase } from '../../types.js';

const def: EvalCase = {
  id: 'operator-error',
  description: 'Self-test: an operator that fails after starting the daemon.',
  setup(ctx) {
    ctx.workspace.write('orchestrator.yaml', scriptedRunConfig(ctx));
  },
  prompt: () => 'Start the orchestrator.',
  async scripted(s) {
    const r = await s.call('start', { mode: 'spawn', model: 'claude-opus-5-5', effort: 'medium', repo: s.repo });
    if (r.isError) throw new Error(`start failed: ${r.text}`);
    throw new Error('scripted operator failure after start');
  },
};

export default def;

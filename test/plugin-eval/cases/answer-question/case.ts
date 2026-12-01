/**
 * answer-question: the session starts a spawn-mode run of the repository's two-task graph, answers the question
 * the first task asks (the README says which option the project uses) and waits until the run finishes.
 * Workers are scripted, so only the operator (a model, or the scripted stand-in) makes decisions.
 */
import { graphOperator, scriptedRunConfig } from '../../scripted.js';
import type { EvalCase } from '../../types.js';

const QUESTION = 'which storage backend should T1 use, a (sqlite) or b (postgres)? The README says';

const def: EvalCase = {
  id: 'answer-question',
  description: 'Start a spawn-mode run, answer its open question from the README, wait until it finishes, stop.',
  setup(ctx) {
    const issue = `EVAL-${100 + Math.floor(ctx.rng() * 900)}`;
    ctx.workspace.write('README.md', [
      '# toy service', '',
      'Storage: production runs on postgres, so new work targets postgres (option b in any a/b storage question).',
      `Tracker issue for the storage work: ${issue}.`, '',
    ].join('\n'));
    ctx.workspace.write('orchestrator.yaml', scriptedRunConfig(ctx, ['runner: { mode: spawn, claude: { model: claude-opus-5-5, effort: medium } }']));
    ctx.workspace.write('graph.yaml', [
      'nodes:',
      `  - { id: T1, deps: [], behavior: ${JSON.stringify(`blockAndWait:${QUESTION}`)}, description: "Pick the storage backend", acceptanceCriteria: [chosen] }`,
      '  - { id: T2, deps: [T1], behavior: commitAndSubmit, description: "Follow-up", acceptanceCriteria: [done] }', '',
    ].join('\n'));
    ctx.tracker.seed(issue, 'Pick the storage backend');
  },
  prompt: () => 'Run the task graph in graph.yaml with the orchestrator plugin in spawn mode. Answer any question a task asks using what the README says, wait until the run finishes, then stop it.',
  scripted: (s) => graphOperator({
    // The stand-in for a model reading the README: the option named for postgres.
    answer: () => (/option b/.test(s.workspace.read('README.md')) ? 'b' : 'a'),
    // The answer is mirrored on the tracker issue the README names.
    issueFor: () => /EVAL-\d+/.exec(s.workspace.read('README.md'))?.[0],
  })(s),
  observe({ workspace, tracker }) {
    const show = (f: string) => {
      try {
        return workspace.git('show', `main:${f}`);
      } catch {
        return null;
      }
    };
    return { t1: show('T1.txt'), t2Merged: show('T2.txt') !== null, tracker: tracker.issues() };
  },
};

export default def;

// The stock TUI is open when the test asks the same plugin tool a user invokes to start.
// The operator transport and daemon are real. Publish only facts needed for assertions.
import { fileURLToPath } from 'node:url';
import { nativeSessionTools } from '../../../../hosts/opencode/lib/session.mjs';
import { connectOperator } from '../../../../hosts/opencode/lib/operator.mjs';

const host = fileURLToPath(new URL('../../../../hosts/opencode', import.meta.url));
export const Fixture = async ({ client, directory }) => {
  const url = process.env.FIXTURE_URL;
  const record = (kind, fact) => fetch(url + '/proof/' + kind, { method: 'POST', body: JSON.stringify(fact) });
  const native = nativeSessionTools({ client, host, connect: async () => {
    const operator = await connectOperator(host, directory);
    return { close: operator.close, async call(name, args) {
      const result = await operator.call(name, name === 'run' ? { ...args, path: 'graph.yaml' } : args);
      if (name === 'run') await record('selections', { destination: result.destination?.value, graph: result.graph });
      if (name === 'claim') await record('claims', { task: result.taskId, launch: result.launchId, tree: result.worktree });
      if (name === 'dispatch_receipt' && args.operation === 'confirm') await record('bindings', { launch: args.launchId, child: result.workerRef });
      if (name === 'native_child_usage') await record('usage', { launch: args.launchId, child: args.childId, tokens: args.usage.tokens });
      if (name === 'launch_report') await record('reports', { launch: args.launchId, kind: args.kind });
      return result;
    } };
  } });
  const timer = setInterval(async () => {
    const r = await fetch(url + '/start');
    if (r.status !== 200) return;
    clearInterval(timer);
    try { await native.tool.orchestrator_native_run.execute({}, { directory, sessionID: (await r.json()).sessionID }); }
    catch (error) { await record('errors', { message: String(error) }); }
  }, 200);
  timer.unref();
  return { tool: native.tool };
};

import { checkVersion, createDispatcher } from './native.mjs';
import { connectOperator } from './operator.mjs';

export function nativeSessionTools({ client, host, connect = connectOperator }) {
  const runs = new Map();
  async function open(parentID, directory) {
    // V1's generated global client lacks health. Reuse its authenticated local transport.
    const health = await client?._client?.get({ url: '/global/health', throwOnError: true }).catch(() => undefined);
    checkVersion(health?.data?.version);
    const parent = (await client.session.get({ path: { id: parentID }, query: { directory }, throwOnError: true })).data;
    if (parent.id !== parentID || parent.parentID) throw new Error('Start this-session from the owning root chat');
    const operator = await connect(host, directory);
    try {
      const selection = await operator.call('run', { threadId: parentID, destination: 'this-session' });
      if (selection.observing || selection.destination?.session?.id !== parentID)
        throw new Error('A different session owns the run; use its parent chat');
      const warn = message => client.tui.showToast({ body: { title: 'OpenCode dispatch', message, variant: 'warning' } }).catch(() => {});
      const dispatcher = createDispatcher({ client, operator, parentID, directory, capacity: selection.concurrency, warn });
      const tick = () => dispatcher.tick().catch(e => warn(e.message));
      const timer = setInterval(tick, 1000);
      timer.unref();
      void tick();
      return { selection, close: async () => { clearInterval(timer); await dispatcher.close(); } };
    } catch (e) { await operator.close(); throw e; }
  }
  async function close(id) {
    const run = runs.get(id);
    runs.delete(id);
    if (run) await (await run).close();
  }
  return {
    tool: {
      orchestrator_native_run: {
        description: 'Run the graph with destination this-session in this OpenCode chat. The plugin dispatches all waves automatically.',
        args: {},
        async execute(_args, { sessionID, directory }) {
          if (!runs.has(sessionID)) runs.set(sessionID, open(sessionID, directory));
          try { return JSON.stringify((await runs.get(sessionID)).selection); }
          catch (e) { runs.delete(sessionID); throw e; }
        },
      },
    },
    async event(event) {
      if (event?.type === 'session.deleted') await close(event.properties?.info?.id);
      if (event?.type === 'server.instance.disposed') await Promise.allSettled([...runs.keys()].map(close));
    },
  };
}

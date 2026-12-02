import { afterEach, describe, expect, it } from 'vitest';
import { makeSlice, single, type SliceHarness } from './harness.js';

/** A concurrent reload must not expose a new file timestamp paired with the previous revision. */
let h: SliceHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

describe('graph import with a reload alongside', () => {
  it('an import that is adopted is answered accepted', async () => {
    h = await makeSlice({ graph: single('hang'), fileGraph: true });
    await h.orch.tick();
    const src = h.orch.graphSource;
    const poll = src.poll.bind(src);
    let armed = true;
    let other: Promise<void> | undefined;
    src.poll = async (known) => {
      if (!armed) return poll(known);
      armed = false;
      // Let a tick observe the new file timestamp before the route polls the same file.
      const seen = (src as unknown as { lastMtime: number }).lastMtime;
      other = h!.orch.loadGraph();
      for (let i = 0; i < 1000 && (src as unknown as { lastMtime: number }).lastMtime === seen; i++) await new Promise((r) => setImmediate(r));
      return poll(known);
    };
    const res = await fetch(`${h.orch.apiBaseUrl}/v1/graph`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodes: [{ id: 'T1', deps: [], behavior: 'hang' }, { id: 'T2', deps: ['T1'], behavior: 'commitAndSubmit' }] }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    await other;
    // Either way the written graph is active once both reloads are over.
    expect(h.orch.graph().rev).toBe(body['rev']);
    expect(body).toMatchObject({ accepted: true, reasons: [] });
  });
});

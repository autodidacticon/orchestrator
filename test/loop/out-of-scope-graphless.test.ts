/**
 * #287: before a graph loads, the status and the wait digest both carry an empty `outOfScope` list.
 * See specs/operator-control "Status report: out-of-scope files" and specs/operator-mcp "Wait digest: outOfScope".
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Orchestrator } from '../../src/loop/orchestrator.js';
import { digestOf, registerOperatorRoutes } from '../../src/operator/routes.js';
import { makeHarness, type Harness } from './harness.js';

let h: Harness | undefined;
afterEach(() => {
  h?.cleanup();
  h = undefined;
});

describe('out-of-scope list without a graph', () => {
  it('is empty in the status route and the digest', async () => {
    h = makeHarness();
    const bare = new Orchestrator({ store: h.store, config: h.orch.config, graphSource: h.source, runner: h.runner, workspace: h.workspace, verifier: h.verifier, clock: () => h!.now.value });
    expect(bare.hasGraph()).toBe(false);
    const routes: Array<{ method: string; pattern: RegExp; handler: (req: never, body: Record<string, unknown>, params: string[]) => Promise<{ body: unknown }> }> = [];
    registerOperatorRoutes({ addRoute: (method: string, pattern: RegExp, handler: never) => routes.push({ method, pattern, handler }) } as never, bare);
    const status = routes.find((r) => r.method === 'GET' && r.pattern.test('/v1/status'))!;
    expect(((await status.handler({} as never, {}, [])).body as Record<string, unknown>)['outOfScope']).toEqual([]);
    expect(digestOf(bare)['outOfScope']).toEqual([]);
  });
});

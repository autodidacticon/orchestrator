/** See specs/destination-dispatch. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Data = Record<string, any>;
type Hook = (host: Data, event: Data, next: (e: Data) => unknown) => Promise<Data>;
const model = 'claude-sonnet-4-6';
const runner = 'claude-code';
const repo = '/fixture';
const next = vi.fn(() => ({ passed: true }));
const offer = (taskId: string) => ({ taskId, launchId: taskId, offerId: taskId, claim: 'exact', receiptKey: 'private-' + taskId });

async function fixture() {
  const hooks: Record<string, Hook> = {};
  const mod = await import(new URL('../../hosts/claude-code/hooks/native-dispatch.js', import.meta.url).href);
  mod.register((name: string, hook: Hook) => { hooks[name] = hook; });
  const bindings = new Map<string, string>();
  const began = new Set<string>();
  const claims = new Map<string, string>();
  const state = new Map<string, unknown>();
  const offers: Data[] = [offer('A'), offer('B')];
  const calls: Array<[string, Data]> = [];
  let tick: () => void = () => {};
  let deny = false;
  const response = async (tool: string, args: Data) => {
    expect(args.repo).toBe(repo);
    calls.push([tool, args]);
    if (tool === 'run') return { destination: { session: { host: runner, id: 'session' } } };
    if (tool === 'dispatch_ready') return { offers: offers.splice(0), verdict: 'standby' };
    if (tool === 'claim') {
      claims.set(args.offerId, 'live');
      return { launchId: args.offerId, token: 'token', taskId: args.offerId, model, runner, effort: 'medium',
        worktree: '/trees/' + args.offerId, briefPath: '/trees/' + args.offerId + '/.orchestrator/brief.json' };
    }
    if (tool === 'dispatch_receipt') {
      if (args.operation === 'begin') {
        if (began.has(args.launchId)) return { action: 'reconcile' };
        began.add(args.launchId);
        return { action: 'spawn' };
      }
      bindings.set(args.launchId, args.workerRef);
      return { action: 'observe' };
    }
    if (tool === 'native_child_status') return { native: { child: bindings.get(args.launchId) }, state: claims.get(args.launchId), model };
    if (tool === 'release') claims.set(args.launchId, 'ended');
    return {};
  };
  const host = {
    mcp: { call: async (_s: string, tool: string, args: Data) => ({ content: [{ type: 'text', text: JSON.stringify({ status: 200, ...await response(tool, args) }) }] }) },
    store: { get: async (k: string) => state.get(k), set: async (k: string, v: unknown) => state.set(k, v) },
    session: { version: async () => ({ version: '2.1.333' }), root: async () => repo, id: async () => 'session', model: async () => model },
    agent: { limits: async () => ({ concurrent: 2, isBackgroundEnabled: true }), list: vi.fn(async (): Promise<Data[]> => []),
      register: vi.fn(async (d: Data) => ({ agent: 'orchestrator:' + d.name, dispose: async () => {} })),
      spawn: vi.fn(async (d: Data) => deny ? { deny: 'User stopped' } : { agentId: 'native-' + d.description }) },
    clock: { every: (_t: number, cb: () => void) => { tick = cb; return { cancel: () => { tick = () => {}; } }; }, after: (_t: number, cb: () => void) => queueMicrotask(cb) },
    ui: { status: vi.fn() },
  };
  const event = (name: string, input: Data) => hooks[name]!(host, input, next);
  const start = () => event('command.run', { command: 'orchestrator:run', args: '--destination this-session' });
  return { host, start, event, offers, calls, claims, tick: () => tick(), refuse: () => { deny = true; } };
}
beforeEach(() => { vi.resetModules(); next.mockClear(); });

describe('Claude native session dispatcher', () => {
  it('claims and confirms two real worker slots, consumes only its reports and handles a later wave', async () => {
    const f = await fixture();
    await f.start();
    expect(f.host.agent.spawn.mock.calls.map(([d]) => d.cwd)).toEqual(['/trees/A', '/trees/B']);
    expect(f.host.agent.register.mock.calls.map(([d]) => [d.model, d.effort, d.permissionMode])).toEqual([[model, 'medium', undefined], [model, 'medium', undefined]]);
    expect(f.calls.filter(([op]) => op === 'dispatch_receipt').map(([,a]) => a.operation)).toEqual(['begin', 'confirm', 'begin', 'confirm']);
    expect(await f.event('agent.report', { agentId: 'foreign' })).toEqual({ passed: true });
    f.claims.set('B', 'ended');
    f.host.agent.list.mockResolvedValue([{ id: 'native-B', usage: [{ model, input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 }] }]);
    const report = { agentId: 'native-B', status: 'completed' };
    expect(await f.event('agent.report', report)).toHaveProperty('consumed');
    await f.event('agent.report', report);
    expect(f.calls.filter(([op]) => op === 'native_child_usage').map(([,a]) => a.usage.tokens)).toEqual([{ input: 5, output: 1, cachedInput: 3, cacheWriteInput: 4 }]);
    await f.event('agent.report', { agentId: 'native-A', status: 'stopped' });
    expect(f.calls.filter(([op]) => op === 'release').map(([,a]) => [a.launchId, a.keep])).toEqual([['A', true]]);
    expect(f.calls.some(([op]) => op === 'launch_report')).toBe(false);
    f.offers.push(offer('C'));
    f.tick();
    await vi.waitFor(() => expect(f.host.agent.spawn).toHaveBeenCalledTimes(3));
  });
  it('returns a refused spawn, pauses polling work and respects explicit Stop', async () => {
    const f = await fixture();
    f.refuse();
    await f.start();
    expect(f.calls.filter(([op]) => op === 'release')).toHaveLength(1);
    f.tick();
    await f.event('session.stop', {});
    f.offers.push(offer('C'));
    f.tick();
    expect(f.host.agent.spawn).toHaveBeenCalledTimes(1);
  });
  it('reconciles a lost native spawn response by its host task row without spawning again', async () => {
    const f = await fixture();
    f.offers.splice(1);
    f.host.agent.spawn.mockRejectedValueOnce(new Error('Response lost'));
    await f.start();
    f.host.agent.list.mockResolvedValue([{ type: 'orchestrator:worker-A', id: 'actual-A', spawnedBy: 'orchestrator' }]);
    await f.start();
    expect(f.host.agent.spawn).toHaveBeenCalledTimes(1);
    expect(f.calls.filter(([tool, args]) => tool === 'dispatch_receipt' && args.operation === 'confirm').map(([,a]) => a.workerRef)).toEqual(['actual-A']);
  });
  it('passes an unrelated child of the same type and suppresses an owned early report after identity arrives', async () => {
    const f = await fixture();
    f.offers.splice(1);
    let early!: Promise<Data>;
    let foreign!: Promise<Data>;
    f.host.agent.spawn.mockImplementationOnce(async d => {
      early = f.event('agent.report', { subagentType: d.subagentType, agentId: 'native-A' });
      foreign = f.event('agent.report', { subagentType: d.subagentType, agentId: 'foreign' });
      return { agentId: 'native-A' };
    });
    await f.start();
    expect(await early).toHaveProperty('consumed');
    expect(await foreign).toEqual({ passed: true });
    await vi.waitFor(() => expect(f.calls.some(([tool]) => tool === 'release')).toBe(true));
  });
  it('keeps a pending negotiated claim private and passes the bound profile to the native type', async () => {
    const f = await fixture();
    f.offers.splice(0, 2, { ...offer('A'), claim: 'negotiated', graphRev: 'g', policyDigest: 'p' });
    const call = f.host.mcp.call;
    let first = true;
    f.host.mcp.call = async (server, tool, args) => {
      if (tool === 'claim' && first) {
        first = false;
        return { content: [{ type: 'text', text: JSON.stringify({ status: 202 }) }] };
      }
      return call(server, tool, args);
    };
    await f.start();
    expect(f.host.agent.spawn).not.toHaveBeenCalled();
    f.tick();
    await vi.waitFor(() => expect(f.host.agent.spawn).toHaveBeenCalledOnce());
    const args = f.calls.find(([op]) => op === 'claim')![1];
    expect(args).toMatchObject({ graphRev: 'g', policyDigest: 'p', claimKey: 'private-A', executionProfile: { runner } });
  });
  it('explains unsupported cwd and leaves the daemon alone', async () => {
    const f = await fixture();
    f.host.session.version = async () => ({ version: '2.1.331' });
    expect((await f.start()).text).toMatch(/cwd support is required/);
    expect(f.calls).toHaveLength(0);
  });
});

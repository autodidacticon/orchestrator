import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const lib = new URL('../../hosts/opencode/lib/native.mjs', import.meta.url).href;
const { checkVersion, createDispatcher } = await import(lib);
const scratch = new Set<string>();
afterEach(() => { for (const root of scratch) rmSync(root, { recursive: true, force: true }); scratch.clear(); });

it.each(['2.4.3', '2.5.0', '1.18.29', undefined])('refuses %s before attachment or worktree access', async version => {
  const { nativeSessionTools } = await import(new URL('../../hosts/opencode/lib/session.mjs', import.meta.url).href);
  const connect = vi.fn();
  const client = { _client: { get: async () => ({ data: { version } }) }, session: { get: vi.fn() } };
  const native = nativeSessionTools({ client, connect });
  await expect(native.tool.orchestrator_native_run.execute({}, { sessionID: 'ses_parent', directory: '/root' }))
    .rejects.toThrow(/quiet automation inherits its directory/);
  expect(connect).not.toHaveBeenCalled();
  expect(client.session.get).not.toHaveBeenCalled();
  expect(() => checkVersion('1.18.30')).not.toThrow();
});

it('fences duplicate tickets, wrong-session completions, and a revoked child before its late final response', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'native-identity-'));
  scratch.add(directory);
  for (const id of ['a', 'b']) mkdirSync(path.join(directory, id));
  const parentID = 'ses_parent';
  const offers = ['a', 'b'].map(id => ({ taskId: id, launchId: id, offerId: id, claim: 'exact' }));
  const bound = new Map<string, string>();
  const reports: Array<Record<string, string>> = [];
  const usage: Array<Record<string, string>> = [];
  let stale = true;
  let revoked = false;
  const call = async (name: string, args: Record<string, string>) => {
    if (name === 'dispatch_ready') return { offers: [...offers, ...offers] };
    if (name === 'claim') return { status: 200, runner: 'opencode', launchId: args.taskId, token: 'token-' + args.taskId,
      native: { coordinator: parentID }, model: 'mock/worker', worktree: path.join(directory, args.taskId!),
      opencode: { permissionRules: { '*': 'deny' } }, brief: {} };
    if (name === 'dispatch_receipt') {
      if (args.operation === 'begin') return { action: 'spawn' };
      bound.set(args.launchId!, args.workerRef!);
      return { action: 'observe', workerRef: args.workerRef };
    }
    if (name === 'native_child_status') return { state: revoked && args.launchId === 'a' ? 'revoked' : 'live',
      native: { coordinator: parentID, child: bound.get(args.launchId!) } };
    if (name === 'launch_report') reports.push(args);
    if (name === 'native_child_usage') usage.push(args);
    return {};
  };
  const session = {
    create: vi.fn(async ({ query, body }) => ({ data: { id: 'ses_' + path.basename(query.directory), directory: query.directory, ...body } })),
    promptAsync: vi.fn(), abort: vi.fn(),
    messages: async ({ path: { id } }: { path: { id: string } }) => {
      const sessionID = stale ? 'ses_stale' : id;
      return { data: [
        { info: { sessionID, role: 'user', id: 'prompt' }, parts: [] },
        { info: { sessionID, parentID: 'prompt', role: 'assistant', time: { completed: 1 }, finish: 'stop', modelID: 'worker', providerID: 'mock' },
          parts: [{ type: 'step-finish', tokens: { input: 2, output: 1 } }, { type: 'text', text: JSON.stringify({
            kind: 'submit', summary: 'done', launchId: 'a', token: 'wrong', seq: 999,
          }) }] },
      ] };
    },
  };
  const client = { session, provider: { list: async () => ({ data: { connected: ['mock'], all: [{ id: 'mock', models: { worker: {} } }] } }) } };
  const dispatcher = createDispatcher({ client, operator: { call }, directory, parentID, capacity: 2, warn: vi.fn() });
  await dispatcher.tick();
  await dispatcher.tick();
  expect(reports).toHaveLength(0);
  expect(usage).toHaveLength(0);
  stale = false;
  revoked = true;
  await dispatcher.tick();
  await dispatcher.tick();
  expect(session.promptAsync).toHaveBeenCalledTimes(2);
  expect(session.abort.mock.calls.map(([arg]) => arg.path.id)).toEqual(['ses_a']);
  expect(usage).toHaveLength(1);
  expect(usage[0]).toMatchObject({ launchId: 'b', childId: 'ses_b' });
  expect(reports).toEqual([{ launchId: 'b', token: 'token-b', seq: 1, kind: 'submit', summary: 'done' }]);
});

it.each([
  ['a typed 429 APIError', { name: 'APIError', data: { statusCode: 429, message: 'Too Many Requests' } }, true],
  ['a typed APIError naming a usage limit', { name: 'APIError', data: { message: 'Usage limit reached for this plan' } }, true],
  ['an untyped error that mentions a rate limit', { name: 'UnknownError', data: { message: 'tool output said rate limit' } }, false],
  ['a typed APIError with another status', { name: 'APIError', data: { statusCode: 500, message: 'server error' } }, false],
])('native completion on %s', async (_name, error, limited) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'native-limit-'));
  scratch.add(directory);
  mkdirSync(path.join(directory, 'a'));
  const parentID = 'ses_parent';
  const calls: Array<[string, Record<string, unknown>]> = [];
  let child = '';
  let releaseAnswer: Record<string, unknown> = { limit: { pool: 'opencode', resetAt: 1 } };
  const call = async (name: string, args: Record<string, unknown>) => {
    calls.push([name, args]);
    if (name === 'dispatch_ready') return { offers: calls.some(([n]) => n === 'claim') ? [] : [{ taskId: 'a', launchId: 'a', offerId: 'a', claim: 'exact' }] };
    if (name === 'claim') return { status: 200, runner: 'opencode', launchId: 'a', token: 'token-a', native: { coordinator: parentID }, model: 'mock/worker', worktree: path.join(directory, 'a'), opencode: { permissionRules: { '*': 'deny' } }, brief: {} };
    if (name === 'dispatch_receipt') {
      if (args.operation === 'begin') return { action: 'spawn' };
      child = String(args.workerRef);
      return { action: 'observe', workerRef: child };
    }
    if (name === 'native_child_status') return { state: 'live', native: { coordinator: parentID, child } };
    if (name === 'release') return releaseAnswer;
    return {};
  };
  const session = {
    create: vi.fn(async ({ query, body }) => ({ data: { id: 'ses_a', directory: query.directory, ...body } })),
    promptAsync: vi.fn(), abort: vi.fn(),
    messages: async () => ({ data: [
      { info: { sessionID: 'ses_a', role: 'user', id: 'prompt' }, parts: [] },
      { info: { sessionID: 'ses_a', parentID: 'prompt', role: 'assistant', time: { completed: 1 }, error, modelID: 'worker', providerID: 'mock' }, parts: [] },
    ] }),
  };
  const client = { session, provider: { list: async () => ({ data: { connected: ['mock'], all: [{ id: 'mock', models: { worker: {} } }] } }) } };
  const dispatcher = createDispatcher({ client, operator: { call }, directory, parentID, capacity: 1, warn: vi.fn() });
  await dispatcher.tick();
  await dispatcher.tick();
  const release = calls.find(([n]) => n === 'release');
  const failure = calls.find(([n, a]) => n === 'launch_report' && a.kind === 'fail');
  expect(Boolean(release)).toBe(limited);
  expect(Boolean(failure)).toBe(!limited);
  if (limited) expect(release![1]).toMatchObject({ launchId: 'a', limit: { detail: expect.any(String) } });
});

it('native OpenCode keeps a child whose limit release the daemon did not record, and drops it once it did', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'native-limit-'));
  scratch.add(directory);
  mkdirSync(path.join(directory, 'a'));
  const parentID = 'ses_parent';
  let answer: Record<string, unknown> = {};
  let child = '';
  const calls: string[] = [];
  const call = async (name: string, args: Record<string, unknown>) => {
    calls.push(name);
    if (name === 'dispatch_ready') return { offers: calls.includes('claim') ? [] : [{ taskId: 'a', launchId: 'a', offerId: 'a', claim: 'exact' }] };
    if (name === 'claim') return { status: 200, runner: 'opencode', launchId: 'a', token: 'token-a', native: { coordinator: parentID }, model: 'mock/worker', worktree: path.join(directory, 'a'), opencode: { permissionRules: { '*': 'deny' } }, brief: {} };
    if (name === 'dispatch_receipt') {
      if (args.operation === 'begin') return { action: 'spawn' };
      child = String(args.workerRef);
      return { action: 'observe', workerRef: child };
    }
    if (name === 'native_child_status') return { state: 'live', native: { coordinator: parentID, child } };
    if (name === 'release') return answer;
    return {};
  };
  const error = { name: 'APIError', data: { statusCode: 429, message: 'Rate limit reached. Please try again in 20s' } };
  const session = {
    create: vi.fn(async ({ query, body }) => ({ data: { id: 'ses_a', directory: query.directory, ...body } })),
    promptAsync: vi.fn(), abort: vi.fn(),
    messages: async () => ({ data: [
      { info: { sessionID: 'ses_a', role: 'user', id: 'prompt' }, parts: [] },
      { info: { sessionID: 'ses_a', parentID: 'prompt', role: 'assistant', time: { completed: 1 }, error, modelID: 'worker', providerID: 'mock' }, parts: [] },
    ] }),
  };
  const client = { session, provider: { list: async () => ({ data: { connected: ['mock'], all: [{ id: 'mock', models: { worker: {} } }] } }) } };
  const dispatcher = createDispatcher({ client, operator: { call }, directory, parentID, capacity: 1, warn: vi.fn() });
  await dispatcher.tick();
  await dispatcher.tick();
  await dispatcher.tick();
  expect(calls.filter((n) => n === 'release')).toHaveLength(2);
  answer = { limit: { pool: 'opencode', resetAt: 1 } };
  await dispatcher.tick();
  await dispatcher.tick();
  expect(calls.filter((n) => n === 'release')).toHaveLength(3);
});

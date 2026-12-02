import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRunWorkflow } from '../../src/operator/run.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/operator/cli.js';
import { reportOf, resolveLayers } from '../../src/runs/resolve.js';
import { repoOfWorktree, repoRunId } from '../../src/runs/runDir.js';
import { defaultConfig } from '../../src/config.js';
import { destinationFacts, remotePoolProblem, readDestination, selectDestination } from '../../src/runs/destination.js';
import { SqliteStore } from '../../src/state/sqlite.js';
import { setRunId, type Attachment } from '../../src/state/store.js';

const identity = { repo: '/test/repository', runId: 'test-run' };
const config = defaultConfig({ repoPath: identity.repo, capacity: 4 });
const owner: Attachment = { id: 'attachment', since: 1, pids: [1], session: { host: 'codex', id: 'session' } };
let store: SqliteStore;
beforeEach(() => {
  store = new SqliteStore(':memory:');
  setRunId(store, identity.runId);
});
afterEach(() => { store.close(); vi.unstubAllGlobals(); });

describe('run destination selection', () => {
  it('refuses a missing native attachment before setting any mode, and records an explicit fallback', () => {
    const request = { ...identity, destination: 'this-session' as const };
    expect(selectDestination(store, config, request)).toMatchObject({ status: 409, body: { code: 'destinationUnavailable', destination: { unavailableReason: expect.any(String) } } });
    expect(readDestination(store)).toBeUndefined();
    expect(store.getKv('runner.mode')).toBeUndefined();
    const result = selectDestination(store, config, { ...request, fallback: 'headless' });
    expect(result).toMatchObject({ status: 200, body: { destination: { requested: 'this-session', value: 'headless', fallback: 'headless' } } });
    expect(store.getKv('runner.mode')).toBe('spawn');
  });

  it('records effective placement independently and preserves the owner on repeated calls', () => {
    store.putAttachment(owner);
    expect(selectDestination(store, config, identity, owner)).toMatchObject({ status: 200, body: { observing: false,
      destination: { ...identity, value: 'this-session', source: 'session', session: owner.session, attachment: owner.id },
      workspaceAccess: 'local', verificationPlacement: 'local', concurrency: 4 } });
    expect(store.getKv('runner.mode')).toBe('pull');
    expect(selectDestination(store, config, identity)).toMatchObject({ status: 200, body: { observing: true, resumed: true } });
    expect(selectDestination(store, config, { ...identity, destination: 'headless' })).toMatchObject({ status: 409, body: { code: 'destinationConflict' } });
    expect(selectDestination(store, config, { ...identity, runId: 'wrong' })).toMatchObject({ status: 409, body: { code: 'runIdentityMismatch' } });
    store.putAttachment({ ...owner, ended: { at: 2, reason: 'closed' } });
    expect(destinationFacts(store, config)).toMatchObject({ destination: { value: 'this-session', unavailableReason: expect.any(String), session: owner.session } });
  });

  it('validates pool workspace access, publication and advertised address before persisting selection', () => {
    const request = { ...identity, destination: 'remote-pool' as const };
    expect(remotePoolProblem(config, true)).toMatch(/runner.access remote/);
    const bad = defaultConfig({ repoPath: identity.repo, apiBaseUrl: 'http://0.0.0.0:8000', prepareCommand: 'true',
      runner: { access: 'remote', kind: 'codex', codex: { commit: 'daemon' } } });
    const reason = remotePoolProblem(bad, false);
    for (const field of ['pushIntegration', 'origin', 'prepareCommand', 'apiBaseUrl', 'commit']) expect(reason).toContain(field);
    expect(selectDestination(store, bad, request, undefined, false)).toMatchObject({ status: 409, body: { code: 'destinationUnavailable' } });
    expect(readDestination(store)).toBeUndefined();
    expect(store.getKv('runner.mode')).toBeUndefined();
  });

  it('selects the configured pool on a standalone client and refuses a changed configuration on resume', () => {
    const pool = defaultConfig({ repoPath: identity.repo, runner: { access: 'remote', destination: 'remote-pool' },
      apiBaseUrl: 'http://fixture.test', git: { pushIntegration: true, originUrl: 'https://fixture.test/repo.git' } });
    expect(selectDestination(store, pool, identity)).toMatchObject({ status: 200, body: { destination: { value: 'remote-pool', source: 'file', pool: identity.runId } } });
    const changed = defaultConfig({ ...pool, runner: { ...pool.runner, mode: undefined, destination: 'headless' } });
    expect(selectDestination(store, changed, identity)).toMatchObject({ status: 409, body: { code: 'destinationConflict' } });
    expect(selectDestination(store, changed, { ...identity, destination: 'remote-pool' })).toMatchObject({ status: 200, body: { resumed: true } });
  });
});

it('runs the CLI through destination-only resume, inline import, repeated file input and a mismatched destination', async () => {
  const repo = await repoOfWorktree(process.cwd());
  const runId = repoRunId(repo).runId;
  setRunId(store, runId);
  const local = defaultConfig({ repoPath: repo });
  const config = reportOf(resolveLayers({ base: local }), 0).config;
  let imports = 0;
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    const request = JSON.parse(String(options.body ?? '{}'));
    if (url.endsWith('/v1/run')) {
      const result = selectDestination(store, local, request);
      return Response.json(result.body, { status: result.status });
    }
    if (url.endsWith('/v1/status')) return Response.json({ config, latestSeq: 0, runner: { mode: 'spawn' }, ...(imports ? { graphRev: 'r' } : {}) });
    expect(url).toMatch(/\/v1\/graph$/);
    expect(request).toEqual({ nodes: [], onlyIfEmpty: true });
    imports++;
    return Response.json({ accepted: true, rev: 'r' });
  });
  const invoke = (...args: string[]) => runCli(['run', '--url', 'http://daemon.test', '--repo', repo, ...args]);
  expect(await invoke('--destination', 'this-session')).toMatchObject({ status: 409, body: { code: 'destinationUnavailable' } });
  expect(await invoke()).toMatchObject({ status: 200, body: { graph: 'missing', destination: { value: 'headless', source: 'default' } } });
  expect(await invoke('--nodes', '[]')).toMatchObject({ status: 200, body: { graph: 'imported' } });
  expect(await invoke('--destination', 'headless', '--path', 'missing')).toMatchObject({ status: 200, body: { graph: 'resumed' } });
  expect(await invoke('--destination', 'remote-pool')).toMatchObject({ status: 409, body: { code: 'destinationConflict' } });
  expect(imports).toBe(1);
});

it('maps legacy defaults, requests clarification for local pull, and rejects contradictory input before a write', () => {
  expect(defaultConfig({ runner: { destination: 'remote-pool' } }).runner.mode).toBe('pull');
  expect(() => defaultConfig({ runner: { mode: 'mixed', destination: 'headless' } })).toThrow('runner.mode conflicts');
  expect(selectDestination(store, config, { ...identity, mode: 'pull', destination: 'headless' }).status).toBe(409);
  expect(selectDestination(store, config, { ...identity, mode: 'pull' }, owner)).toMatchObject({ status: 409, body: { code: 'destinationRequired' } });
  expect(store.getKv('runner.mode')).toBeUndefined();
  expect(selectDestination(store, config, { ...identity, mode: 'spawn' }, owner)).toMatchObject({ status: 200, body: { destination: { value: 'headless', source: 'legacy' } } });
  expect(selectDestination(store, config, { ...identity, mode: 'pull' }).status).toBe(409);
});

it('maps a persisted remote pull override to the remote pool', () => {
  store.setKv('runner.mode', 'pull');
  const remote = defaultConfig({ repoPath: identity.repo, runner: { access: 'remote' }, apiBaseUrl: 'https://pool.test',
    git: { pushIntegration: true, originUrl: 'https://pool.test/repo.git' } });
  expect(selectDestination(store, remote, identity, owner)).toMatchObject({ status: 200, body: { destination: { value: 'remote-pool', source: 'legacy' } } });
});

it('keeps legacy remote workers eligible between waves of an existing pull run', () => {
  store.setKv('runner.mode', 'pull');
  store.setSnapshot('accepted', 'nodes: []');
  const remote = defaultConfig({ repoPath: identity.repo, runner: { access: 'remote', destination: 'remote-pool' },
    apiBaseUrl: 'https://pool.test', git: { pushIntegration: true, originUrl: 'https://pool.test/repo.git' } });
  expect(selectDestination(store, remote, identity)).toMatchObject({ status: 200,
    body: { legacyRouting: { mode: 'pull', equivalentDestination: 'remote-pool' } } });
  expect(readDestination(store)).toBeUndefined();
});

it('reopens an old SQLite store twice without changing its held or running launch', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'legacy-routing-'));
  const file = path.join(dir, 'store.db');
  const db = new SqliteStore(file);
  setRunId(db, identity.runId);
  db.setKv('runner.mode', 'pull');
  const row = { launchId: 'parked', taskId: 'a', attempt: 1, launchNo: 1, token: 'p', branch: 'task/a',
    worktree: '/existing/a', baseSha: 'base', graphRev: 'rev', createdAt: 1, claimableAt: 20, status: 'claimable' as const };
  db.createLaunch(row);
  db.createLaunch({ ...row, launchId: 'working', taskId: 'b', token: 'b', status: 'live', worker: { id: 'old-shell', claimedAt: 30 } });
  const original = db.listLaunches();
  db.close();
  try {
    for (let i = 0; i < 2; i++) {
      const restarted = new SqliteStore(file);
      try {
        expect(selectDestination(restarted, config, { ...identity, destination: 'this-session' }, owner).status).toBe(409);
        expect(selectDestination(restarted, config, identity, owner)).toMatchObject({ status: 200, body: { legacyRouting: { mode: 'pull' } } });
        expect(restarted.listLaunches()).toEqual(original);
        expect(readDestination(restarted)).toBeUndefined();
      } finally { restarted.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('new plugin reports an older daemon without importing the graph or issuing mode changes', async () => {
  const repo = await repoOfWorktree(process.cwd());
  const call = vi.fn(async () => ({ status: 404, body: { error: 'not found' } }));
  const run = createRunWorkflow({}, true);
  expect(await run({ nodes: [], destination: 'remote-pool' }, { repo: async () => repo, call }, 'http://old-daemon')).toMatchObject({
    status: 409, body: { code: 'destinationProtocolUnsupported' },
  });
  expect(call.mock.calls).toEqual([['POST', '/v1/run', expect.objectContaining({ destination: 'remote-pool' })]]);
});

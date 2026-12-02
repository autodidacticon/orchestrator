import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { DEFAULT_CLAUDE_COMMAND, DEFAULT_OPENCODE_COMMAND } from '../../src/runner/command.js';
import { pidAlive } from '../../src/runner/subprocess.js';
import { stopDaemon } from '../../src/runs/lifecycle.js';
import { runPaths } from '../../src/runs/runDir.js';
import { SqliteStore } from '../../src/state/sqlite.js';
import { recordDestination } from '../fixtures/destinations/evidence.js';
import { fakeCodexCommand, gitIn, makeRepo, tsxLoader } from '../slice/harness.js';

const cli = fileURLToPath(new URL('../../src/operator/cli.ts', import.meta.url));
const fixture = fileURLToPath(new URL('../agents/headless-provider.ts', import.meta.url));
const until = (check: () => void) => vi.waitFor(check, { timeout: 30_000, interval: 100 });
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

it('runs an unattended headless graph through all three adapters and resumes the same workers', async () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'headless-run-')));
  const repo = realpathSync(makeRepo(dir));
  const env = { PATH: process.env.PATH, HOME: dir, ORCH_HOME: dir, FIXTURE_DIR: dir,
    ORCH_OPERATOR_TOKEN: 'fixture-operator', ORCH_WORKER_TOKEN: 'fixture-worker' };
  const paths = runPaths(repo, env);
  const agent = `node --import "${tsxLoader}" "${fixture}"`;
  const config = { capacity: 2, checkCommand: 'true', tickIntervalMs: 100,
    runnerCommand: DEFAULT_CLAUDE_COMMAND.replace(/^claude/, agent + ' claude-code'),
    runner: { env: ['FIXTURE_DIR'], codex: { command: fakeCodexCommand },
      opencode: { command: DEFAULT_OPENCODE_COMMAND.replace(/^opencode/, agent + ' opencode') } } };
  writeFileSync(path.join(repo, 'orchestrator.yaml'), JSON.stringify(config));
  const invoke = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    ['--import', tsxLoader, cli, ...args, '--repo', repo], { cwd: repo, env, timeout: 30_000 })).stdout);
  const run = (...args: string[]) => invoke('run', '--destination', 'headless', ...args);
  const nodes = [
    { id: 'A', runner: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high', behavior: `submitOnSignal:${dir}/releaseA` },
    { id: 'B', runner: 'codex', model: 'gpt-6-astra', effort: 'medium', behavior: `submitOnSignal:${dir}/releaseB` },
    { id: 'C', runner: 'opencode', model: 'opencode/big-pickle', effort: 'low', deps: ['A', 'B'] },
  ].map(node => ({ ...node, description: 'Write one task file', acceptanceCriteria: ['Task file exists'] }));
  let store: SqliteStore | undefined;
  try {
    expect(await run('--nodes', JSON.stringify(nodes))).toMatchObject({ graph: 'imported', mode: 'spawn', concurrency: 2, destination: { value: 'headless' } });
    const db = store = new SqliteStore(path.join(paths.runDir, 'store.sqlite'));
    const launches = (id: string) => db.listLaunches({ taskId: id });
    const first = (id: string) => launches(id)[0]!;
    await until(() => {
      expect(first('A')?.pid).toBeTruthy();
      expect(first('B')?.pid).toBeTruthy();
      expect(json(path.join(dir, first('A').launchId + '.json')).argv).toEqual(expect.arrayContaining(['--model', 'claude-sonnet-5-5', '--effort', 'high', '--permission-mode', 'acceptEdits']));
      expect(json(path.join(first('B').worktree, '.orchestrator/fake-codex-args.json'))).toMatchObject({
        cwd: first('B').worktree, model: 'gpt-6-astra', sandbox: 'workspace-write', overrides: { model_reasoning_effort: 'medium' } });
    });
    const a = first('A');
    const b = first('B');
    expect(launches('C')).toHaveLength(0);
    expect(await run('--path', 'never-read.yaml')).toMatchObject({ graph: 'resumed', resumed: true });
    // The first CLI already exited. Stop just the daemon, then lose A after it committed some work.
    expect(await stopDaemon({ repo, env })).toMatchObject({ stopped: true });
    expect(pidAlive(b.pid!)).toBe(true);
    writeFileSync(path.join(a.worktree, 'draft.txt'), 'prior attempt');
    gitIn(a.worktree, 'add', 'draft.txt');
    gitIn(a.worktree, 'commit', '-qm', 'Work completed before process loss');
    process.kill(-a.pid!, 'SIGKILL');
    await until(() => expect(pidAlive(a.pid!)).toBe(false));
    expect(await run()).toMatchObject({ graph: 'resumed', resumed: true });
    await until(() => {
      expect(launches('A')).toHaveLength(2);
      expect(launches('A').filter(l => l.status === 'live')).toHaveLength(1);
    });
    expect(launches('B').map(l => l.pid)).toEqual([b.pid]);
    expect(db.getLaunch(a.launchId)).toMatchObject({ endReason: 'recovered-dead', usageUnavailableReason: expect.any(String) });
    expect(gitIn(repo, 'show', a.branch + ':draft.txt')).toBe('prior attempt');
    writeFileSync(path.join(dir, 'releaseA'), 'go');
    await until(() => expect(db.allEntries().get('A')?.status.kind).toBe('done'));
    expect(launches('C')).toHaveLength(0);
    writeFileSync(path.join(dir, 'releaseB'), 'go');
    await until(() => {
      expect(db.allEntries().get('C')?.status.kind).toBe('done');
      expect(db.listLaunches({ status: ['preparing', 'launching', 'live'] })).toHaveLength(0);
    });
    const c = first('C');
    expect(json(path.join(dir, c.launchId + '.json'))).toMatchObject({
      argv: expect.arrayContaining(['-m', 'opencode/big-pickle', '--variant', 'low']),
      permissions: { '*': 'deny', bash: { '*': 'deny', 'git *': 'allow' } } });
    const usage = db.listEvents({ kind: 'launch.usage' });
    expect(usage.map(e => e.taskId).sort()).toEqual(['A', 'B', 'C']);
    expect(usage.map(e => e.payload?.source).sort()).toEqual(['claude-code', 'codex', 'opencode']);
    expect(await invoke('status')).toMatchObject({ finished: true, byStatus: { done: ['A', 'B', 'C'] }, cost: { unmeteredLaunches: 1 } });
    expect(db.listAttachments()).toEqual([]);
    expect(db.listLaunches().every(l => l.worker === undefined)).toBe(true);
    expect(gitIn(repo, 'rev-list', '--count', 'HEAD')).toBe('4');
    recordDestination('headless', db, () => '');
  } finally {
    // Unblock fixtures even if an assertion failed during a daemon outage.
    for (const id of ['A', 'B']) writeFileSync(path.join(dir, 'release' + id), 'go');
    if (existsSync(paths.daemonPid)) await stopDaemon({ repo, env, reap: true });
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

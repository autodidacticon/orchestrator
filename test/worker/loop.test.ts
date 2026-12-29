/**
 * The remote worker loop's settings, its polling with backoff on a fake clock, and its agent command composition.
 * See specs/worker-pool.
 */
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TERMINATION_CALL_MS } from '../../src/worker/http.js';

// A spy around the one substitution function, to show the loop calls it rather than a copy.
vi.mock('../../src/runner/command.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/runner/command.js')>();
  return { ...actual, substitute: vi.fn(actual.substitute), fixedSlots: vi.fn(actual.fixedSlots) };
});

const command = await import('../../src/runner/command.js');
const { Backoff, composeAgentCommand, DEFAULT_WORKER_CACHE, launchState, runWorkerLoop, startOf, statusVerdict, USAGE, workerSettings } = await import('../../src/worker/loop.js');

const settings = (over: Partial<import('../../src/worker/loop.js').WorkerSettings> = {}) => ({
  api: 'http://daemon.test',
  workerId: 'w-1',
  cache: '/nonexistent-cache',
  agent: 'scripted' as const,
  idleExitMs: 0,
  retryWindowMs: 1000,
  backoffMs: 1000,
  backoffMaxMs: 30_000,
  ...over,
});

/** A daemon that never has anything claimable: 404 on claims, `finished` from `finished()` on status. */
function idleDaemon(finished: () => boolean = () => false) {
  const calls: string[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const route = String(url).replace('http://daemon.test', '');
    calls.push(`${init?.method ?? 'GET'} ${route}`);
    if (route === '/v1/claims') return new Response(JSON.stringify({ error: 'nothing is claimable', paused: false }), { status: 404 });
    if (route === '/v1/status') return new Response(JSON.stringify({ finished: finished() }), { status: 200 });
    return new Response('{}', { status: 500 });
  }) as typeof fetch;
  return { fetchFn, calls };
}

/** A fake clock: `sleep` records the delay and advances `now` at once. */
function fakeClock() {
  let t = 1_000_000;
  const delays: number[] = [];
  return { now: () => t, sleep: async (ms: number) => void (delays.push(ms), (t += ms)), delays };
}

describe('worker loop settings', () => {
  it('takes the worker id from POD_NAME, else ORCH_WORKER_ID, else the host name, and applies the defaults', () => {
    const base = { ORCH_API: 'http://d:8080/', ORCH_WORKER_AGENT: 'scripted' };
    expect(workerSettings({ ...base, POD_NAME: 'pod-a', ORCH_WORKER_ID: 'id-b' }, () => 'host-c').workerId).toBe('pod-a');
    expect(workerSettings({ ...base, ORCH_WORKER_ID: 'id-b' }, () => 'host-c').workerId).toBe('id-b');
    expect(workerSettings({ ...base, POD_NAME: '' }, () => 'host-c').workerId).toBe('host-c');
    expect(workerSettings(base, () => 'h')).toEqual({
      api: 'http://d:8080',
      workerId: 'h',
      cache: DEFAULT_WORKER_CACHE,
      agent: 'scripted',
      idleExitMs: 0,
      retryWindowMs: 60_000,
      backoffMs: 1000,
      backoffMaxMs: 30_000,
    });
    expect(DEFAULT_WORKER_CACHE).toBe('/var/cache/orchestrator');
  });

  it('defaults the agent to command, which needs ORCH_WORKER_COMMAND; refuses a missing ORCH_API and malformed values', () => {
    expect(() => workerSettings({ ORCH_API: 'http://d' })).toThrow(/ORCH_WORKER_COMMAND is required/);
    expect(workerSettings({ ORCH_API: 'http://d', ORCH_WORKER_COMMAND: 'agent {brief}' }, () => 'h')).toMatchObject({ agent: 'command', command: 'agent {brief}' });
    expect(() => workerSettings({ ORCH_WORKER_AGENT: 'scripted' })).toThrow(/ORCH_API is required/);
    expect(() => workerSettings({ ORCH_API: 'http://d', ORCH_WORKER_AGENT: 'model' })).toThrow(/ORCH_WORKER_AGENT must be scripted or command/);
    expect(() => workerSettings({ ORCH_API: 'http://d', ORCH_WORKER_AGENT: 'scripted', ORCH_WORKER_IDLE_EXIT_MS: '-1' })).toThrow(/ORCH_WORKER_IDLE_EXIT_MS/);
    expect(workerSettings({ ORCH_API: 'http://d', ORCH_WORKER_AGENT: 'scripted', ORCH_WORKER_CACHE: '/c', ORCH_WORKER_IDLE_EXIT_MS: '5000' }, () => 'h')).toMatchObject({ cache: '/c', idleExitMs: 5000 });
  });
});

describe('polling with nothing claimable', () => {
  it('waits 1, 2, 4 s and doubling up to the 30 s cap, and exits 0 after ORCH_WORKER_IDLE_EXIT_MS', async () => {
    const clock = fakeClock();
    const daemon = idleDaemon();
    const out: string[] = [];
    const code = await runWorkerLoop(settings({ idleExitMs: 120_000 }), { fetch: daemon.fetchFn, sleep: clock.sleep, now: clock.now, out: (l) => out.push(l), err: () => undefined });
    expect(code).toBe(0);
    // 1+2+4+8+16+30+30+30 = 121 s: the first look at or past 120 s of idleness exits.
    expect(clock.delays).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
    expect(out.at(-1)).toBe('worker w-1 idle-exit - -');
    expect(out[0]).toBe('worker w-1 start - -');
    // Every poll is a claim with access remote, then a status read.
    expect(daemon.calls.filter((c) => c === 'POST /v1/claims')).toHaveLength(9);
    expect(daemon.calls.filter((c) => c === 'GET /v1/status')).toHaveLength(9);
  });

  it('exits 0 as soon as /v1/status says the run is finished', async () => {
    const clock = fakeClock();
    let polls = 0;
    const daemon = idleDaemon(() => ++polls >= 3);
    const out: string[] = [];
    expect(await runWorkerLoop(settings(), { fetch: daemon.fetchFn, sleep: clock.sleep, now: clock.now, out: (l) => out.push(l), err: () => undefined })).toBe(0);
    expect(clock.delays).toEqual([1000, 2000]);
    expect(out.at(-1)).toBe('worker w-1 finished - -');
  });

  it('never exits on idleness with ORCH_WORKER_IDLE_EXIT_MS 0 (the default)', async () => {
    const clock = fakeClock();
    let polls = 0;
    const daemon = idleDaemon(() => ++polls > 40);
    expect(await runWorkerLoop(settings(), { fetch: daemon.fetchFn, sleep: clock.sleep, now: clock.now, out: () => undefined, err: () => undefined })).toBe(0);
    expect(clock.delays).toHaveLength(40);
    expect(clock.delays.slice(5).every((d) => d === 30_000)).toBe(true);
  });

  it('the backoff resets to the first delay after a claim', () => {
    const b = new Backoff(1000, 30_000);
    expect([b.delay(), b.delay(), b.delay()]).toEqual([1000, 2000, 4000]);
    b.reset();
    expect(b.delay()).toBe(1000);
  });

  it('retries a connection failure within ORCH_RETRY_WINDOW_MS, then gives up with the error', async () => {
    const clock = fakeClock();
    let failures = 0;
    const flaky = (async (url: string | URL | Request, init?: RequestInit) => {
      if (failures++ < 3) throw new TypeError('fetch failed');
      return idleDaemon(() => true).fetchFn(url, init);
    }) as typeof fetch;
    expect(await runWorkerLoop(settings({ retryWindowMs: 5000 }), { fetch: flaky, sleep: clock.sleep, now: clock.now, out: () => undefined, err: () => undefined })).toBe(0);
    expect(clock.delays).toEqual([100, 200, 400]);
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const clock2 = fakeClock();
    await expect(runWorkerLoop(settings({ retryWindowMs: 2000 }), { fetch: down, sleep: clock2.sleep, now: clock2.now, out: () => undefined, err: () => undefined })).rejects.toThrow('fetch failed');
    expect(clock2.delays).toEqual([100, 200, 400, 800]);
  });
});

describe('agent command', () => {
  it('fills every placeholder through substitute and fixedSlots from src/runner/command.ts, with the clone as the worktree', () => {
    const subst = vi.mocked(command.substitute);
    const slots = vi.mocked(command.fixedSlots);
    subst.mockClear();
    slots.mockClear();
    const template = 'agent --brief {brief} --json {briefJson} --mcp {mcpConfig} --model {model} --effort {effort} --allowedTools {allowedTools} --in {worktree} {launchId} {taskId} {unknown}';
    const clone = '/cache/repo-abc';
    const claim = { launchId: 'L1', taskId: 'T1', model: 'claude-opus-5-5', effort: 'high', brief: { allowedTools: ['Bash(git:*)', 'mcp__orchestrator__report'] } };
    const cmd = composeAgentCommand(template, claim, clone);
    const orch = path.join(clone, '.orchestrator');
    expect(cmd).toBe(
      `agent --brief ${orch}/brief.md --json ${orch}/brief.json --mcp ${orch}/mcp.json --model claude-opus-5-5 --effort high --allowedTools "Bash(git:*)" "mcp__orchestrator__report" --in ${clone} L1 T1 {unknown}`,
    );
    // The same function every runner composes with, called once for this command.
    expect(subst).toHaveBeenCalledTimes(1);
    expect(subst.mock.calls[0]![0]).toBe(template);
    expect(slots).toHaveBeenCalledWith({ worktree: clone, launchId: 'L1', taskId: 'T1', model: 'claude-opus-5-5', effort: 'high' });
    // The default Claude Code template composes without a slot left over.
    expect(composeAgentCommand(command.DEFAULT_CLAUDE_COMMAND, claim, clone)).not.toMatch(/\{\w+\}/);
  });

  it('an empty allow list and no model or effort fill empty slots', () => {
    expect(composeAgentCommand('a {allowedTools}|{model}|{effort}', { launchId: 'L', taskId: 'T' }, '/c')).toBe('a ||');
  });
});

describe('launch start and state', () => {
  it('starts at carry.interrupted.headSha when the claim carries one, else at the base', () => {
    expect(startOf({ baseSha: 'base' })).toBe('base');
    expect(startOf({ baseSha: 'base', carry: { interrupted: { headSha: 'head' } } })).toBe('head');
  });

  it('reads reported, held or ended from the status', () => {
    const c = { launchId: 'L1', taskId: 'T1' };
    expect(launchState({ byStatus: { submitted: ['T1'] } }, 'w', c)).toBe('reported');
    expect(launchState({ byStatus: { done: ['T1'] } }, 'w', c)).toBe('reported');
    expect(launchState({ byStatus: { running: ['T1'] }, workers: [{ id: 'w', launchId: 'L1' }] }, 'w', c)).toBe('held');
    expect(launchState({ byStatus: { running: ['T1'] }, workers: [{ id: 'w', launchId: 'L2' }] }, 'w', c)).toBe('ended');
    expect(launchState({ byStatus: { failed: ['T1'] } }, 'w', c)).toBe('ended');
  });
});

/** A daemon that hands out a launch on every claim (no repoUrl, so the loop releases it) and records the claim bodies. */
function grantingDaemon() {
  const claims: Array<Record<string, unknown>> = [];
  const routes: string[] = [];
  let n = 0;
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const route = String(url).replace('http://daemon.test', '');
    routes.push(`${init?.method ?? 'GET'} ${route}`);
    if (route === '/v1/claims') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      claims.push(body);
      n++;
      return new Response(JSON.stringify({ ok: true, launchId: `L${n}`, taskId: body['taskId'] ?? `T${n}`, token: 't', branch: `task/T${n}/l1`, baseSha: 'a'.repeat(40) }), { status: 200 });
    }
    if (route.endsWith('/dispatch-receipt')) return new Response(JSON.stringify({ ok: true, action: 'spawn' }), { status: 200 });
    if (route.endsWith('/release')) return new Response(JSON.stringify({ ok: true, outcome: 'unstarted' }), { status: 200 });
    if (route === '/v1/status') return new Response(JSON.stringify({ finished: false, byStatus: {} }), { status: 200 });
    return new Response('{}', { status: 500 });
  }) as typeof fetch;
  return { fetchFn, claims, routes };
}

describe('task filter and launch limit', () => {
  it('reads ORCH_WORKER_TASK and ORCH_WORKER_MAX_LAUNCHES, and refuses a malformed limit', () => {
    const base = { ORCH_API: 'http://d', ORCH_WORKER_AGENT: 'scripted' };
    expect(workerSettings({ ...base, ORCH_WORKER_TASK: ' SMOKE ', ORCH_WORKER_MAX_LAUNCHES: '1' }, () => 'h')).toMatchObject({ task: 'SMOKE', maxLaunches: 1 });
    const none = workerSettings({ ...base, ORCH_WORKER_TASK: '', ORCH_WORKER_MAX_LAUNCHES: '0' }, () => 'h');
    expect(none.task).toBeUndefined();
    expect(none.maxLaunches).toBeUndefined();
    expect(() => workerSettings({ ...base, ORCH_WORKER_MAX_LAUNCHES: '-1' })).toThrow(/ORCH_WORKER_MAX_LAUNCHES/);
    expect(() => workerSettings({ ...base, ORCH_WORKER_MAX_LAUNCHES: 'one' })).toThrow(/ORCH_WORKER_MAX_LAUNCHES/);
  });

  it('ORCH_WORKER_TASK: every claim names that task id, with access remote', async () => {
    const clock = fakeClock();
    const daemon = grantingDaemon();
    expect(await runWorkerLoop(settings({ task: 'SMOKE', maxLaunches: 2 }), { fetch: daemon.fetchFn, sleep: clock.sleep, now: clock.now, out: () => undefined, err: () => undefined })).toBe(0);
    expect(daemon.claims).toEqual([
      { workerId: 'w-1', access: 'remote', taskId: 'SMOKE' },
      { workerId: 'w-1', access: 'remote', taskId: 'SMOKE' },
    ]);
    // Without the setting the claim names no task.
    const any = grantingDaemon();
    await runWorkerLoop(settings({ maxLaunches: 1 }), { fetch: any.fetchFn, sleep: clock.sleep, now: clock.now, out: () => undefined, err: () => undefined });
    expect(any.claims).toEqual([{ workerId: 'w-1', access: 'remote' }]);
  });

  it('ORCH_WORKER_MAX_LAUNCHES: exits 0 after that many launches, without claiming again', async () => {
    const clock = fakeClock();
    const daemon = grantingDaemon();
    const out: string[] = [];
    expect(await runWorkerLoop(settings({ maxLaunches: 3 }), { fetch: daemon.fetchFn, sleep: clock.sleep, now: clock.now, out: (l) => out.push(l), err: () => undefined })).toBe(0);
    expect(daemon.claims).toHaveLength(3);
    // Each launch was worked to its end (here: released, as the claim carried no repoUrl) before the next claim.
    expect(daemon.routes.filter((r) => r.endsWith('/release'))).toEqual(['POST /v1/launches/L1/release', 'POST /v1/launches/L2/release', 'POST /v1/launches/L3/release']);
    expect(out.at(-1)).toBe('worker w-1 max-launches - -');
  });
});

describe('bounded shutdown', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('with retryWindowMs 60000 and a claim in flight that is never answered, exits 0 within TERMINATION_CALL_MS plus 1000 ms of SIGTERM', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const claims: string[] = [];
    // Never answers; rejects once its signal is aborted, as a real fetch to a daemon that holds the connection does.
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      claims.push(String(url));
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }) as typeof fetch;
    const term = new AbortController();
    const out: string[] = [];
    let ended: { code: number; at: number } | undefined;
    void runWorkerLoop(settings({ retryWindowMs: 60_000 }), { fetch: fetchFn, out: (l) => out.push(l), err: () => undefined, termination: term.signal }).then((code) => (ended = { code, at: Date.now() }));
    for (let i = 0; i < 100 && claims.length === 0; i++) await new Promise<void>((r) => setImmediate(r));
    expect(claims).toHaveLength(1);
    const signalAt = Date.now();
    term.abort();
    for (let i = 0; i < TERMINATION_CALL_MS + 1000 && !ended; i += 100) await vi.advanceTimersByTimeAsync(100);
    for (let i = 0; i < 20 && !ended; i++) await new Promise<void>((r) => setImmediate(r));
    expect(ended).toBeDefined();
    expect(ended!.code).toBe(0);
    expect(ended!.at - signalAt).toBeLessThanOrEqual(TERMINATION_CALL_MS + 1000);
    expect(claims.every((u) => u.endsWith('/v1/claims'))).toBe(true);
    expect(out).toContain('worker w-1 terminating - -');
  });
});

describe('runner filter (ORCH_WORKER_RUNNER)', () => {
  const base = { ORCH_API: 'http://d', ORCH_WORKER_AGENT: 'scripted' };

  it('parses one kind or a comma-separated list, refuses a value outside the kinds, and is absent when unset', () => {
    expect(workerSettings({ ...base, ORCH_WORKER_RUNNER: 'claude-code' }, () => 'h').runnerKinds).toEqual(['claude-code']);
    expect(workerSettings({ ...base, ORCH_WORKER_RUNNER: ' codex , opencode ' }, () => 'h').runnerKinds).toEqual(['codex', 'opencode']);
    expect(() => workerSettings({ ...base, ORCH_WORKER_RUNNER: 'gemini' })).toThrow(/ORCH_WORKER_RUNNER/);
    expect(() => workerSettings({ ...base, ORCH_WORKER_RUNNER: 'codex,' })).toThrow(/ORCH_WORKER_RUNNER/);
    expect(workerSettings(base, () => 'h')).not.toHaveProperty('runnerKinds');
    expect(workerSettings({ ...base, ORCH_WORKER_RUNNER: '' }, () => 'h')).not.toHaveProperty('runnerKinds');
    expect(USAGE).toContain('ORCH_WORKER_RUNNER');
  });

  it('one kind is sent as a string, several as a list, beside the task filter', async () => {
    const clock = fakeClock();
    const one = grantingDaemon();
    await runWorkerLoop(settings({ runnerKinds: ['claude-code'], maxLaunches: 2 }), { fetch: one.fetchFn, sleep: clock.sleep, now: clock.now, out: () => undefined, err: () => undefined });
    expect(one.claims).toEqual([
      { workerId: 'w-1', access: 'remote', runner: 'claude-code' },
      { workerId: 'w-1', access: 'remote', runner: 'claude-code' },
    ]);
    const two = grantingDaemon();
    await runWorkerLoop(settings({ runnerKinds: ['codex', 'opencode'], maxLaunches: 1 }), { fetch: two.fetchFn, sleep: clock.sleep, now: clock.now, out: () => undefined, err: () => undefined });
    expect(two.claims).toEqual([{ workerId: 'w-1', access: 'remote', runner: ['codex', 'opencode'] }]);
    const task = grantingDaemon();
    await runWorkerLoop(settings({ runnerKinds: ['claude-code'], task: 'SMOKE', maxLaunches: 1 }), { fetch: task.fetchFn, sleep: clock.sleep, now: clock.now, out: () => undefined, err: () => undefined });
    expect(task.claims).toEqual([{ workerId: 'w-1', access: 'remote', taskId: 'SMOKE', runner: 'claude-code' }]);
  });

  it('a command loop without ORCH_WORKER_RUNNER writes one warning line; with it, or with the scripted agent, none', async () => {
    const warnings = async (over: Partial<import('../../src/worker/loop.js').WorkerSettings>) => {
      const clock = fakeClock();
      const errs: string[] = [];
      await runWorkerLoop(settings(over), { fetch: idleDaemon(() => true).fetchFn, sleep: clock.sleep, now: clock.now, out: () => undefined, err: (t) => errs.push(t) });
      return errs
        .join('')
        .split('\n')
        .filter((l) => l.includes('ORCH_WORKER_RUNNER'));
    };
    const unset = await warnings({ agent: 'command', command: 'true' });
    expect(unset).toHaveLength(1);
    expect(unset[0]).toContain('every runner kind');
    expect(await warnings({ agent: 'command', command: 'true', runnerKinds: ['claude-code'] })).toEqual([]);
    expect(await warnings({ agent: 'scripted' })).toEqual([]);
  });
});

/**
 * A daemon with nothing claimable for this loop whose status carries `workByKind`: `verdicts(now)` gives each kind's
 * verdict at the time of the read (a kind left out is `idle`). Records the time and strongest word of every read.
 */
function verdictDaemon(now: () => number, verdicts: (t: number) => Record<string, string>) {
  const reads: Array<{ t: number; by: Record<string, string> }> = [];
  const fetchFn = (async (url: string | URL | Request) => {
    const route = String(url).replace('http://daemon.test', '');
    if (route === '/v1/claims') return new Response(JSON.stringify({ error: 'nothing is claimable', paused: false }), { status: 404 });
    if (route === '/v1/status') {
      const by = verdicts(now());
      reads.push({ t: now(), by });
      const workByKind: Record<string, unknown> = {};
      for (const k of ['claude-code', 'codex', 'opencode']) workByKind[k] = { verdict: by[k] ?? 'idle', claimable: 0, preparing: 0, working: 0 };
      return new Response(JSON.stringify({ finished: false, workByKind }), { status: 200 });
    }
    return new Response('{}', { status: 500 });
  }) as typeof fetch;
  return { fetchFn, reads };
}

const ALL = (v: string) => ({ 'claude-code': v, codex: v, opencode: v });

describe('work verdict (workByKind)', () => {
  it('exits 0 with finished when the status answers finished for the loop\'s kind', async () => {
    const clock = fakeClock();
    const daemon = verdictDaemon(clock.now, () => ({ codex: 'finished' }));
    const out: string[] = [];
    expect(await runWorkerLoop(settings({ runnerKinds: ['codex'], idleExitMs: 120_000 }), { fetch: daemon.fetchFn, sleep: clock.sleep, now: clock.now, out: (l) => out.push(l), err: () => undefined })).toBe(0);
    expect(out.at(-1)).toBe('worker w-1 finished - -');
    expect(daemon.reads).toHaveLength(1);
  });

  for (const next of ['human', 'stalled', 'paused', 'idle', 'claim']) {
    it(`standby holds the idle limit off for 600 s; then ${next} exits with idle-exit 120 s later`, async () => {
      const clock = fakeClock();
      const start = clock.now();
      const switchAt = start + 600_000;
      const daemon = verdictDaemon(clock.now, (t) => ALL(t < switchAt ? 'standby' : next));
      const out: string[] = [];
      // For claim, every claim still answers 404: the verdict alone never restarts the idle clock.
      expect(await runWorkerLoop(settings({ idleExitMs: 120_000 }), { fetch: daemon.fetchFn, sleep: clock.sleep, now: clock.now, out: (l) => out.push(l), err: () => undefined })).toBe(0);
      expect(out.at(-1)).toBe('worker w-1 idle-exit - -');
      const end = daemon.reads.at(-1)!.t;
      expect(end).toBeGreaterThan(start + 600_000);
      const lastStandby = daemon.reads.filter((r) => r.by['codex'] === 'standby').at(-1)!.t;
      expect(lastStandby).toBeGreaterThanOrEqual(switchAt - 30_000);
      // The first read at or past 120 s after the last standby exits; reads are at most the 30 s backoff cap apart.
      expect(end - lastStandby).toBeGreaterThanOrEqual(120_000);
      expect(end - lastStandby).toBeLessThan(150_000);
      expect(daemon.reads.filter((r) => r.t > lastStandby).every((r) => r.by['codex'] === next)).toBe(true);
    });
  }

  it('task filter: ORCH_WORKER_TASK keeps the plain idle limit under standby, and exits at once on finished', async () => {
    const clock = fakeClock();
    const start = clock.now();
    const daemon = verdictDaemon(clock.now, () => ALL('standby'));
    const out: string[] = [];
    expect(await runWorkerLoop(settings({ task: 'T9', idleExitMs: 120_000 }), { fetch: daemon.fetchFn, sleep: clock.sleep, now: clock.now, out: (l) => out.push(l), err: () => undefined })).toBe(0);
    expect(out.at(-1)).toBe('worker w-1 idle-exit - -');
    expect(clock.now() - start).toBe(121_000);
    const clock2 = fakeClock();
    const done = verdictDaemon(clock2.now, () => ALL('finished'));
    const out2: string[] = [];
    expect(await runWorkerLoop(settings({ task: 'T9', idleExitMs: 120_000 }), { fetch: done.fetchFn, sleep: clock2.sleep, now: clock2.now, out: (l) => out2.push(l), err: () => undefined })).toBe(0);
    expect(out2.at(-1)).toBe('worker w-1 finished - -');
    expect(done.reads).toHaveLength(1);
  });

  it('kinds: the loop reads only its runnerKinds; without a filter, the strongest verdict of the three kinds', async () => {
    const claimFromClaude = { finished: false, workByKind: { 'claude-code': { verdict: 'claim' }, codex: { verdict: 'idle' }, opencode: { verdict: 'idle' } } };
    expect(statusVerdict(claimFromClaude, ['codex', 'opencode'])).toBe('idle');
    expect(statusVerdict(claimFromClaude)).toBe('claim');
    const mixed = { workByKind: { 'claude-code': { verdict: 'idle' }, codex: { verdict: 'human' }, opencode: { verdict: 'standby' } } };
    expect(statusVerdict(mixed)).toBe('standby');
    expect(statusVerdict(mixed, ['codex'])).toBe('human');
    expect(statusVerdict({ finished: true })).toBeUndefined();

    // A standby of claude-code does not hold a codex/opencode loop.
    const clock = fakeClock();
    const start = clock.now();
    const daemon = verdictDaemon(clock.now, () => ({ 'claude-code': 'standby' }));
    const out: string[] = [];
    expect(await runWorkerLoop(settings({ runnerKinds: ['codex', 'opencode'], idleExitMs: 120_000 }), { fetch: daemon.fetchFn, sleep: clock.sleep, now: clock.now, out: (l) => out.push(l), err: () => undefined })).toBe(0);
    expect(out.at(-1)).toBe('worker w-1 idle-exit - -');
    expect(clock.now() - start).toBe(121_000);

    // claude-code answers claim and codex standby: a codex/opencode loop reads standby and stays up, while a loop with no
    // filter reads claim (stronger), which never restarts the idle clock, and leaves at 121 s.
    const clock3 = fakeClock();
    const start3 = clock3.now();
    const held = verdictDaemon(clock3.now, (t) => (t < start3 + 600_000 ? { 'claude-code': 'claim', codex: 'standby' } : ALL('finished')));
    const out3: string[] = [];
    expect(await runWorkerLoop(settings({ runnerKinds: ['codex', 'opencode'], idleExitMs: 120_000 }), { fetch: held.fetchFn, sleep: clock3.sleep, now: clock3.now, out: (l) => out3.push(l), err: () => undefined })).toBe(0);
    expect(out3.at(-1)).toBe('worker w-1 finished - -');
    expect(clock3.now() - start3).toBeGreaterThanOrEqual(600_000);
    const clock4 = fakeClock();
    const start4 = clock4.now();
    const loose = verdictDaemon(clock4.now, () => ({ 'claude-code': 'claim', codex: 'standby' }));
    const out4: string[] = [];
    expect(await runWorkerLoop(settings({ idleExitMs: 120_000 }), { fetch: loose.fetchFn, sleep: clock4.sleep, now: clock4.now, out: (l) => out4.push(l), err: () => undefined })).toBe(0);
    expect(out4.at(-1)).toBe('worker w-1 idle-exit - -');
    expect(clock4.now() - start4).toBe(121_000);

    // Without a filter, finished for one kind is the strongest and ends the loop.
    const clock2 = fakeClock();
    const any = verdictDaemon(clock2.now, () => ({ 'claude-code': 'claim', codex: 'standby', opencode: 'finished' }));
    const out2: string[] = [];
    expect(await runWorkerLoop(settings({ idleExitMs: 120_000 }), { fetch: any.fetchFn, sleep: clock2.sleep, now: clock2.now, out: (l) => out2.push(l), err: () => undefined })).toBe(0);
    expect(out2.at(-1)).toBe('worker w-1 finished - -');
  });

  it('USAGE: the idle limit does not count while work is prepared, worked or verified', () => {
    const line = USAGE.split('\n').find((l) => l.includes('ORCH_WORKER_IDLE_EXIT_MS'));
    expect(line).toContain('prepared, worked or verified');
  });
});

describe('worker token (GH-34)', () => {
  it('criterion 3: ORCH_WORKER_TOKEN is read from the environment and sent on the claim and the status read', async () => {
    const base = { ORCH_API: 'http://daemon.test', ORCH_WORKER_AGENT: 'scripted' };
    expect(workerSettings({ ...base, ORCH_WORKER_TOKEN: ' wtok ' }, () => 'h').workerToken).toBe('wtok');
    expect(workerSettings({ ...base, ORCH_WORKER_TOKEN: '' }, () => 'h').workerToken).toBeUndefined();
    const seen: Array<[string, string | undefined]> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      const route = String(url).replace('http://daemon.test', '');
      seen.push([route, ((init?.headers ?? {}) as Record<string, string>)['authorization']]);
      if (route === '/v1/claims') return new Response(JSON.stringify({ error: 'nothing is claimable' }), { status: 404 });
      return new Response(JSON.stringify({ finished: true }), { status: 200 });
    }) as typeof fetch;
    const clock = fakeClock();
    expect(await runWorkerLoop(settings({ workerToken: 'wtok' }), { fetch: fetchFn, sleep: clock.sleep, now: clock.now, out: () => undefined, err: () => undefined })).toBe(0);
    expect(seen).toEqual([
      ['/v1/claims', 'Bearer wtok'],
      ['/v1/status', 'Bearer wtok'],
    ]);
  });

  it('criterion 3: a claim answered 401 prints claim-refused and exits 1', async () => {
    const fetchFn = (async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })) as unknown as typeof fetch;
    const out: string[] = [];
    const clock = fakeClock();
    expect(await runWorkerLoop(settings(), { fetch: fetchFn, sleep: clock.sleep, now: clock.now, out: (l) => out.push(l), err: () => undefined })).toBe(1);
    expect(out.some((l) => l.includes('claim-refused'))).toBe(true);
  });
});

// provider-profile-equivalence task 4.2: the loop with an execution profile, on a fake daemon. The real-daemon cases
// are in test/provider-profile-equivalence/task-4.2/remote-loop.test.ts.
describe('profile negotiation (provider-profile-equivalence 4.2)', async () => {
  const { boundProfileMismatch, executionProfileOf, MAX_PENDING_REPEATS, planFromPreview, warningLine } = await import('../../src/worker/loop.js');
  const { parseExecutionProfile } = await import('../../src/runner/equivalence.js');
  const raw = { protocol: 1, runner: 'codex', inventory: [{ runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effortControl: { kind: 'levels', levels: ['low', 'medium', 'high'] } }] };
  const parsed = parseExecutionProfile(raw);
  if (!parsed.ok) throw new Error('fixture');
  const profile = parsed.value;
  const KEY = 'unit-claim-key-0123456789';
  type Route = (body: Record<string, unknown>) => { status: number; body: Record<string, unknown> };
  function daemon(routes: Record<string, Route>) {
    const calls: Array<{ route: string; body: Record<string, unknown> }> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      const route = String(url).replace('http://daemon.test', '');
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ route, body });
      const r = routes[route]?.(body) ?? { status: 500, body: {} };
      return new Response(JSON.stringify(r.body), { status: r.status });
    }) as typeof fetch;
    return { fetchFn, calls };
  }
  const preview = (over: Record<string, unknown> = {}) => ({
    status: 200,
    body: {
      ok: true,
      preview: true,
      graphRev: 'g1',
      policyDigest: 'sha256:p',
      negotiation: { requested: true, available: true },
      claimWith: 'negotiated',
      exactRunner: ['codex'],
      verdict: 'claim',
      counts: { claimable: 1, preparing: 0, working: 0 },
      eligible: [{ taskId: 'T1', launchId: 'L1', claim: 'negotiated' }],
      incompatible: [],
      reserved: [],
      ...over,
    },
  });

  it('settings: ORCH_WORKER_EXECUTION_PROFILE (or _FILE) is validated and digested; unset leaves the settings unchanged', () => {
    const base = { ORCH_API: 'http://d', ORCH_WORKER_AGENT: 'scripted' };
    expect(workerSettings(base, () => 'h')).not.toHaveProperty('executionProfile');
    expect(workerSettings({ ...base, ORCH_WORKER_EXECUTION_PROFILE: JSON.stringify(raw) }, () => 'h').executionProfile).toEqual(profile);
    expect(executionProfileOf({ ORCH_WORKER_EXECUTION_PROFILE_FILE: '/p.json' }, undefined, (f) => (f === '/p.json' ? JSON.stringify(raw) : ''))).toEqual(profile);
    expect(() => workerSettings({ ...base, ORCH_WORKER_EXECUTION_PROFILE: '{' })).toThrow(/ORCH_WORKER_EXECUTION_PROFILE must be a JSON execution profile/);
    expect(() => workerSettings({ ...base, ORCH_WORKER_EXECUTION_PROFILE: JSON.stringify({ ...raw, protocol: 2 }) })).toThrow(/not a valid execution profile/);
    expect(() => workerSettings({ ...base, ORCH_WORKER_EXECUTION_PROFILE: JSON.stringify(raw), ORCH_WORKER_RUNNER: 'claude-code' })).toThrow(/names runner codex, outside ORCH_WORKER_RUNNER claude-code/);
    expect(() => workerSettings({ ...base, ORCH_WORKER_EXECUTION_PROFILE: JSON.stringify(raw), ORCH_WORKER_EXECUTION_PROFILE_FILE: '/p' })).toThrow(/not both/);
  });

  it('planFromPreview: own reservation and held launches are claimed again, negotiated first; exact candidates are named', () => {
    expect(planFromPreview(preview().body)).toEqual({ kind: 'negotiated' });
    expect(planFromPreview(preview({ eligible: [], pendingBinding: { bindingId: 'pb-1' }, negotiation: { available: false } }).body)).toEqual({ kind: 'negotiated' });
    expect(planFromPreview(preview({ held: { launchId: 'L1', taskId: 'T1' }, claimWith: 'exact' }).body)).toEqual({ kind: 'negotiated', then: 'exact' });
    expect(planFromPreview(preview({ eligible: [{ taskId: 'T4', claim: 'exact' }] }).body)).toEqual({ kind: 'exact', runner: ['codex'], taskId: 'T4' });
    expect(planFromPreview(preview({ negotiation: { available: false }, claimWith: 'exact', eligible: [{ taskId: 'T3', claim: 'exact' }] }).body)).toEqual({ kind: 'exact', runner: ['codex'] });
    expect(planFromPreview(preview({ eligible: [] }).body)).toEqual({ kind: 'none' });
    // ORCH_WORKER_TASK: only that task's candidate counts, and the plan never names another task.
    const two = preview({ eligible: [{ taskId: 'T4', claim: 'exact' }, { taskId: 'T5', claim: 'negotiated' }] }).body;
    expect(planFromPreview(two, 'T5')).toEqual({ kind: 'negotiated' });
    expect(planFromPreview(two, 'T4')).toEqual({ kind: 'exact', runner: ['codex'] });
    expect(planFromPreview(two, 'T9')).toEqual({ kind: 'none' });
  });

  it('a task-filtered loop keeps naming its own task in the exact claim', async () => {
    const d = daemon({
      '/v1/claims/preview': () => preview({ verdict: 'finished', eligible: [{ taskId: 'T4', claim: 'exact' }, { taskId: 'T7', claim: 'exact' }] }),
      '/v1/claims': () => ({ status: 404, body: {} }),
    });
    const clock = fakeClock();
    expect(await runWorkerLoop(settings({ executionProfile: profile, task: 'T7' }), { fetch: d.fetchFn, sleep: clock.sleep, now: clock.now, out: () => undefined, err: () => undefined, claimKey: KEY })).toBe(0);
    expect(d.calls.find((c) => c.route === '/v1/claims')!.body).toEqual({ workerId: 'w-1', access: 'remote', taskId: 'T7', runner: 'codex' });
  });

  it('features.effortOmission is refused for a command template that would still send an effort', () => {
    const omit = { ...raw, features: { effortOmission: true } };
    const env = { ORCH_API: 'http://d', ORCH_WORKER_EXECUTION_PROFILE: JSON.stringify(omit) };
    expect(() => workerSettings({ ...env, ORCH_WORKER_COMMAND: 'agent --model {model} --effort {effort}' })).toThrow(/features\.effortOmission, but ORCH_WORKER_COMMAND cannot omit the effort: the template carries the \{effort\} slot/);
    expect(() => workerSettings({ ...env, ORCH_WORKER_COMMAND: 'opencode run -m {model}#high' })).toThrow(/inline #variant/);
    expect(workerSettings({ ...env, ORCH_WORKER_COMMAND: 'opencode run -m {model} {brief}' }, () => 'h').executionProfile?.features.effortOmission).toBe(true);
    // Without omission the same template is the legacy contract and is accepted.
    expect(workerSettings({ ...env, ORCH_WORKER_EXECUTION_PROFILE: JSON.stringify(raw), ORCH_WORKER_COMMAND: 'agent --effort {effort}' }, () => 'h').command).toBe('agent --effort {effort}');
  });

  it('boundProfileMismatch and warningLine: only a negotiated binding is checked, against the configured inventory', () => {
    expect(boundProfileMismatch({ runner: 'claude-code', model: 'claude-opus-5-5' }, profile)).toBeUndefined();
    expect(boundProfileMismatch({ runner: 'codex', model: 'gpt-6.2-astra', binding: { target: { runner: 'codex', model: 'gpt-6.2-astra' } } }, profile)).toBeUndefined();
    expect(boundProfileMismatch({ runner: 'codex', model: 'gpt-6.2-sol', binding: { target: { runner: 'codex', model: 'gpt-6.2-sol' } } }, profile)).toMatch(/gpt-6\.2-sol, which is not in this worker's execution profile/);
    expect(boundProfileMismatch({ runner: 'claude-code', model: 'claude-opus-5-5', binding: { target: { runner: 'claude-code', model: 'claude-opus-5-5' } } }, profile)).toMatch(/runner claude-code/);
    expect(warningLine({ target: { runner: 'codex', model: 'gpt-6.2-astra', effort: 'high' } })).toBeUndefined();
    expect(warningLine({ warning: { id: 'pw-1', message: 'translated' }, target: { runner: 'opencode', model: 'openrouter/qwen/qwen3-coder-next', effort: null, effortControl: 'unadjustable', effortAction: 'omit' } })).toBe(
      'pw-1: translated [runs opencode/openrouter/qwen/qwen3-coder-next/no effort (unadjustable, omit)]',
    );
  });

  it('a daemon without the preview route: one warning, then the legacy exact claim body and status read', async () => {
    const d = daemon({
      '/v1/claims/preview': () => ({ status: 404, body: { error: 'not found' } }),
      '/v1/claims': () => ({ status: 404, body: { error: 'nothing is claimable' } }),
      '/v1/status': () => ({ status: 200, body: { finished: true } }),
    });
    let err = '';
    const clock = fakeClock();
    expect(await runWorkerLoop(settings({ runnerKinds: ['codex'], executionProfile: profile }), { fetch: d.fetchFn, sleep: clock.sleep, now: clock.now, out: () => undefined, err: (t) => void (err += t), claimKey: KEY })).toBe(0);
    expect(d.calls.map((c) => c.route)).toEqual(['/v1/claims/preview', '/v1/claims', '/v1/status']);
    expect(d.calls[1]!.body).toEqual({ workerId: 'w-1', access: 'remote', runner: 'codex' });
    expect(err.match(/no claims preview \(an older daemon\)/g)).toHaveLength(1);
  });

  it('a 202 is repeated with the same body after retryAfterMs, at most until the reservation expires; the verdict comes from the preview', async () => {
    const clock = fakeClock();
    let expiresAt = 0;
    let n = 0;
    const d = daemon({
      '/v1/claims/preview': () => preview({ verdict: 'finished' }),
      '/v1/claims': () => {
        expiresAt ||= clock.now() + 2500;
        // The reservation lapsed: the next round's claim finds nothing, and the preview's finished verdict ends the loop.
        if (n++ >= 4) return { status: 404, body: { ok: false, code: 'nothingEligible' } };
        return { status: 202, body: { ok: true, pending: true, launchId: 'L1', taskId: 'T1', bindingId: 'pb-1', expiresAt, retryAfterMs: 1000 } };
      },
    });
    const out: string[] = [];
    expect(await runWorkerLoop(settings({ executionProfile: profile }), { fetch: d.fetchFn, sleep: clock.sleep, now: clock.now, out: (l) => out.push(l), err: () => undefined, claimKey: KEY })).toBe(0);
    const claims = d.calls.filter((c) => c.route === '/v1/claims');
    // Answers at 0, 1, 2 s are before the expiry at 2.5 s; the one at 3 s is past it and the loop stops repeating,
    // backs off, previews again and sends one more claim.
    expect(claims).toHaveLength(5);
    expect(d.calls.filter((c) => c.route === '/v1/claims/preview')).toHaveLength(2);
    for (const c of claims) expect(c.body).toEqual(claims[0]!.body);
    expect(claims[0]!.body).toMatchObject({ workerId: 'w-1', access: 'remote', claimKey: KEY, graphRev: 'g1', policyDigest: 'sha256:p', executionProfile: { digest: profile.digest } });
    expect(clock.delays.slice(0, 3)).toEqual([1000, 1000, 1000]);
    expect(out.filter((l) => l.includes('binding-pending'))).toHaveLength(1);
    expect(d.calls.some((c) => c.route === '/v1/status')).toBe(false);
    expect(MAX_PENDING_REPEATS).toBeGreaterThan(0);
  });

  it('a negotiated 200 whose bound model is not in the profile is released before any agent runs; a held exact launch falls back to the exact claim', async () => {
    let claimed = 0;
    const d = daemon({
      '/v1/claims/preview': () => (claimed ? preview({ verdict: 'finished', eligible: [] }) : preview()),
      '/v1/claims': () =>
        claimed++
          ? { status: 404, body: {} }
          : { status: 200, body: { launchId: 'L1', taskId: 'T1', token: 't', branch: 'b', baseSha: 's', runner: 'codex', model: 'gpt-6.2-sol', binding: { target: { runner: 'codex', model: 'gpt-6.2-sol' }, warning: { id: 'pw-9', message: 'm' } } } },
      '/v1/launches/L1/release': () => ({ status: 200, body: { outcome: 'released' } }),
    });
    const out: string[] = [];
    const clock = fakeClock();
    expect(await runWorkerLoop(settings({ executionProfile: profile }), { fetch: d.fetchFn, sleep: clock.sleep, now: clock.now, out: (l) => out.push(l), err: () => undefined, claimKey: KEY })).toBe(0);
    expect(out.some((l) => l.includes('profile-mismatch L1 T1'))).toBe(true);
    expect(out.some((l) => l.includes('agent-start') || l.includes('profile-warning'))).toBe(false);
    expect(d.calls.find((c) => c.route === '/v1/launches/L1/release')!.body).toMatchObject({ workerId: 'w-1', reason: expect.stringMatching(/cannot execute the bound profile/) });

    const bodies: Array<Record<string, unknown>> = [];
    const held = daemon({
      '/v1/claims/preview': () => preview({ held: { launchId: 'L2', taskId: 'T2' }, claimWith: 'exact', verdict: 'finished' }),
      '/v1/claims': (b) => (bodies.push(b), b['claimKey'] ? { status: 409, body: { ok: false, code: 'workerHoldsLaunch' } } : { status: 404, body: {} }),
    });
    expect(await runWorkerLoop(settings({ executionProfile: profile }), { fetch: held.fetchFn, sleep: clock.sleep, now: clock.now, out: () => undefined, err: () => undefined, claimKey: KEY })).toBe(0);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ claimKey: KEY });
    expect(bodies[1]).toEqual({ workerId: 'w-1', access: 'remote', runner: 'codex' });
  });
});

describe('launchStatusUsable: only consistent ownership fields can say a launch ended', async () => {
  const { launchOwnershipOpen, launchStatusUsable } = await import('../../src/worker/loop.js');
  const claim = { launchId: 'L1', taskId: 'T1' };
  const by = (over: Record<string, string[]>) => ({ running: [], waiting: [], submitted: [], done: [], ...over });
  it('accepts a status that lists the task and the launch consistently', () => {
    expect(launchStatusUsable({ workers: [{ id: 'w-1', launchId: 'L1', taskId: 'T1' }], byStatus: by({ running: ['T1'] }) }, claim, 'w-1')).toBe(true);
    expect(launchStatusUsable({ workers: [], byStatus: by({ submitted: ['T1'] }) }, claim, 'w-1')).toBe(true);
  });
  it('rejects our worker listed without a launch, and our launch held while its task is in no live status', () => {
    expect(launchStatusUsable({ workers: [{ id: 'w-1' }], byStatus: by({ running: ['T1'] }) }, claim, 'w-1')).toBe(false);
    expect(launchStatusUsable({ workers: [{ id: 'w-1', launchId: 'L1', taskId: 'T1' }], byStatus: { ...by({}), blocked: ['T1'] } }, claim, 'w-1')).toBe(false);
  });
  it('leaves ownership open unless the status names another live launch for the task', () => {
    expect(launchOwnershipOpen({ workers: [], byStatus: by({ running: ['T1'] }) }, claim)).toBe(true);
    expect(launchOwnershipOpen({ workers: [{ id: 'w-2', taskId: 'T1' }], byStatus: by({ running: ['T1'] }) }, claim)).toBe(true);
    expect(launchOwnershipOpen({ workers: [], liveLaunches: [{ launchId: 'L1', taskId: 'T1' }], byStatus: by({ running: ['T1'] }) }, claim)).toBe(true);
    expect(launchOwnershipOpen({ workers: [], byStatus: by({ submitted: ['T1'] }) }, claim)).toBe(false);
  });
  it('treats a live launch ID of another launch for the task as a confirmed successor', () => {
    expect(launchOwnershipOpen({ workers: [], liveLaunches: [{ launchId: 'L2', taskId: 'T1' }], byStatus: by({ running: ['T1'] }) }, claim)).toBe(false);
    expect(launchOwnershipOpen({ workers: [{ id: 'w-2', launchId: 'L2', taskId: 'T1' }], byStatus: by({ running: ['T1'] }) }, claim)).toBe(false);
  });
  it('rejects an empty status that lists the task nowhere', () => {
    expect(launchStatusUsable({ workers: [], byStatus: {} }, claim, 'w-1')).toBe(false);
  });
});

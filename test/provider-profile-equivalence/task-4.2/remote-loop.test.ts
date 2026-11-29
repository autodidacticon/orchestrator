/**
 * provider-profile-equivalence task 4.2: the remote worker loop (src/worker/loop.ts) negotiates against a real daemon.
 *
 * - Pull-equivalent remote run, every task prepared for Claude Code, a loop whose execution profile is Codex: the loop
 *   previews, does not stop although workByKind.codex is empty, sends a negotiated claim, repeats the 202 with the same
 *   key until the binding completes, prints the translation warning once before the agent starts, and works the launch
 *   as the bound Codex target. The claim key never reaches its output or the daemon's events.
 * - A lost 200 (the connection drops after the daemon answered) is retried with the same body and gets the same launch.
 * - Equivalence off (the default): a profile-configured loop claims exactly. A Claude profile takes the Claude task with
 *   an exact claim (no negotiation fields recorded); a Codex profile never takes it and leaves on its own verdict.
 * - A loop without a profile sends no preview at all.
 */
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runWorkerLoop, type WorkerSettings } from '../../../src/worker/loop.js';
import { parseExecutionProfile } from '../../../src/runner/equivalence.js';
import { gitIn, makeRepo, makeSlice, type SliceHarness } from '../../slice/harness.js';

const KEY = 'remote-claim-key-4-2-0123456789';
const ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const CODEX = parseExecutionProfile({ protocol: 1, runner: 'codex', inventory: ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-luna'].map((model) => ({ runner: 'codex', author: 'openai', model, effortControl: { kind: 'levels', levels: ALL } })) });
const CLAUDE = parseExecutionProfile({ protocol: 1, runner: 'claude-code', inventory: [{ runner: 'claude-code', author: 'anthropic', model: 'claude-opus-5-5', effortControl: { kind: 'levels', levels: ALL.slice(0, 5) } }] });
if (!CODEX.ok || !CLAUDE.ok) throw new Error('fixture profiles are invalid');
const POLICY = { mode: 'pull-equivalent', allowedTargets: [{ runner: 'claude-code', provider: 'anthropic' }, { runner: 'codex', provider: 'openai' }] };

const harnesses: SliceHarness[] = [];
const loops: Array<{ abort: AbortController; done: Promise<number> }> = [];
afterEach(async () => {
  for (const l of loops.splice(0)) {
    l.abort.abort();
    await l.done.catch(() => undefined);
  }
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function remoteRun(over: { profileEquivalence?: unknown; graph?: string } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-ppe-4-2-')));
  const repo = makeRepo(dir);
  const bare = path.join(dir, 'origin.git');
  gitIn(dir, 'clone', '-q', '--bare', repo, bare);
  const h = await makeSlice({
    graph: over.graph ?? 'nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a], model: claude-opus-5-5, effort: high }\n',
    dir,
    repo,
    config: {
      leaseTtlMs: 60_000,
      apiBaseUrl: 'http://orchestrator.example:8080',
      runner: { mode: 'pull', access: 'remote', claimWindowMs: 60_000, confirmProfile: false, codex: { commit: 'agent' }, ...(over.profileEquivalence ? { profileEquivalence: over.profileEquivalence } : {}) } as never,
      git: { pushIntegration: true, originUrl: bare, fetchIntervalMs: 0 },
      health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 },
    },
  });
  harnesses.push(h);
  await h.orch.tick();
  return { h, dir };
}

interface Call {
  method: string;
  route: string;
  status: number;
  body: Record<string, unknown>;
}

/** The loop in this process, a fetch that records every call and its request body, and a ticker that settles bindings. */
function startLoop(h: SliceHarness, dir: string, over: Partial<WorkerSettings>, opts: { answer?: (method: string, route: string, real: () => Promise<Response>) => Promise<Response> } = {}) {
  const base = h.orch.apiBaseUrl;
  const calls: Call[] = [];
  const out: string[] = [];
  let err = '';
  const realFetch = globalThis.fetch;
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const route = String(url).replace(base, '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const real = () => realFetch(url, init);
    const res = opts.answer ? await opts.answer(method, route, real) : await real();
    calls.push({ method, route, status: res.status, body });
    return res;
  }) as typeof fetch;
  const abort = new AbortController();
  let finished = false;
  const settings: WorkerSettings = { api: base, workerId: 'w-1', cache: path.join(dir, 'cache'), agent: 'scripted', idleExitMs: 0, retryWindowMs: 5000, backoffMs: 50, backoffMaxMs: 400, maxLaunches: 1, ...over };
  const done = runWorkerLoop(settings, { fetch: fetchFn, out: (l) => out.push(l), err: (t) => void (err += t), termination: abort.signal, claimKey: KEY }).finally(() => (finished = true));
  loops.push({ abort, done });
  // The daemon's tick stages and completes a reserved binding.
  void (async () => {
    while (!finished) {
      await h.orch.tick().catch(() => undefined);
      await delay(100);
    }
  })();
  return { out, err: () => err, calls, done };
}

const event = (out: string[], name: string) => out.findIndex((l) => l.split(' ')[2] === name);

describe('task 4.2: the remote worker loop negotiates against a real daemon', () => {
  it('a Codex-profile loop takes a Claude-source task: preview, 202 repeats with one key, one warning before the agent, the bound Codex target', async () => {
    const { h, dir } = await remoteRun({ profileEquivalence: POLICY });
    expect(h.store.listLaunches({ taskId: 'T1' })[0]).toMatchObject({ status: 'claimable', runner: 'claude-code' });
    // The legacy per-kind verdict sees nothing for Codex; the loop must not stop on it.
    expect((h.orch.status() as unknown as { workByKind: Record<string, { claimable: number }> }).workByKind['codex']!.claimable).toBe(0);
    const w = startLoop(h, dir, { runnerKinds: ['codex'], executionProfile: CODEX.value });
    expect(await w.done, w.err()).toBe(0);

    const previews = w.calls.filter((c) => c.route === '/v1/claims/preview');
    expect(previews.length).toBeGreaterThan(0);
    expect(previews[0]!.body).toMatchObject({ workerId: 'w-1', access: 'remote', runner: 'codex', executionProfile: { runner: 'codex', digest: CODEX.value.digest } });
    expect(previews[0]!.body).not.toHaveProperty('claimKey');
    const claims = w.calls.filter((c) => c.route === '/v1/claims');
    expect(claims.map((c) => c.status)).toContain(202);
    expect(claims.at(-1)!.status).toBe(200);
    // Every negotiated claim, the 202 repeats included, carries the same key and profile digest.
    for (const c of claims) expect(c.body).toMatchObject({ claimKey: KEY, executionProfile: { digest: CODEX.value.digest } });
    // The stop rule reads the preview, not status: no status read before the launch was claimed.
    expect(w.calls.slice(0, w.calls.indexOf(claims.at(-1)!)).some((c) => c.route === '/v1/status')).toBe(false);

    const warnings = w.out.filter((l) => l.split(' ')[2] === 'profile-warning');
    expect(warnings).toHaveLength(1);
    expect(event(w.out, 'binding-pending')).toBeGreaterThan(0);
    expect(event(w.out, 'profile-warning')).toBeLessThan(event(w.out, 'agent-start'));
    expect(w.err()).toMatch(/profile-warning: pw-[0-9a-f]+: profile translated from claude-code\/claude-opus-5-5\/high to codex\/gpt-6\.2-astra\/high .*\[runs codex\/gpt-6\.2-astra\/high\]/);
    expect(w.out.some((l) => l.startsWith('worker w-1 report accepted'))).toBe(true);

    const l = h.store.listLaunches({ taskId: 'T1' })[0]!;
    expect(l).toMatchObject({ runner: 'codex', model: 'gpt-6.2-astra', effort: 'high', access: 'remote' });
    expect(l.binding).toMatchObject({ workerId: 'w-1', target: { runner: 'codex', model: 'gpt-6.2-astra' } });
    expect(['submitted', 'done']).toContain(h.orch.entry('T1').status.kind);
    expect(h.store.listEvents({ kind: 'launch.claimed' })).toHaveLength(1);
    expect(h.store.listEvents({ kind: 'launch.profileBound' })).toHaveLength(1);
    // The secret claim key appears in no output and no event.
    expect(w.out.join('\n') + w.err()).not.toContain(KEY);
    expect(JSON.stringify(h.store.listEvents({}))).not.toContain(KEY);
  }, 120_000);

  it('a lost 200 is sent again with the same key and gets the same launch: one claim, one binding', async () => {
    const { h, dir } = await remoteRun({ profileEquivalence: POLICY });
    let dropped = 0;
    const w = startLoop(h, dir, { runnerKinds: ['codex'], executionProfile: CODEX.value }, {
      answer: async (method, route, real) => {
        const res = await real();
        if (method === 'POST' && route === '/v1/claims' && res.status === 200 && dropped++ === 0) throw new TypeError('fetch failed');
        return res;
      },
    });
    expect(await w.done, w.err()).toBe(0);
    expect(dropped).toBeGreaterThanOrEqual(2);
    expect(h.store.listEvents({ kind: 'launch.claimed' })).toHaveLength(1);
    expect(h.store.listEvents({ kind: 'launch.profileBound' })).toHaveLength(1);
    expect(w.out.filter((l) => l.split(' ')[2] === 'profile-warning')).toHaveLength(1);
    expect(w.out.some((l) => l.startsWith('worker w-1 report accepted'))).toBe(true);
  }, 120_000);

  it('equivalence off: a Claude profile claims the Claude task exactly, and a Codex profile never takes it and stops on its own verdict', async () => {
    const { h, dir } = await remoteRun();
    const codex = startLoop(h, dir, { workerId: 'codex-1', runnerKinds: ['codex'], executionProfile: CODEX.value, idleExitMs: 600 });
    expect(await codex.done, codex.err()).toBe(0);
    expect(codex.out.at(-1)).toBe('worker codex-1 idle-exit - -');
    expect(codex.calls.filter((c) => c.route === '/v1/claims')).toHaveLength(0);
    expect(codex.calls.some((c) => c.route === '/v1/status')).toBe(false);
    expect(codex.err().match(/incompatible T1: runner-filter/g)).toHaveLength(1);
    expect(h.store.listLaunches({ taskId: 'T1' })[0]).toMatchObject({ status: 'claimable', runner: 'claude-code' });

    const claude = startLoop(h, dir, { workerId: 'claude-1', runnerKinds: ['claude-code'], executionProfile: CLAUDE.value });
    expect(await claude.done, claude.err()).toBe(0);
    const claims = claude.calls.filter((c) => c.route === '/v1/claims');
    expect(claims.length).toBeGreaterThan(0);
    // The exact contract: the legacy body only, narrowed to the profile's runner; nothing negotiated is sent or recorded.
    for (const c of claims) expect(c.body).toEqual({ workerId: 'claude-1', access: 'remote', runner: 'claude-code' });
    expect(claims.at(-1)!.status).toBe(200);
    expect(claude.out.some((l) => l.split(' ')[2] === 'profile-warning')).toBe(false);
    const l = h.store.listLaunches({ taskId: 'T1' })[0]!;
    expect(l).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' });
    expect(l.binding).toBeUndefined();
    for (const e of h.store.listEvents({ kind: 'operator.claim' })) expect(e.payload).not.toHaveProperty('negotiated');
  }, 120_000);

  it('a loop without an execution profile never previews: the legacy claim body and status read', async () => {
    const { h, dir } = await remoteRun({ profileEquivalence: POLICY });
    const w = startLoop(h, dir, { runnerKinds: ['claude-code'] });
    expect(await w.done, w.err()).toBe(0);
    expect(w.calls.some((c) => c.route === '/v1/claims/preview')).toBe(false);
    for (const c of w.calls.filter((c) => c.route === '/v1/claims')) expect(c.body).toEqual({ workerId: 'w-1', access: 'remote', runner: 'claude-code' });
    expect(h.store.listLaunches({ taskId: 'T1' })[0]).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5' });
  }, 120_000);
});

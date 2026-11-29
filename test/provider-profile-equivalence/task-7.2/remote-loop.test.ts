/**
 * PPE repair 7.2, the remote loop: `runWorkerLoop` (src/worker/loop.ts) with a Codex execution profile against a real
 * daemon in a remote pull run with equivalence on, through the loop-fixtures script: the policy is turned off or the
 * Codex target is removed while the worker's negotiated claim is pending, held or its 200 was lost. The loop must
 * preview, recover the same binding with its claim key and run it once; it never sends an exact claim, another worker id
 * gets nothing, and the second, unbound task is never reserved or bound. No model is called (scripted agent).
 */
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseExecutionProfile } from '../../../src/runner/equivalence.js';
import { runWorkerLoop, type WorkerSettings } from '../../../src/worker/loop.js';
import { gitIn, makeRepo, makeSlice, type SliceHarness } from '../../slice/harness.js';
import { type Json, POLICY, recoveryPreviews, SCENARIOS, script } from './loop-fixtures.js';

const KEY = 'remote-claim-key-7-2-0123456789';
const ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const CODEX = parseExecutionProfile({ protocol: 1, runner: 'codex', inventory: ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-luna'].map((model) => ({ runner: 'codex', author: 'openai', model, effortControl: { kind: 'levels', levels: ALL } })) });
if (!CODEX.ok) throw new Error('fixture profile is invalid');
const GRAPH = `nodes:
  - { id: T1, deps: [], description: d, acceptanceCriteria: [a], model: claude-opus-5-5, effort: high }
  - { id: T2, deps: [T1], description: d, acceptanceCriteria: [a], model: claude-opus-5-5, effort: high }
`;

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

async function remoteRun() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-ppe-7-2-')));
  const repo = makeRepo(dir);
  const bare = path.join(dir, 'origin.git');
  gitIn(dir, 'clone', '-q', '--bare', repo, bare);
  const h = await makeSlice({
    graph: GRAPH,
    dir,
    repo,
    config: {
      leaseTtlMs: 60_000,
      apiBaseUrl: 'http://orchestrator.example:8080',
      runner: { mode: 'pull', access: 'remote', claimWindowMs: 60_000, confirmProfile: false, codex: { commit: 'agent' }, profileEquivalence: POLICY } as never,
      git: { pushIntegration: true, originUrl: bare, fetchIntervalMs: 0 },
      health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 },
    },
  });
  harnesses.push(h);
  await h.orch.tick();
  return { h, dir };
}

describe('PPE 7.2: the remote worker loop recovers its negotiated claim across a policy change', () => {
  for (const [change, state] of SCENARIOS) {
    it(`${change}, ${state}: previews, repeats the negotiated claim with its key, runs the one binding; nobody else gets it`, async () => {
      const { h, dir } = await remoteRun();
      expect(h.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId)).toEqual(['T1']);
      const base = h.orch.apiBaseUrl;
      const realFetch = globalThis.fetch;
      const other = async () => {
        const r = await realFetch(`${base}/v1/claims`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workerId: 'w-intruder', access: 'remote', runner: 'codex', executionProfile: CODEX.value, claimKey: 'i'.repeat(43) }),
        });
        return { status: r.status, body: (await r.json()) as Json };
      };
      const s = script(h, change, state, other);
      const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
        const route = String(url).replace(base, '');
        const method = init?.method ?? 'GET';
        const body = init?.body ? (JSON.parse(String(init.body)) as Json) : {};
        const forward = async () => {
          const r = await realFetch(url, init);
          const text = await r.text();
          return { status: r.status, body: (text ? JSON.parse(text) : {}) as Json };
        };
        const r = await s.intercept(method, route, body, forward);
        return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;
      const out: string[] = [];
      let err = '';
      const abort = new AbortController();
      let finished = false;
      const settings: WorkerSettings = {
        api: base,
        workerId: 'w-1',
        cache: path.join(dir, 'cache'),
        agent: 'scripted',
        idleExitMs: 0,
        retryWindowMs: 5000,
        backoffMs: 50,
        backoffMaxMs: 400,
        maxLaunches: 1,
        runnerKinds: ['codex'],
        executionProfile: CODEX.value,
      };
      const done = runWorkerLoop(settings, { fetch: fetchFn, out: (l) => out.push(l), err: (t) => void (err += t), termination: abort.signal, claimKey: KEY }).finally(() => (finished = true));
      loops.push({ abort, done });
      void (async () => {
        while (!finished) {
          if (s.ticking()) await h.orch.tick().catch(() => undefined);
          await delay(100);
        }
      })();
      expect(await done, err).toBe(0);
      expect(s.changed(), err).toBe(true);

      // The owner continued: the one bound launch of T1 was worked and reported by w-1.
      expect(out.some((l) => l.startsWith('worker w-1 report accepted')), `${out.join('\n')}\n${err}`).toBe(true);
      const t1 = h.store.listLaunches({ taskId: 'T1' });
      expect(t1).toHaveLength(1);
      expect(t1[0]).toMatchObject({ runner: 'codex', model: 'gpt-6.2-astra', access: 'remote', attempt: 1, worker: { id: 'w-1' } });
      expect(['submitted', 'done']).toContain(h.orch.entry('T1').status.kind);
      // Discovery offered the record after the change, and the loop followed it.
      const offered = recoveryPreviews(s).find((p) => p['recovery']);
      expect(offered, err).toBeDefined();
      expect(offered!['recovery']).toMatchObject({ claim: 'negotiated', state: state === 'pending' ? 'pending' : 'held', taskId: 'T1', bindingId: t1[0]!.binding!.bindingId });
      // Every claim was negotiated with the loop's one key and profile: no exact claim was sent.
      const claims = s.calls.filter((c) => c.route === '/v1/claims');
      expect(claims.length).toBeGreaterThanOrEqual(3);
      for (const c of claims) expect(c.body).toMatchObject({ workerId: 'w-1', claimKey: KEY, executionProfile: { digest: CODEX.value.digest } });
      expect(claims.some((c) => c.afterChange && c.status === 200)).toBe(true);
      // Recovery allocated nothing: one reservation, one binding, one agent start, one warning.
      expect(h.store.listEvents({ kind: 'launch.bindingReserved' })).toHaveLength(1);
      expect(h.store.listEvents({ kind: 'launch.profileBound' })).toHaveLength(1);
      expect(out.filter((l) => l.split(' ')[2] === 'agent-start')).toHaveLength(1);
      expect(out.filter((l) => l.split(' ')[2] === 'profile-warning')).toHaveLength(1);
      // Another worker id got no launch at the change.
      const intruder = s.intruder()!;
      expect(intruder.status).toBe(409);
      expect(intruder.body).not.toHaveProperty('token');
      expect(intruder.body['code']).toBe(change === 'policy off' ? 'negotiationUnavailable' : 'disallowedTarget');
      // The claim key never appears in output or events.
      expect(out.join('\n') + err).not.toContain(KEY);
      expect(JSON.stringify(h.store.listEvents({}))).not.toContain(KEY);
      // New work is not bound under the policy in force: T2 is never reserved or bound.
      for (const l of h.store.listLaunches({ taskId: 'T2' })) expect(l.binding).toBeUndefined();
      expect(h.store.listEvents({ kind: 'launch.bindingReserved' }).every((e) => e.taskId === 'T1')).toBe(true);
    }, 90_000);
  }
});

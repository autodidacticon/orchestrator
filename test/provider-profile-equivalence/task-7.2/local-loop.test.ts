/**
 * PPE repair 7.2, the local loop: hosts/codex/bin/work.mjs (--runner codex, an execution profile, test/agents/fake-codex
 * as the codex command) against a real daemon in pull mode with equivalence on, through a proxy that runs the
 * loop-fixtures script: the policy is turned off or the Codex target is removed while the worker's negotiated claim is
 * pending, held or its 200 was lost. The loop must preview, recover the same binding with the claim key it started
 * with, and run it once; it never sends an exact claim, another worker id gets nothing, and the second, unbound task is
 * never claimed or reserved under the policy in force. No model is called.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeCodexCommand, makeSlice, type SliceHarness, tsxLoader } from '../../slice/harness.js';
import { type Json, POLICY, recoveryPreviews, SCENARIOS, script } from './loop-fixtures.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const workMjs = path.resolve(here, '../../../hosts/codex/bin/work.mjs');

const ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const PROFILE = { protocol: 1, runner: 'codex', inventory: [{ runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effortControl: { kind: 'levels', levels: ALL } }] };
const GRAPH = `nodes:
  - { id: T1, title: One, description: d, acceptanceCriteria: [a], deps: [], behavior: commitAndSubmit }
  - { id: T2, title: Two, description: d, acceptanceCriteria: [a], deps: [T1], behavior: commitAndSubmit }
`;
const config = { leaseTtlMs: 60_000, runner: { mode: 'pull' as const, claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never, codex: { command: fakeCodexCommand } } };

let h: SliceHarness | undefined;
let child: ChildProcess | undefined;
let proxy: Server | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
afterEach(async () => {
  if (timer) clearInterval(timer);
  timer = undefined;
  child?.kill('SIGKILL');
  child = undefined;
  await new Promise<void>((r) => (proxy ? proxy.close(() => r()) : r()));
  proxy = undefined;
  await h?.cleanup();
  h = undefined;
});

/** A proxy in front of the daemon whose POST/GET handling is the script's. */
async function startProxy(base: string, s: ReturnType<typeof script>): Promise<string> {
  proxy = createServer((req, res) => {
    let raw = '';
    req.on('data', (d: Buffer) => (raw += d.toString()));
    req.on('end', () => {
      const method = req.method ?? 'GET';
      const route = req.url ?? '/';
      const body = raw ? (JSON.parse(raw) as Json) : {};
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (req.headers.authorization) headers['authorization'] = req.headers.authorization;
      const forward = async () => {
        const r = await fetch(`${base}${route}`, { method, headers, ...(method === 'GET' ? {} : { body: raw || '{}' }) });
        const text = await r.text();
        return { status: r.status, body: (text ? JSON.parse(text) : {}) as Json };
      };
      s.intercept(method, route, body, forward)
        .then((r) => {
          res.writeHead(r.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(r.body));
        })
        .catch((e: unknown) => {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: String(e) }));
        });
    });
  });
  await new Promise<void>((r) => proxy!.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(proxy!.address() as AddressInfo).port}`;
}

function startLoop(url: string, profileFile: string): Promise<{ code: number | null; stderr: string }> {
  let stderr = '';
  child = spawn(process.execPath, ['--import', tsxLoader, workMjs, '--url', url, '--poll-ms', '300', '--runner', 'codex', '--workers', '1', '--run-tag', 'cx', '--execution-profile', profileFile, '--idle-exit-ms', '1500'], {
    env: { ...process.env, ORCH_EXECUTION_PROFILE: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', () => undefined);
  child.stderr!.on('data', (d: Buffer) => (stderr += d.toString()));
  const c = child;
  return new Promise((resolve) => c.on('close', (code) => resolve({ code, stderr })));
}

describe('PPE 7.2: the local work.mjs loop recovers its negotiated claim across a policy change', () => {
  for (const [change, state] of SCENARIOS) {
    it(`${change}, ${state}: previews, repeats the negotiated claim with its key, runs the one binding; nobody else gets it`, async () => {
      h = await makeSlice({ graph: GRAPH, config });
      const harness = h;
      for (let i = 0; i < 50 && harness.store.listLaunches({ status: 'claimable' }).length === 0; i++) await harness.orch.tick();
      expect(harness.store.listLaunches({ status: 'claimable' }).map((l) => l.taskId)).toEqual(['T1']);
      const other = async () => {
        const r = await fetch(`${harness.orch.apiBaseUrl}/v1/claims`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workerId: 'cx-intruder', access: 'local', runner: 'codex', executionProfile: PROFILE, claimKey: 'i'.repeat(43) }),
        });
        return { status: r.status, body: (await r.json()) as Json };
      };
      const s = script(harness, change, state, other);
      const url = await startProxy(harness.orch.apiBaseUrl, s);
      timer = setInterval(() => {
        if (s.ticking()) void harness.orch.tick().catch(() => undefined);
      }, 100);
      const profileFile = path.join(harness.dir, 'codex-profile.json');
      writeFileSync(profileFile, JSON.stringify(PROFILE));
      const out = await startLoop(url, profileFile);
      expect(out.code, out.stderr).toBe(0);
      expect(s.changed(), out.stderr).toBe(true);

      // The owner continued: T1 done, on the one bound launch, by cx-1. Under "target removed" the loop stops right after
      // its report (the daemon refuses its profile for new work), so verification may still be turning submitted into done.
      for (let i = 0; i < 100 && harness.orch.entry('T1').status.kind === 'submitted'; i++) {
        await harness.orch.tick();
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(harness.orch.entry('T1').status.kind, out.stderr).toBe('done');
      const t1 = harness.store.listLaunches({ taskId: 'T1' });
      expect(t1).toHaveLength(1);
      expect(t1[0]).toMatchObject({ runner: 'codex', model: 'gpt-6.2-astra', attempt: 1, worker: { id: 'cx-1' } });
      expect(t1[0]!.binding?.outcome).toBe('translated');
      // Discovery offered the record after the change, and the loop followed it.
      const offered = recoveryPreviews(s).find((p) => p['recovery']);
      expect(offered, out.stderr).toBeDefined();
      expect(offered!['recovery']).toMatchObject({ claim: 'negotiated', state: state === 'pending' ? 'pending' : 'held', taskId: 'T1', bindingId: t1[0]!.binding!.bindingId });
      // Every claim the loop sent was negotiated with the one key it started with: no exact claim, no new key.
      const claims = s.calls.filter((c) => c.route === '/v1/claims');
      expect(claims.length).toBeGreaterThanOrEqual(3);
      const keys = new Set(claims.map((c) => c.body['claimKey']));
      expect(keys.size, JSON.stringify(claims.map((c) => c.body))).toBe(1);
      expect([...keys][0]).toEqual(expect.any(String));
      expect(claims.every((c) => c.body['workerId'] === 'cx-1' && (c.body['executionProfile'] as Json)['runner'] === 'codex')).toBe(true);
      expect(claims.some((c) => c.afterChange && c.status === 200)).toBe(true);
      // Recovery allocated nothing: one reservation, one binding, one agent run; the warning printed once.
      expect(harness.store.listEvents({ kind: 'launch.bindingReserved' })).toHaveLength(1);
      expect(harness.store.listEvents({ kind: 'launch.profileBound' })).toHaveLength(1);
      expect(out.stderr.split('\n').filter((l) => l.includes('codex exec -m gpt-6.2-astra'))).toHaveLength(1);
      expect(out.stderr.split('\n').filter((l) => l.includes('WARNING profile translated'))).toHaveLength(1);
      // Another worker id got no launch at the change.
      const intruder = s.intruder()!;
      expect(intruder.status).toBe(409);
      expect(intruder.body).not.toHaveProperty('token');
      expect(intruder.body['code']).toBe(change === 'policy off' ? 'negotiationUnavailable' : 'disallowedTarget');
      // New work honors the policy in force: T2 (Claude Code source, parked after T1) is never reserved or claimed.
      const t2 = harness.store.listLaunches({ taskId: 'T2' });
      for (const l of t2) {
        expect(l.binding).toBeUndefined();
        expect(l.worker).toBeUndefined();
      }
      expect(harness.store.listEvents({ kind: 'launch.bindingReserved' }).every((e) => e.taskId === 'T1')).toBe(true);
    }, 90_000);
  }
});

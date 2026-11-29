/**
 * provider-profile-equivalence task 3.5, scope extension:
 *
 * - `parkLaunch` stamps `Launch.portable` in the same transaction and the same row write that parks the launch, and
 *   only in pull mode under an enabled `runner.profileEquivalence` policy. Everything else fails closed: spawn or
 *   mixed mode, the policy off, an explicit non-pull park mode, or a core that cannot say (`parksPortable` absent).
 * - `startDaemon` against a running daemon reports the mode actually in force, and the daemon's reason as
 *   `modeRefused`, when PUT /v1/runner refuses the change (409 bindingPending); an accepted change is unchanged.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConfigInput } from '../../../src/config.js';
import { parkLaunch } from '../../../src/launch/launch.js';
import type { OrchestratorCore } from '../../../src/loop/core.js';
import { startDaemon } from '../../../src/runs/lifecycle.js';
import { DAEMON_JSON, DAEMON_PID, ensureRunDir } from '../../../src/runs/runDir.js';
import type { Launch } from '../../../src/state/store.js';
import { makeHarness, type Harness } from '../../loop/harness.js';
import { makeSlice, type SliceHarness } from '../../slice/harness.js';

type Json = Record<string, unknown>;

const KEY = 'k'.repeat(24);
const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
const codexEntry = (model: string) => ({ runner: 'codex', author: 'openai', model, effortControl: { kind: 'levels', levels: [...ALL, 'ultra'] } });
const CODEX_PROFILE: Json = { protocol: 1, runner: 'codex', inventory: [codexEntry('gpt-6.2-astra'), codexEntry('gpt-6.2-sol'), codexEntry('gpt-6-luna')] };
const POLICY: Json = {
  mode: 'pull-equivalent',
  allowedTargets: [
    { runner: 'claude-code', provider: 'anthropic' },
    { runner: 'codex', provider: 'openai' },
  ],
  allowLossyEffort: true,
};
const GRAPH = `nodes:
  - { id: T1, deps: [], description: d, acceptanceCriteria: [a], model: claude-opus-5-5, effort: high }
`;

const dirs: string[] = [];
let slice: SliceHarness | undefined;
afterEach(async () => {
  await slice?.cleanup();
  slice = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const fresh = (): string => {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-ppe-3-5-park-')));
  dirs.push(d);
  return d;
};

/** A harness whose runner settings are `runner`, with every row write recorded (inside or outside a transaction). */
function recorded(runner: Json): { h: Harness; writes: Array<{ launchId: string; patch: Partial<Launch>; inTxn: boolean }> } {
  const h = makeHarness({
    graph: GRAPH,
    config: { leaseTtlMs: 60_000, runner: { claimWindowMs: 60_000, confirmProfile: false, ...runner } as ConfigInput['runner'] },
  });
  const writes: Array<{ launchId: string; patch: Partial<Launch>; inTxn: boolean }> = [];
  let depth = 0;
  const store = h.store;
  const txn = store.transaction.bind(store);
  const upd = store.updateLaunch.bind(store);
  store.transaction = <T>(fn: () => T): T => {
    depth++;
    try {
      return txn(fn);
    } finally {
      depth--;
    }
  };
  store.updateLaunch = (id: string, patch: Partial<Launch>) => {
    writes.push({ launchId: id, patch, inTxn: depth > 0 });
    return upd(id, patch);
  };
  return { h, writes };
}

describe('parkLaunch stamps portable atomically, and only under pull + pull-equivalent', () => {
  it('pull with the policy on: the parking write itself carries portable, inside the parking transaction', async () => {
    const { h, writes } = recorded({ mode: 'pull', profileEquivalence: POLICY });
    await h.orch.tick();
    const l = h.store.listLaunches({ taskId: 'T1' })[0]!;
    expect(l).toMatchObject({ status: 'claimable', portable: true });
    const parking = writes.filter((w) => w.launchId === l.launchId && w.patch.status === 'claimable');
    expect(parking).toHaveLength(1);
    expect(parking[0]).toMatchObject({ inTxn: true, patch: { status: 'claimable', portable: true } });
    // No later pass marks it: the only write naming portable is the parking write.
    expect(writes.filter((w) => 'portable' in w.patch)).toHaveLength(1);
    // The negotiated claim may bind it.
    expect((await h.orch.claim({ workerId: 'codex-1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } })).status).toBe(202);
  });

  for (const [name, runner] of [
    ['mixed with the policy on', { mode: 'mixed', profileEquivalence: POLICY }],
    ['pull with the policy off (the default)', { mode: 'pull' }],
  ] as const) {
    it(`${name}: parked unmarked, so exact-only`, async () => {
      const { h, writes } = recorded(runner);
      await h.orch.tick();
      const l = h.store.listLaunches({ taskId: 'T1' })[0]!;
      expect(l.status).toBe('claimable');
      expect(l.portable).toBeUndefined();
      expect(writes.filter((w) => 'portable' in w.patch)).toEqual([]);
    });
  }

  it('an explicit non-pull park mode, or a core without parksPortable, fails closed', async () => {
    const { h } = recorded({ mode: 'pull', profileEquivalence: POLICY });
    await h.orch.tick();
    expect(h.orch.parksPortable()).toBe(true);
    let n = 100;
    const row = (id: string): Launch => {
      const l: Launch = { ...h.store.listLaunches({ taskId: 'T1' })[0]!, launchId: id, launchNo: n++, status: 'preparing', token: `tok-${id}` };
      delete l.claimableAt;
      delete l.portable;
      h.store.createLaunch(l);
      return h.store.getLaunch(id)!;
    };
    // An explicit mixed park (the prepare-command path passes no mode, so it follows the effective one).
    const a = parkLaunch(h.orch, row('L-mixed'), 'mixed');
    expect(a.portable).toBeUndefined();
    expect(h.store.getLaunch('L-mixed')!.portable).toBeUndefined();
    // A core that cannot say whether the policy applies.
    const bare: OrchestratorCore = Object.create(h.orch, { parksPortable: { value: undefined } });
    const b = parkLaunch(bare, row('L-bare'));
    expect(b.portable).toBeUndefined();
    expect(h.store.getLaunch('L-bare')).toMatchObject({ status: 'claimable' });
    expect(h.store.getLaunch('L-bare')!.portable).toBeUndefined();
    // The orchestrator itself, pull mode in force.
    const c = parkLaunch(h.orch, row('L-pull'));
    expect(c.portable).toBe(true);
    expect(h.store.getLaunch('L-pull')).toMatchObject({ status: 'claimable', portable: true });
  });
});

describe('startDaemon on a running daemon reports the mode in force after a refused change', () => {
  it('409 bindingPending: mode stays pull and modeRefused carries the daemon reason; an accepted change reports as before', async () => {
    const WORKER = 'worker-token-0123456789abcdef';
    const OPERATOR = 'operator-token-0123456789abcdef';
    slice = await makeSlice({
      graph: `nodes:\n  - { id: T1, deps: [], behavior: hang, description: d, acceptanceCriteria: [a] }\n`,
      tokens: { worker: WORKER, operator: OPERATOR },
      config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never } },
    });
    const h = slice;
    await h.orch.tick();
    const url = h.orch.apiBaseUrl!;
    const claim = await fetch(`${url}/v1/claims`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${WORKER}` },
      body: JSON.stringify({ workerId: 'codex-1', executionProfile: CODEX_PROFILE, claimKey: KEY }),
    });
    expect(claim.status).toBe(202);

    // Point a run directory at the slice's API as if it were this repo's daemon (this process stands in for its pid).
    const home = fresh();
    const repo = fresh();
    const env = { ...process.env, ORCH_HOME: home, ORCH_OPERATOR_TOKEN: OPERATOR, ORCH_WORKER_TOKEN: WORKER };
    const { runDir } = ensureRunDir(repo, env);
    writeFileSync(path.join(runDir, DAEMON_PID), `${process.pid}\n`);
    writeFileSync(path.join(runDir, DAEMON_JSON), JSON.stringify({ pid: process.pid, url, port: Number(new URL(url).port), startedAt: Date.now(), repo }));

    const refused = await startDaemon({ repo, env, mode: 'mixed' });
    expect(refused).toMatchObject({ started: false, mode: 'pull' });
    expect(refused.modeRefused).toContain('negotiated binding is pending');
    expect(refused.modeRefused).toContain('runner.mode stays pull');
    for (const secret of [KEY, WORKER, OPERATOR]) expect(JSON.stringify(refused)).not.toContain(secret);
    expect(h.orch.effectiveMode()).toBe('pull');

    // A change the daemon accepts (pull to pull is never refused): no modeRefused, the requested mode reported.
    const accepted = await startDaemon({ repo, env, mode: 'pull' });
    expect(accepted).toMatchObject({ started: false, mode: 'pull' });
    expect(accepted.modeRefused).toBeUndefined();
  }, 30_000);
});

/**
 * PPE repair 7.2, the Claude Code work workflow (hosts/claude-code/workflows/work.js): its claimer is an agent that
 * follows the rendered prompt, so the audit checks that prompt (rendered by running the workflow with stub agents) and
 * applies its first rule to real daemon previews taken after the policy changed:
 *
 * - rule (a) sends the negotiated claim with the loop's own key for the worker's `recovery` / `pendingBinding` / `held`
 *   record whatever `negotiation.available` and `claimWith` say, so a policy turned off or a narrowed target never makes
 *   the claimer send the exact claim for a negotiated record;
 * - the exact fallback after a held-launch claim applies only without `recovery` (an exact held launch), and includes
 *   `disallowedTarget`;
 * - on the daemon side, the previews for the original owner answer 200 with `recovery` (rule a matches), and a worker
 *   with nothing to recover still gets the refusal (step 1's error answer: no claim).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { composeBrief } from '../../../src/brief/compose.js';
import { makeHarness, type Harness } from '../../loop/harness.js';

type Json = Record<string, unknown>;
const here = path.dirname(fileURLToPath(import.meta.url));
const workJs = () => readFileSync(path.resolve(here, '../../../hosts/claude-code/workflows/work.js'), 'utf8');

const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
const CLAUDE: Json = { protocol: 1, runner: 'claude-code', inventory: [{ runner: 'claude-code', author: 'anthropic', model: 'claude-opus-5-5', effortControl: { kind: 'levels', levels: ALL } }] };
const KEY = 'operator-claim-key-7-2-abcdef';
const BOTH = [
  { runner: 'claude-code', provider: 'anthropic' },
  { runner: 'codex', provider: 'openai' },
];
const POLICY = { mode: 'pull-equivalent', allowedTargets: BOTH };

/** The claimer prompt the workflow renders for loop 1, from a run whose stub claimer ends the loop at once. */
async function claimerPrompt(): Promise<string> {
  const src = workJs().replace(/^export const meta/m, 'const meta');
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...a: string[]) => (...v: unknown[]) => Promise<unknown>;
  const run = new AsyncFunction('args', 'agent', 'parallel', 'log', src);
  const prompts: string[] = [];
  const agent = async (prompt: string, opts: { label: string }) => {
    if (opts.label.startsWith('claim ')) prompts.push(prompt);
    return { claimed: false, verdict: 'finished' };
  };
  await run({ workers: 1, executionProfile: CLAUDE, claimKey: KEY }, agent, async (fns: Array<() => Promise<unknown>>) => Promise.all(fns.map((f) => f())), () => undefined);
  expect(prompts.length).toBeGreaterThan(0);
  return prompts[0]!;
}

/** Rule (a) of the claimer prompt, as written: a negotiated claim for a recovery, pendingBinding or held record. */
const ruleA = (p: Json): boolean =>
  Boolean(p['recovery'] || p['pendingBinding'] || p['held'] || (p['claimWith'] === 'negotiated' && (p['eligible'] as Json[] | undefined)?.[0]?.['claim'] === 'negotiated'));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function parked(): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-ppe-7-2-wf-'));
  dirs.push(dir);
  const h = makeHarness({
    graph: 'nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a] }\n',
    dir,
    config: { leaseTtlMs: 60_000, runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never }, health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 }, budgets: { maxLaunchMs: 0, maxRunCostUsd: 0 } },
  });
  await h.orch.tick();
  for (const l of h.store.listLaunches({ status: 'claimable' })) {
    const orch = path.join(l.worktree, '.orchestrator');
    mkdirSync(orch, { recursive: true });
    const { markdown, json } = composeBrief(h.orch.briefInput(l), { fallbackPath: path.join(orch, 'report.json') });
    writeFileSync(path.join(orch, 'brief.json'), JSON.stringify(json));
    writeFileSync(path.join(orch, 'brief.md'), markdown);
  }
  return h;
}

describe('PPE 7.2: the Claude Code workflow claimer recovers negotiated claims across policy changes', () => {
  it('the rendered claimer prompt puts the worker record first, keeps its key, and limits the exact fallback to held exact launches', async () => {
    const prompt = await claimerPrompt();
    const a = prompt.split('\n').find((l) => l.trim().startsWith('a. '))!;
    expect(a).toContain('It has recovery, or pendingBinding, or held');
    expect(a).toContain('whatever negotiation.available and claimWith say');
    expect(a).toContain(`claimKey "${KEY}.1"`);
    expect(a).toContain('If the preview had held but no recovery and this answers 409 with code workerHoldsLaunch, negotiationUnavailable or disallowedTarget');
    // Rule (a) comes before the exact rule (b), so a recovery is never sent as an exact claim.
    expect(prompt.indexOf('   a. ')).toBeLessThan(prompt.indexOf('   b. '));
  });

  for (const [change, policy] of [
    ['policy off', { ...POLICY, mode: 'off' }],
    ['claude target removed', { ...POLICY, allowedTargets: [BOTH[1]] }],
  ] as const) {
    it(`${change}: the owner's preview matches rule (a) and the negotiated claim with its key continues; nobody else gets the launch`, async () => {
      const h = await parked();
      const neg = (workerId: string, key: string) => h.orch.claim({ workerId, runner: 'claude-code', negotiation: { executionProfile: CLAUDE, claimKey: key } });
      const preview = (workerId: string) => h.orch.previewClaims({ workerId, access: 'local', runner: 'claude-code', executionProfile: CLAUDE });
      // The binding is reserved (202), then its answer is lost: the claimer's next step is a new preview.
      expect((await neg('wf-1', `${KEY}.1`)).status).toBe(202);
      h.orch.setConfig({ profileEquivalence: policy });
      const pending = preview('wf-1');
      expect(pending.status, JSON.stringify(pending.body)).toBe(200);
      expect(pending.body['recovery']).toMatchObject({ state: 'pending', taskId: 'T1' });
      expect(ruleA(pending.body)).toBe(true);
      expect((await neg('wf-1', `${KEY}.1`)).status).toBe(202);
      await h.orch.settleNegotiatedBindings();
      const held = preview('wf-1');
      expect(held.body['recovery']).toMatchObject({ state: 'held', taskId: 'T1' });
      expect(ruleA(held.body)).toBe(true);
      const r = await neg('wf-1', `${KEY}.1`);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ taskId: 'T1', token: h.store.listLaunches({ taskId: 'T1' })[0]!.token });
      // Another loop's key or worker id, and the owner's exact claim, get no launch.
      expect((await neg('wf-1', `${KEY}.2`)).body['code']).toBe('claimNotOwned');
      expect((await h.orch.claim({ workerId: 'wf-1', runner: 'claude-code' })).body['code']).toBe('claimNotOwned');
      const other = await neg('wf-2', `${KEY}.2`);
      expect(other.status).toBe(409);
      expect(other.body).not.toHaveProperty('token');
      const otherPreview = preview('wf-2');
      expect(otherPreview.body).not.toHaveProperty('recovery');
      if (change === 'claude target removed') expect(otherPreview.status).toBe(409);
      expect(h.store.listLaunches()).toHaveLength(1);
      expect(h.store.listEvents({ kind: 'launch.bindingReserved' })).toHaveLength(1);
    });
  }
});

/**
 * provider-profile-equivalence task 4.2: the Claude Code work workflow (hosts/claude-code/workflows/work.js) with an
 * operator-supplied execution profile. The script runs with stub agents, so the path from the claimer's answer to the
 * worker agent's model is exercised, not string-matched:
 *
 * - Without args.executionProfile the claimer prompt and schema are the legacy ones: no preview, no claim key.
 * - With one, the claimer previews and negotiates with the operator's key, and the worker agent runs with the bound
 *   model and effort from the claim, never with claimModel or anything from the session.
 * - One warning line per binding, before the worker starts; a bound profile outside the inventory is released unworked.
 * - An older daemon (no preview) makes the workflow fall back to the exact claimer; a bad profile or a missing key starts
 *   no loop.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const workJs = () => readFileSync(path.resolve(here, '../../hosts/claude-code/workflows/work.js'), 'utf8');

type Answer = Record<string, unknown> | null;
type Call = { label: string; prompt: string; schema?: { properties?: Record<string, unknown> }; model?: string; effort?: string };

async function runWorkflow(args: Record<string, unknown>, claimer: (workerId: string, n: number, prompt: string) => Answer) {
  const src = workJs().replace(/^export const meta/m, 'const meta');
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...a: string[]) => (...v: unknown[]) => Promise<unknown>;
  const run = new AsyncFunction('args', 'agent', 'parallel', 'log', src);
  const calls: Call[] = [];
  const logs: string[] = [];
  const per: Record<string, number> = {};
  const agent = async (prompt: string, opts: { label: string; schema?: Call['schema']; model?: string; effort?: string }) => {
    calls.push({ label: opts.label, prompt, schema: opts.schema, model: opts.model, effort: opts.effort });
    if (opts.label.startsWith('claim ')) {
      const id = opts.label.slice('claim '.length);
      per[id] = (per[id] ?? 0) + 1;
      return claimer(id, per[id]!, prompt);
    }
    if (opts.label.startsWith('begin ')) return { status: 200, action: 'spawn' };
    if (opts.label.startsWith('release ')) return '200';
    logs.push(`[agent ${opts.label}]`);
    return { taskId: opts.label.split(' ')[2], outcome: 'submitted', summary: 's' };
  };
  const parallel = async (fns: Array<() => Promise<unknown>>) => Promise.all(fns.map((f) => f()));
  const result = (await run(args, agent, parallel, (m: string) => logs.push(m))) as Record<string, unknown>;
  return { calls, logs, result };
}

const PROFILE = {
  protocol: 1,
  runner: 'claude-code',
  inventory: ['claude-opus-5-5', 'claude-sonnet-5-5'].map((model) => ({ runner: 'claude-code', author: 'anthropic', model, effortControl: { kind: 'levels', levels: ['low', 'medium', 'high', 'xhigh', 'max'] } })),
};
const KEY = 'operator-claim-key-4-2-abcdef';
const bound = (over: Record<string, unknown> = {}) => ({
  claimed: true,
  launchId: 'L1',
  taskId: 'T1',
  token: 'tok',
  worktree: '/wt',
  briefPath: '/wt/.orchestrator/brief.md',
  model: 'claude-sonnet-5-5',
  effort: 'high',
  runner: 'claude-code',
  bindingRunner: 'claude-code',
  bindingModel: 'claude-sonnet-5-5',
  warningId: 'pw-1',
  warningMessage: 'profile translated from codex/gpt-6.2-sol/high to claude-code/claude-sonnet-5-5/high under coding-v1',
  leaseTtlMs: 60_000,
  ...over,
});
const finished = { claimed: false, verdict: 'finished', claimable: 0, preparing: 0, working: 0 };

describe('task 4.2: the Claude Code workflow negotiates with the worker profile', () => {
  it('without executionProfile the claimer is the legacy exact one: no preview, no claim key, the legacy schema', async () => {
    const { calls } = await runWorkflow({ workers: 1 }, () => finished);
    const claim = calls.find((c) => c.label === 'claim work-1')!;
    expect(claim.prompt).toContain('1. Call claim with workerId "work-1", access "local", and runner "claude-code", plus brief: false');
    expect(claim.prompt).not.toMatch(/claims_preview|claimKey|executionProfile/);
    expect(Object.keys(claim.schema!.properties!)).not.toContain('bindingModel');
  });

  it('with a profile: the claimer previews and negotiates with the key; the worker runs the bound model, not the claimer\'s', async () => {
    const { calls, logs, result } = await runWorkflow({ workers: 1, executionProfile: PROFILE, claimKey: KEY }, (_id, n) => (n === 1 ? bound() : n === 2 ? bound({ launchId: 'L2', taskId: 'T2' }) : finished));
    const claim = calls.find((c) => c.label === 'claim work-1')!;
    expect(claim.model).toBe('claude-haiku-5-5');
    expect(claim.prompt).toContain(`1. Call claims_preview with workerId "work-1", access "local", runner "claude-code" and executionProfile ${JSON.stringify(PROFILE)}.`);
    expect(claim.prompt).toContain(`claimKey "${KEY}.1"`);
    expect(claim.prompt).toContain('graphRev and policyDigest copied from the preview answer');
    expect(claim.prompt).toContain('call wait with until "any" and timeoutMs set to its retryAfterMs (at least 1000), then send exactly the same claim again. Repeat at most 10 times');
    expect(claim.prompt).toContain('From that latest preview take verdict');
    const work = calls.filter((c) => c.label.startsWith('work '));
    expect(work.map((c) => [c.label, c.model, c.effort])).toEqual([
      ['work work-1 T1', 'claude-sonnet-5-5', 'high'],
      ['work work-1 T2', 'claude-sonnet-5-5', 'high'],
    ]);
    // One warning for the one binding id, logged before its worker starts.
    const warnings = logs.filter((l) => l.includes('profile warning'));
    expect(warnings).toEqual(['work-1: profile warning pw-1 for T1: profile translated from codex/gpt-6.2-sol/high to claude-code/claude-sonnet-5-5/high under coding-v1 (runs claude-code/claude-sonnet-5-5/high)']);
    expect(logs.indexOf(warnings[0]!)).toBeLessThan(logs.indexOf('[agent work work-1 T1]'));
    expect(result).toMatchObject({ negotiated: true, digest: { verdict: 'finished' } });
  });

  it('each loop has its own key, and the claimer model never becomes the worker model', async () => {
    const { calls } = await runWorkflow({ workers: 2, executionProfile: PROFILE, claimKey: KEY, claimModel: 'claude-opus-5-5' }, (id, n) => (n === 1 && id === 'work-2' ? bound({ model: 'claude-sonnet-5-5' }) : finished));
    expect(calls.find((c) => c.label === 'claim work-1')!.prompt).toContain(`claimKey "${KEY}.1"`);
    expect(calls.find((c) => c.label === 'claim work-2')!.prompt).toContain(`claimKey "${KEY}.2"`);
    expect(calls.find((c) => c.label.startsWith('work '))!.model).toBe('claude-sonnet-5-5');
  });

  it('a bound profile outside the inventory is released and not worked', async () => {
    const { calls, logs } = await runWorkflow({ workers: 1, executionProfile: PROFILE, claimKey: KEY }, (_id, n) => (n === 1 ? bound({ model: 'claude-haiku-5-5', bindingModel: 'claude-haiku-5-5' }) : finished));
    expect(calls.some((c) => c.label.startsWith('work '))).toBe(false);
    const release = calls.find((c) => c.label === 'release work-1 T1')!;
    // The MCP release tool takes launchId and reason only.
    expect(release.prompt).toContain('with launchId "L1" and reason "the worker cannot execute the bound profile');
    expect(logs.some((l) => l.includes('not in executionProfile.inventory; releasing it'))).toBe(true);
    expect(logs.some((l) => l.includes('profile warning'))).toBe(false);
  });

  it('an exact claim under a profile (no binding) keeps the legacy contract: no warning, no inventory check', async () => {
    const { calls, logs } = await runWorkflow({ workers: 1, executionProfile: PROFILE, claimKey: KEY }, (_id, n) => (n === 1 ? { claimed: true, launchId: 'L1', taskId: 'T1', token: 't', worktree: '/wt', model: 'claude-haiku-5-5', effort: 'low' } : finished));
    expect(calls.find((c) => c.label === 'work work-1 T1')).toMatchObject({ model: 'claude-haiku-5-5', effort: 'low' });
    expect(logs.some((l) => l.includes('profile warning') || l.includes('releasing'))).toBe(false);
  });

  it('an older daemon without the preview: one log line, then the legacy claimer', async () => {
    const { calls, logs, result } = await runWorkflow({ workers: 1, executionProfile: PROFILE, claimKey: KEY }, (_id, n) => (n === 1 ? { claimed: false, noPreview: true } : finished));
    const claims = calls.filter((c) => c.label === 'claim work-1');
    expect(claims).toHaveLength(2);
    expect(claims[0]!.prompt).toContain('claims_preview');
    expect(claims[1]!.prompt).not.toMatch(/claims_preview|claimKey/);
    expect(logs).toContain('work-1: the daemon has no claims preview (an older daemon); claiming exactly without negotiation');
    expect(result).toMatchObject({ negotiated: false });
  });

  it('claimable work that no claim takes ends the loop after three rounds instead of polling to the cycle cap', async () => {
    const claimVerdict = { claimed: false, verdict: 'claim', claimable: 1, preparing: 0, working: 0 };
    const { calls, logs } = await runWorkflow({ workers: 1, executionProfile: PROFILE, claimKey: KEY }, () => claimVerdict);
    expect(calls.filter((c) => c.label === 'claim work-1')).toHaveLength(3);
    expect(logs).toContain('work-1: the preview reported claimable work 3 rounds in a row but no claim took it, loop ends');
    // A launch in between resets the count; a legacy claimer is never bounded this way.
    const reset = await runWorkflow({ workers: 1, executionProfile: PROFILE, claimKey: KEY }, (_id, n) => (n === 3 ? bound() : n > 5 ? finished : claimVerdict));
    expect(reset.calls.filter((c) => c.label === 'claim work-1')).toHaveLength(6);
    const legacy = await runWorkflow({ workers: 1 }, (_id, n) => (n <= 4 ? claimVerdict : finished));
    expect(legacy.calls.filter((c) => c.label === 'claim work-1')).toHaveLength(5);
  });

  it('a pending binding that outlasts the claimer keeps the loop polling; a profile for another runner or a missing key starts no loop', async () => {
    const pending = await runWorkflow({ workers: 1, executionProfile: PROFILE, claimKey: KEY }, (_id, n) => (n === 1 ? { claimed: false, pending: true, verdict: 'standby' } : n === 2 ? bound() : finished));
    expect(pending.calls.filter((c) => c.label === 'work work-1 T1')).toHaveLength(1);
    for (const args of [{ executionProfile: { ...PROFILE, runner: 'codex' }, claimKey: KEY }, { executionProfile: PROFILE }, { executionProfile: PROFILE, claimKey: 'short' }]) {
      const r = await runWorkflow({ workers: 1, ...args }, () => finished);
      expect(r.calls, JSON.stringify(args)).toHaveLength(0);
      expect(String(r.result['error'])).toMatch(/executionProfile|claimKey/);
    }
  });
});

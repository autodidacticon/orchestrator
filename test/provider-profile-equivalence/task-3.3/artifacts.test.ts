/**
 * provider-profile-equivalence task 3.3: a negotiated binding's target artifacts are rebuilt before any success.
 *
 * - A reservation answers 202 with a receipt that carries no executable secret, and the source brief stays in place.
 * - The tick stages the target brief (JSON and Markdown) under staged names, records their digest on the pending
 *   binding, then completes: stale runner files of other kinds are removed, a gate checks every handed-over artifact
 *   against the binding, the staged brief is promoted, and one transaction writes the bound row (target runner, model,
 *   effort and commit policy, `binding`, live, lease). Only then does the owner's repeat get a token.
 * - Claude source to Codex under workspace-write (daemon commits), Claude source to an OpenCode/OpenRouter cell (full
 *   model id, endpoint-policy digest, credential reference), an omitted-effort binding, and a remote launch.
 * - A lapsed reservation is never completed and leaves the source brief; tampered staged files are staged again.
 * - The pure gates (`staleArtifactProblems`, `pendingResponseProblems`) catch each kind of stale block or secret.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { composeBrief } from '../../../src/brief/compose.js';
import type { ConfigInput } from '../../../src/config.js';
import { pendingResponseProblems, staleArtifactProblems, stagedName, type BoundBinding, type HandoverArtifacts } from '../../../src/launch/negotiation.js';
import { endpointPolicyDigestOf } from '../../../src/runner/endpoint-policy.js';
import { endpointPolicySchema } from '../../../src/runner/equivalence.js';
import type { Launch, Store } from '../../../src/state/store.js';
import { type Backend, backends } from '../../state/backends.js';
import { makeHarness, type Harness } from '../../loop/harness.js';

type Json = Record<string, unknown>;

const KEY = 'k'.repeat(24);
const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
const codexEntry = (model: string) => ({ runner: 'codex', author: 'openai', model, effortControl: { kind: 'levels', levels: [...ALL, 'ultra'] } });
const CODEX_PROFILE: Json = { protocol: 1, runner: 'codex', inventory: [codexEntry('gpt-6.2-astra'), codexEntry('gpt-6.2-sol'), codexEntry('gpt-6-luna')] };
const OR = 'team-openrouter';
const OR_POLICY = { id: OR, route: 'gateway', servingProvider: 'openrouter', endpoints: ['deepinfra', 'together'] };
const OR_DIGEST = endpointPolicyDigestOf(endpointPolicySchema.parse(OR_POLICY));
const orEntry = (author: string, model: string, effortControl: Json) => ({
  runner: 'opencode',
  author,
  servingProvider: 'openrouter',
  endpointPolicy: OR,
  endpointPolicyDigest: OR_DIGEST,
  routeEnforcement: ['model-pin', 'provider-only', 'require-parameters', 'fallback-control'],
  model,
  effortControl,
});
const DEEPSEEK = 'openrouter/deepseek/deepseek-v4-pro-0813';
const QWEN = 'openrouter/qwen/qwen3-coder-next';
const OPENCODE_PROFILE: Json = {
  protocol: 1,
  runner: 'opencode',
  inventory: [orEntry('deepseek', DEEPSEEK, { kind: 'levels', levels: ['low', 'high', 'max'] }), orEntry('qwen', QWEN, { kind: 'unadjustable' })],
  features: { effortOmission: true },
};
const POLICY: Json = {
  mode: 'pull-equivalent',
  allowedTargets: [
    { runner: 'claude-code', provider: 'anthropic' },
    { runner: 'codex', provider: 'openai' },
    { runner: 'opencode', provider: 'deepseek', servingProvider: 'openrouter', endpointPolicy: OR },
    { runner: 'opencode', provider: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR },
  ],
  endpointPolicies: [OR_POLICY],
  targets: [
    { id: 'complex-openrouter', role: 'complex', runner: 'opencode', author: 'deepseek', servingProvider: 'openrouter', endpointPolicy: OR, model: DEEPSEEK, effortControl: { kind: 'levels', levels: ['low', 'high', 'max'] } },
    { id: 'economical-openrouter', role: 'economical', runner: 'opencode', author: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR, model: QWEN, effortControl: { kind: 'unadjustable' } },
  ],
  rules: [{ id: 'haiku-high-omit-qwen', source: { runner: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, target: { runner: 'opencode', author: 'qwen', servingProvider: 'openrouter', endpointPolicy: OR, model: QWEN, effortAction: 'omit' } }],
  allowLossyEffort: true,
};

// T1 (its description quotes Codex and OpenCode brief sentences, which must not block a binding): the run's Claude default (opus, high). T2: a Claude haiku/high task, which the omission rule maps to Qwen.
const GRAPH = `nodes:
  - { id: T1, deps: [], description: "- You run under the Codex sandbox (quoted). - You run with OpenCode permission rules in force. Call orchestrator_heartbeat.", acceptanceCriteria: [a], model: claude-opus-5-5, effort: high }
  - { id: T2, deps: [], description: d, acceptanceCriteria: [a], model: claude-haiku-5-5, effort: high }
`;

const dirs: string[] = [];
const opened: Store[] = [];
const savedEnv = { ...process.env };
beforeEach(() => {
  // Source-provider credentials in the daemon's environment must never reach a negotiated launch.
  process.env['ANTHROPIC_API_KEY'] = 'sk-ant-source-credential';
  process.env['OPENROUTER_API_KEY'] = 'sk-or-daemon-credential';
});
afterEach(async () => {
  process.env = { ...savedEnv };
  for (const s of opened.splice(0)) {
    try {
      s.close();
    } catch {
      /* closed */
    }
  }
  for (const b of backends) await b.release();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
afterAll(async () => {
  for (const b of backends) await b.shutdown();
});

/**
 * A pull run with two parked launches. The fake workspace writes nothing, so each worktree is materialized as the git
 * workspace leaves it: the source brief from `briefInput`, plus a leftover Claude Code MCP config holding the token.
 */
async function parked(config: ConfigInput = {}, b?: Backend): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-ppe-3-3-'));
  dirs.push(dir);
  const store = await (b ?? backends[0]!).open(dir);
  opened.push(store);
  const h = makeHarness({
    graph: GRAPH,
    store,
    dir: path.join(dir, 'data'),
    config: {
      leaseTtlMs: 60_000,
      ...config,
      runner: { mode: 'pull', claimWindowMs: 60_000, confirmProfile: false, profileEquivalence: POLICY as never, ...(config.runner ?? {}) },
      health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 },
      budgets: { maxLaunchMs: 0, maxRunCostUsd: 0 },
    },
  });
  await h.orch.tick();
  for (const l of h.store.listLaunches({ status: 'claimable' })) {
    if (!l.worktree) continue;
    const orch = path.join(l.worktree, '.orchestrator');
    mkdirSync(orch, { recursive: true });
    const { markdown, json } = composeBrief(h.orch.briefInput(l), { fallbackPath: path.join(orch, 'report.json') });
    writeFileSync(path.join(orch, 'brief.json'), JSON.stringify(json, null, 2));
    writeFileSync(path.join(orch, 'brief.md'), markdown);
    writeFileSync(path.join(orch, 'mcp.json'), JSON.stringify({ mcpServers: { orchestrator: { env: { ORCH_TOKEN: l.token } } } }));
  }
  return h;
}

const launchOf = (h: Harness, taskId: string): Launch => h.store.listLaunches({ taskId }).at(-1)!;
const briefOnDisk = (l: Launch): { json: Json; md: string } => ({
  json: JSON.parse(readFileSync(path.join(l.worktree, '.orchestrator', 'brief.json'), 'utf8')) as Json,
  md: readFileSync(path.join(l.worktree, '.orchestrator', 'brief.md'), 'utf8'),
});

/** The handover set a worker gets from a successful local claim: the brief it is handed, the Markdown on disk, the response, the env. */
function handover(r: Json, l: Launch): HandoverArtifacts {
  const block = (r['codex'] ?? r['opencode']) as { env?: Record<string, string> } | undefined;
  return {
    briefJson: r['brief'] as Json,
    briefMarkdown: readFileSync(String(r['briefPath']), 'utf8'),
    response: r,
    env: block?.env ?? h0env(r),
    files: readdirSync(path.join(l.worktree, '.orchestrator')),
  };
}
/** A claude-code response carries no env block; the agent env is what a worker loop builds from ORCH_* facts. */
const h0env = (r: Json): Record<string, string> => ({ ORCH_TOKEN: String(r['token']), ...(r['commitPolicy'] === 'daemon' ? { ORCH_COMMIT_POLICY: 'daemon' } : {}) });

function expectSafePending(r: { status: number; body: Json }, l: Launch): void {
  expect(r.status).toBe(202);
  const pb = h0pending(l);
  expect(pendingResponseProblems(r.body, { token: l.token, keyHash: pb?.keyHash, credentialHash: pb?.credentialHash })).toEqual([]);
}
const h0pending = (l: Launch) => l.pendingBinding;

// ---------------------------------------------------------------------------------------------------------------

describe('Claude source becomes Codex under workspace-write and daemon commits', () => {
  for (const b of backends) {
    it.skipIf(!b.available)(`[${b.name}] pending answers carry no secret; success follows the rebuilt, promoted artifacts`, async () => {
      const h = await parked({ runner: { codex: { sandbox: 'workspace-write' } } as never }, b);
      const before = launchOf(h, 'T1');
      expect(before).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5', commitPolicy: 'agent' });
      const sourceBrief = briefOnDisk(before);

      const first = await h.orch.claim({ workerId: 'codex-1', taskId: 'T1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } });
      const reserved = launchOf(h, 'T1');
      expectSafePending(first, reserved);
      expect(reserved.pendingBinding!.target).toMatchObject({ runner: 'codex', model: 'gpt-6.2-astra', effort: 'high', commitPolicy: 'daemon' });

      // Staged, not yet complete: the repeat gets the same receipt; the source brief is still the one in place.
      const staged = await h.orch.stageBindingArtifacts(reserved.launchId);
      expect(staged.ok).toBe(true);
      const afterStage = launchOf(h, 'T1');
      expect(afterStage.status).toBe('claimable');
      expect(afterStage.pendingBinding!.artifacts).toMatchObject({ revision: afterStage.pendingBinding!.bindingId, access: 'local' });
      expect(JSON.stringify(afterStage.pendingBinding!.artifacts)).not.toContain(before.token);
      expect(briefOnDisk(afterStage)).toEqual(sourceBrief);
      expect(existsSync(path.join(before.worktree, '.orchestrator', stagedName('brief.json', afterStage.pendingBinding!.bindingId)))).toBe(true);
      const repeat = await h.orch.claim({ workerId: 'codex-1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } });
      expectSafePending(repeat, afterStage);
      expect(repeat.body).toMatchObject({ repeated: true, bindingId: first.body['bindingId'] });
      // The receipt and the bindingStaged event name digests only.
      for (const e of h.store.listEvents({ taskId: 'T1' })) expect(JSON.stringify(e)).not.toContain(before.token);

      // The tick completes it.
      await h.orch.tick();
      const bound = launchOf(h, 'T1');
      expect(bound).toMatchObject({ status: 'live', runner: 'codex', model: 'gpt-6.2-astra', effort: 'high', commitPolicy: 'daemon', worker: { id: 'codex-1' } });
      expect(bound.pendingBinding).toBeUndefined();
      expect(bound.binding).toMatchObject({ state: 'bound', bindingId: first.body['bindingId'], artifacts: { removed: ['mcp.json'] } });
      expect(h.store.getEntry('T1')!.lease!.expiresAt).toBe(bound.worker!.claimedAt + 60_000);
      expect(h.store.listEvents({ taskId: 'T1', kind: 'launch.profileBound' })).toHaveLength(1);
      expect(h.store.listEvents({ taskId: 'T1', kind: 'launch.profileBound' })[0]!.payload).toMatchObject({ provisional: { runner: 'claude-code', model: 'claude-opus-5-5', commitPolicy: 'agent' } });

      // The owner's repeat: a token, and only Codex artifacts.
      const ok = await h.orch.claim({ workerId: 'codex-1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ token: before.token, runner: 'codex', model: 'gpt-6.2-astra', effort: 'high', commitPolicy: 'daemon' });
      expect(ok.body['opencode']).toBeUndefined();
      const codex = ok.body['codex'] as Json;
      expect(codex['settings']).toMatchObject({ sandbox: 'workspace-write' });
      expect(codex['env']).toMatchObject({ ORCH_TOKEN: before.token, ORCH_COMMIT_POLICY: 'daemon' });
      expect(codex['profile']).toMatchObject({ model: 'gpt-6.2-astra', effortAction: 'preserve', credentialRef: { runner: 'codex', provider: 'openai', source: 'worker' } });
      const set = handover(ok.body, bound);
      expect(staleArtifactProblems(set, bound.binding!)).toEqual([]);
      expect(set.briefJson['runner']).toMatchObject({ kind: 'codex', commitPolicy: 'daemon', sandbox: 'workspace-write' });
      expect(set.briefJson['binding']).toMatchObject({ outcome: 'translated', effective: { runner: 'codex', model: 'gpt-6.2-astra' } });
      expect(set.briefMarkdown).toContain('the orchestrator commits what is uncommitted');
      expect(set.briefMarkdown).toContain('the Codex sandbox `workspace-write`');
      expect(set.briefMarkdown).toContain('model `gpt-6.2-astra`');
      expect(set.briefMarkdown).toContain(`Warning \`${(bound.binding!.warning as { id: string }).id}\``);
      expect(set.briefMarkdown).not.toContain('Commit all work on branch');
      expect(set.files).not.toContain('mcp.json');
      expect(set.files!.filter((f) => f.endsWith('.staged') || f.endsWith('.tmp'))).toEqual([]);
      const all = JSON.stringify([ok.body, set.briefMarkdown]);
      for (const secret of ['sk-ant-source-credential', 'sk-or-daemon-credential', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', bound.binding!.keyHash]) expect(all).not.toContain(secret);
      await b.check(h.store);
    });
  }
});

describe('Claude source binds to an OpenCode/OpenRouter cell', () => {
  it('the brief, claim and generated settings name the full model id, effort action, endpoint-policy digest and the credential reference', async () => {
    const h = await parked();
    const r = await h.orch.claim({ workerId: 'oc-1', taskId: 'T1', negotiation: { executionProfile: OPENCODE_PROFILE, claimKey: KEY } });
    expectSafePending(r, launchOf(h, 'T1'));
    await h.orch.tick();
    const bound = launchOf(h, 'T1');
    expect(bound).toMatchObject({ status: 'live', runner: 'opencode', model: DEEPSEEK, effort: 'high', commitPolicy: 'agent' });
    const ok = await h.orch.claim({ workerId: 'oc-1', negotiation: { executionProfile: OPENCODE_PROFILE, claimKey: KEY } });
    expect(ok.status).toBe(200);
    expect(ok.body['codex']).toBeUndefined();
    const oc = ok.body['opencode'] as Json;
    expect(oc['profile']).toEqual({
      model: DEEPSEEK,
      effort: 'high',
      effortAction: 'preserve',
      effortControl: 'controlled',
      servingProvider: 'openrouter',
      endpointPolicy: OR,
      endpointPolicyDigest: OR_DIGEST,
      credentialRef: { runner: 'opencode', provider: 'openrouter', source: 'worker' },
    });
    expect(Object.keys(oc['env'] as Json).filter((k) => /API_KEY|OPENROUTER|ANTHROPIC/.test(k))).toEqual([]);
    const set = handover(ok.body, bound);
    expect(staleArtifactProblems(set, bound.binding!)).toEqual([]);
    expect(set.briefJson['runner']).toMatchObject({ kind: 'opencode', permission: { mode: expect.any(String) } });
    expect(set.briefMarkdown).toContain(`model \`${DEEPSEEK}\` via \`openrouter\` under endpoint policy \`${OR}\` (\`${OR_DIGEST}\`)`);
    expect(set.briefMarkdown).toContain('OpenCode permission rules');
    expect(set.briefMarkdown).not.toContain('these Bash rules are in force');
    expect(JSON.stringify(ok.body)).not.toContain('sk-or-daemon-credential');
  });

  it('an omission binding completes with no final effort and says so; nothing reinstates a variant', async () => {
    const h = await parked();
    const r = await h.orch.claim({ workerId: 'oc-2', taskId: 'T2', negotiation: { executionProfile: OPENCODE_PROFILE, claimKey: KEY } });
    expectSafePending(r, launchOf(h, 'T2'));
    expect(launchOf(h, 'T2').pendingBinding!.target).toMatchObject({ model: QWEN, effort: null, effortAction: 'omit' });
    await h.orch.tick();
    const bound = launchOf(h, 'T2');
    expect(bound).toMatchObject({ status: 'live', runner: 'opencode', model: QWEN });
    expect(bound).not.toHaveProperty('effort');
    const ok = await h.orch.claim({ workerId: 'oc-2', negotiation: { executionProfile: OPENCODE_PROFILE, claimKey: KEY } });
    expect(ok.body['effort']).toBeUndefined();
    expect((ok.body['opencode'] as Json)['profile']).toMatchObject({ effort: null, effortAction: 'omit', effortControl: 'unadjustable' });
    const set = handover(ok.body, bound);
    expect(staleArtifactProblems(set, bound.binding!)).toEqual([]);
    expect(set.briefMarkdown).toContain('effort none: the target has no adjustable effort (requested high)');
    expect((set.briefJson['binding'] as Json)['effective']).toMatchObject({ effort: null });
  });
});

describe('a remote launch', () => {
  it('keeps the target brief on the row and answers with it, with no worktree', async () => {
    const h = await parked({ apiBaseUrl: 'http://orch.example:7070', runner: { access: 'remote', codex: { sandbox: 'workspace-write', commit: 'agent' } } as never });
    const before = launchOf(h, 'T1');
    expect(before).toMatchObject({ access: 'remote', worktree: '' });
    expect((before.briefJson!['runner'] as Json)['kind']).toBe('claude-code');
    const r = await h.orch.claim({ workerId: 'codex-r', access: 'remote', taskId: 'T1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } });
    expectSafePending(r, launchOf(h, 'T1'));
    await h.orch.tick();
    const bound = launchOf(h, 'T1');
    expect(bound).toMatchObject({ status: 'live', runner: 'codex', commitPolicy: 'agent', binding: { artifacts: { access: 'remote' } } });
    expect((bound.briefJson!['runner'] as Json)['kind']).toBe('codex');
    const ok = await h.orch.claim({ workerId: 'codex-r', access: 'remote', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } });
    expect(ok.status).toBe(200);
    expect(ok.body).not.toHaveProperty('worktree');
    const set: HandoverArtifacts = { briefJson: ok.body['brief'] as Json, briefMarkdown: String(ok.body['briefMarkdown']), response: ok.body, env: (ok.body['codex'] as { env: Record<string, string> }).env };
    expect(staleArtifactProblems(set, bound.binding!)).toEqual([]);
    expect(set.briefMarkdown).toContain('pushes the branch to `origin`');
  });
});

describe('completion never hands over a lapsed or tampered binding', () => {
  it('a reservation that lapses after staging is not completed, and the exact claimant reads the source brief', async () => {
    const h = await parked();
    const r = await h.orch.claim({ workerId: 'codex-1', taskId: 'T1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } });
    expect(r.status).toBe(202);
    const l = launchOf(h, 'T1');
    expect((await h.orch.stageBindingArtifacts(l.launchId)).ok).toBe(true);
    const source = briefOnDisk(l);
    h.advance(61_000);
    expect(await h.orch.completeNegotiatedBinding(l.launchId)).toMatchObject({ ok: false, reason: 'no active reservation' });
    expect(launchOf(h, 'T1')).toMatchObject({ status: 'claimable', runner: 'claude-code' });
    expect(briefOnDisk(l)).toEqual(source);
    const exact = await h.orch.claim({ workerId: 'claude-legacy', taskId: 'T1' });
    expect(exact.status).toBe(200);
    expect(exact.body).toMatchObject({ runner: 'claude-code', commitPolicy: 'agent' });
    expect((exact.body['brief'] as Json)['binding']).toBeUndefined();
    expect(exact.body['codex']).toBeUndefined();
  });

  it('a staged brief changed on disk fails its digest and is staged again, never served', async () => {
    const h = await parked();
    await h.orch.claim({ workerId: 'codex-1', taskId: 'T1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } });
    const l = launchOf(h, 'T1');
    expect((await h.orch.stageBindingArtifacts(l.launchId)).ok).toBe(true);
    const file = path.join(l.worktree, '.orchestrator', stagedName('brief.json', l.pendingBinding!.bindingId));
    const tampered = JSON.parse(readFileSync(file, 'utf8')) as Json;
    writeFileSync(file, JSON.stringify({ ...tampered, runner: { kind: 'claude-code', commitPolicy: 'agent' } }));
    const c = await h.orch.completeNegotiatedBinding(l.launchId);
    expect(c).toMatchObject({ ok: false });
    expect(launchOf(h, 'T1')).toMatchObject({ status: 'claimable' });
    expect(launchOf(h, 'T1').pendingBinding!.artifacts).toBeUndefined();
    // The next tick stages afresh and completes with the correct artifacts.
    await h.orch.tick();
    const bound = launchOf(h, 'T1');
    expect(bound.status).toBe('live');
    expect((briefOnDisk(bound).json['runner'] as Json)['kind']).toBe('codex');
  });

  it('the completion gate refuses a handover that would carry a source credential: nothing is promoted or made live', async () => {
    const h = await parked();
    await h.orch.claim({ workerId: 'codex-1', taskId: 'T1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } });
    const l = launchOf(h, 'T1');
    const source = briefOnDisk(l);
    const agentEnv = h.orch.agentEnv.bind(h.orch);
    h.orch.agentEnv = (x: Launch) => ({ ...agentEnv(x), ANTHROPIC_API_KEY: 'sk-ant-leak' });
    await h.orch.tick();
    const after = launchOf(h, 'T1');
    expect(after).toMatchObject({ status: 'claimable', runner: 'claude-code' });
    expect(after.binding).toBeUndefined();
    expect(after.pendingBinding!.artifacts).toBeDefined();
    expect(briefOnDisk(l)).toEqual(source);
    expect(h.store.listEvents({ taskId: 'T1', kind: 'launch.profileBound' })).toEqual([]);
    const repeat = await h.orch.claim({ workerId: 'codex-1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } });
    expectSafePending(repeat, after);
    // Once the environment is clean again the next tick completes it.
    h.orch.agentEnv = agentEnv;
    await h.orch.tick();
    expect(launchOf(h, 'T1')).toMatchObject({ status: 'live', runner: 'codex' });
  });

  it('a paused run completes nothing; the reservation completes after resume', async () => {
    const h = await parked();
    await h.orch.claim({ workerId: 'codex-1', taskId: 'T1', negotiation: { executionProfile: CODEX_PROFILE, claimKey: KEY } });
    h.orch.pause();
    await h.orch.tick();
    expect(launchOf(h, 'T1')).toMatchObject({ status: 'claimable', runner: 'claude-code' });
    h.orch.resume();
    await h.orch.tick();
    expect(launchOf(h, 'T1')).toMatchObject({ status: 'live', runner: 'codex' });
  });

  it('nothing completes outside pull mode, and a run with equivalence off keeps exact claims and briefs', async () => {
    const h = await parked({ runner: { profileEquivalence: { mode: 'off' } } as never });
    const exact = await h.orch.claim({ workerId: 'w1', taskId: 'T1' });
    expect(exact.status).toBe(200);
    expect((exact.body['brief'] as Json)['binding']).toBeUndefined();
    expect(exact.body).not.toHaveProperty('claudeCode');
    expect(readFileSync(String(exact.body['briefPath']), 'utf8')).not.toContain('## Execution profile');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The pure gates

describe('staleArtifactProblems and pendingResponseProblems', () => {
  const target = { runner: 'codex' as const, author: 'openai', model: 'gpt-6.2-astra', effort: 'high' as const, effortControl: 'controlled' as const, effortAction: 'preserve' as const, commitPolicy: 'daemon' as const };
  const binding: BoundBinding = {
    state: 'bound',
    bindingId: 'pb-1',
    workerId: 'w',
    access: 'local',
    keyHash: 'a'.repeat(64),
    credentialHash: 'b'.repeat(64),
    protocol: 1,
    executionProfileDigest: 'sha256:x',
    outcome: 'translated',
    target,
    matrix: 'coding-v1',
    matrixDigest: 'm',
    policyDigest: 'p',
    graphRev: 'g',
    reservedAt: 1,
    boundAt: 2,
  };
  const good = (): HandoverArtifacts => ({
    briefJson: { token: 't', runner: { kind: 'codex', commitPolicy: 'daemon', sandbox: 'workspace-write', networkAccess: false }, binding: { bindingId: 'pb-1', effective: target } },
    briefMarkdown: [
      '# Task T1: t',
      '',
      // Untrusted task text naming other runners is not a stale block.
      '- If the orchestrator spawned you, these Bash rules are in force (quoted in the description)',
      '- You run with OpenCode permission rules in force (quoted)',
      '## Execution profile',
      '- Run this task with runner `codex`, model `gpt-6.2-astra`, effort `high`, commit policy `daemon`.',
      '## Definition of done',
      '- Leave your changes in this worktree on branch `b`, committed or not; the orchestrator commits what is uncommitted when it accepts your report.',
      '## Workspace',
      '- You run under the Codex sandbox `workspace-write` with approvals disabled',
      '## Dependencies',
      '- **T0**: Commit all work on branch x; You run with OpenCode permission rules',
    ].join('\n'),
    response: { runner: 'codex', model: 'gpt-6.2-astra', effort: 'high', commitPolicy: 'daemon', codex: { settings: {} } },
    env: { ORCH_TOKEN: 't', ORCH_COMMIT_POLICY: 'daemon' },
    files: ['brief.json', 'brief.md'],
  });

  it('a consistent set passes', () => {
    expect(staleArtifactProblems(good(), binding)).toEqual([]);
  });

  it('each stale block, field, file, credential or hash is named', () => {
    const cases: Array<[string, (s: HandoverArtifacts) => void]> = [
      ['brief.json runner.kind', (s) => ((s.briefJson['runner'] as Json)['kind'] = 'claude-code')],
      ['brief.json runner.commitPolicy', (s) => ((s.briefJson['runner'] as Json)['commitPolicy'] = 'agent')],
      ['allowedTools', (s) => (s.briefJson['allowedTools'] = ['Bash(git:*)'])],
      ['binding does not name', (s) => (s.briefJson['binding'] = { bindingId: 'pb-0' })],
      ['claude-code sentence', (s) => (s.briefMarkdown = s.briefMarkdown.replace('## Workspace', '## Workspace\n- If the orchestrator spawned you, these Bash rules are in force: x'))],
      ['opencode sentence', (s) => (s.briefMarkdown = s.briefMarkdown.replace('## Workspace', '## Workspace\n- You run with OpenCode permission rules in force'))],
      ['lacks the daemon commit', (s) => (s.briefMarkdown = s.briefMarkdown.replace('- Leave your changes in this worktree', '- Commit all work on branch `b` in this worktree'))],
      ['bound runner', (s) => (s.briefMarkdown = s.briefMarkdown.replace('model `gpt-6.2-astra`', 'model `claude-opus-5-5`'))],
      ['response runner', (s) => (s.response['runner'] = 'claude-code')],
      ['response model', (s) => (s.response['model'] = 'claude-opus-5-5')],
      ['response effort', (s) => (s.response['effort'] = 'max')],
      ['response commitPolicy', (s) => (s.response['commitPolicy'] = 'agent')],
      ['lacks the codex block', (s) => delete s.response['codex']],
      ['stale opencode block', (s) => (s.response['opencode'] = {})],
      ['ORCH_COMMIT_POLICY', (s) => delete s.env['ORCH_COMMIT_POLICY']],
      ['credential ANTHROPIC_API_KEY', (s) => (s.env['ANTHROPIC_API_KEY'] = 'x')],
      ['credential OPENROUTER_API_KEY', (s) => (s.env['OPENROUTER_API_KEY'] = 'x')],
      ['mcp.json of claude-code', (s) => (s.files = [...s.files!, 'mcp.json'])],
      ['opencode.json of opencode', (s) => (s.files = [...s.files!, 'opencode.json'])],
      ['hash', (s) => (s.response['leak'] = 'b'.repeat(64))],
    ];
    for (const [needle, mutate] of cases) {
      const s = good();
      mutate(s);
      const problems = staleArtifactProblems(s, binding);
      expect(problems.some((p) => p.includes(needle)), `${needle}: ${JSON.stringify(problems)}`).toBe(true);
    }
    // A non-codex target must not carry a Codex sandbox block.
    const oc = { ...binding, target: { ...target, runner: 'opencode' as const, commitPolicy: 'agent' as const } };
    const s = good();
    (s.briefJson['runner'] as Json)['kind'] = 'opencode';
    (s.briefJson['runner'] as Json)['commitPolicy'] = 'agent';
    expect(staleArtifactProblems(s, oc).some((p) => p.includes('Codex sandbox block'))).toBe(true);
  });

  it('a pending answer may carry the receipt and the public binding, never a token, brief, env or hash', () => {
    const secrets = { token: 'launch-token-xyz', keyHash: 'a'.repeat(64), credentialHash: 'b'.repeat(64) };
    expect(pendingResponseProblems({ ok: true, pending: true, bindingId: 'pb-1', binding: { target } }, secrets)).toEqual([]);
    for (const [k, v] of [['token', 'launch-token-xyz'], ['brief', {}], ['briefPath', '/x'], ['codex', {}], ['env', {}], ['note', 'launch-token-xyz'], ['h', 'a'.repeat(64)], ['x', { ORCH_TOKEN: 'y' }]] as const) {
      expect(pendingResponseProblems({ ok: true, [k]: v }, secrets).length, k).toBeGreaterThan(0);
    }
  });
});

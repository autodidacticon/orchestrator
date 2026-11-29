/**
 * provider-profile-equivalence task 4.3: the documented request examples run.
 *
 * Every fenced block marked `<!-- example: <id> -->` in docs/provider-profile-equivalence.md and in the host READMEs is
 * read from the file itself (no copy lives here) and fed to the real validators and a real daemon:
 * - policies to profileEquivalenceConfigSchema and, through makeSlice, to a pull-equivalent daemon;
 * - execution profiles to parseProfileField, the negotiated claim's own parser;
 * - the preview and negotiated claim bodies to POST /v1/claims/preview and POST /v1/claims with the worker token;
 * - the configure body to PUT /v1/config; the exact-label issue to mapIssues; the documented endpoint digest to
 *   endpointPolicyDigestOf, and the documented recovery recipe (a wrong digest names the run's) to the preview.
 * Spawn and mixed previews stay exact, and the default policy is off. No model is called.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { mapIssues } from '../../../src/import/mapping.js';
import { parseProfileField } from '../../../src/launch/negotiation.js';
import { endpointPolicyDigestOf } from '../../../src/runner/endpoint-policy.js';
import { DEFAULT_PROFILE_EQUIVALENCE, policyDigestOf, profileEquivalenceConfigSchema } from '../../../src/runner/equivalence-config.js';
import { endpointPolicySchema } from '../../../src/runner/equivalence.js';
import { makeSlice, type SliceHarness } from '../../slice/harness.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const GUIDE = 'docs/provider-profile-equivalence.md';
type Json = Record<string, any>;

/** The fenced block that follows `<!-- example: id -->` in a file. */
export function example(file: string, id: string): { lang: string; text: string } {
  const text = readFileSync(path.join(root, file), 'utf8');
  const at = text.indexOf(`<!-- example: ${id} -->`);
  if (at < 0) throw new Error(`${file} has no example ${id}`);
  // A fence may be indented inside a list item; its body is de-indented by the fence's indent.
  const m = /^([ \t]*)```(\w*)\n([\s\S]*?)\n\1```/m.exec(text.slice(at));
  if (!m) throw new Error(`${file} example ${id} has no fenced block`);
  const indent = m[1]!;
  return { lang: m[2]!, text: m[3]!.split('\n').map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l)).join('\n') };
}

/** Every example id in a file. */
export function exampleIds(file: string): string[] {
  return [...readFileSync(path.join(root, file), 'utf8').matchAll(/<!-- example: ([\w.-]+) -->/g)].map((m) => m[1]!);
}

const data = (file: string, id: string): Json => {
  const e = example(file, id);
  return (e.lang === 'yaml' ? parseYaml(e.text) : JSON.parse(e.text)) as Json;
};

const WORKER = 'worker-token-0123456789abcdef';
const OPERATOR = 'operator-token-0123456789abcdef';

let h: SliceHarness | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
afterEach(async () => {
  if (timer) clearInterval(timer);
  timer = undefined;
  await h?.cleanup();
  h = undefined;
});

async function call(method: string, route: string, token: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${h!.orch.apiBaseUrl}${route}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}

async function slice(graph: string, runner: Json): Promise<SliceHarness> {
  h = await makeSlice({ graph, tokens: { worker: WORKER, operator: OPERATOR }, config: { leaseTtlMs: 60_000, runner: { claimWindowMs: 60_000, confirmProfile: false, ...runner } as never } });
  return h;
}

const node = (id: string, extra = '') => `  - { id: ${id}, title: ${id}, description: d, acceptanceCriteria: [a], deps: []${extra} }\n`;

describe('the guide examples are valid configuration', () => {
  it('every policy example passes the daemon validator, and the file and configure forms are the same policy', () => {
    const file = data(GUIDE, 'policy-file')['runner'];
    const configure = data(GUIDE, 'policy-configure')['profileEquivalence'];
    const opencode = data(GUIDE, 'policy-opencode')['runner'];
    expect(file['mode']).toBe('pull');
    expect(opencode['mode']).toBe('pull');
    const parsed = [file['profileEquivalence'], configure, opencode['profileEquivalence']].map((p) => profileEquivalenceConfigSchema.parse(p));
    expect(policyDigestOf(parsed[0]!)).toBe(policyDigestOf(parsed[1]!));
    for (const p of parsed) expect(p).toMatchObject({ mode: 'pull-equivalent', matrix: 'coding-v1', allowLossyEffort: false });
  });

  it('the default policy is off, as the guide says', () => {
    expect(DEFAULT_PROFILE_EQUIVALENCE.mode).toBe('off');
    expect(readFileSync(path.join(root, GUIDE), 'utf8')).toContain('`runner.profileEquivalence.mode` is `off` unless the operator sets it');
  });

  it('every execution profile example passes the negotiated claim parser', () => {
    for (const id of ['profile-codex', 'profile-claude', 'profile-opencode']) {
      const r = parseProfileField(data(GUIDE, id));
      expect(r.ok, `${id}: ${JSON.stringify(r)}`).toBe(true);
    }
    for (const id of ['preview-request', 'claim-request']) expect(parseProfileField(data(GUIDE, id)['executionProfile']).ok, id).toBe(true);
  });

  it('the documented endpoint-policy digest is the digest of the documented endpoint policy', () => {
    const policy = endpointPolicySchema.parse(data(GUIDE, 'policy-opencode')['runner']['profileEquivalence']['endpointPolicies'][0]);
    expect(data(GUIDE, 'profile-opencode')['inventory'][0]['endpointPolicyDigest']).toBe(endpointPolicyDigestOf(policy));
  });

  it('the exact-label issue imports as profilePolicy: exact with its selectors and labels kept', () => {
    const issue = data(GUIDE, 'exact-label');
    const epic = { id: 'E', title: 'Epic', state: 'open' };
    const { nodes } = mapIssues({ root: 'E', issues: [epic, { ...issue, parent: 'E' }] });
    expect(nodes.filter((n) => n.id === 'GH-7')).toEqual([expect.objectContaining({ id: 'GH-7', runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high', profilePolicy: 'exact', labels: issue['labels'] })]);
    const typo = { ...issue, labels: ['profile-policy:excat'] };
    expect(() => mapIssues({ root: 'E', issues: [epic, { ...typo, parent: 'E' }] })).toThrow(/profile-policy:excat/);
  });
});

describe('the guide examples against a real daemon', () => {
  it('a Codex worker previews and claims a Claude Code task under the file policy, with one warning', async () => {
    const runner = data(GUIDE, 'policy-file')['runner'];
    await slice(`nodes:\n${node('T1')}${node('T4', ', runner: claude-code, profilePolicy: exact')}`, runner);
    await h!.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 2);

    const preview = await call('POST', '/v1/claims/preview', WORKER, data(GUIDE, 'preview-request'));
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({ claimWith: 'negotiated', verdict: 'claim', policyMode: 'pull-equivalent' });
    expect(preview.body['eligible']).toEqual([expect.objectContaining({ taskId: 'T1', outcome: 'translated', ruleId: 'coding-v1.complex.codex', effective: expect.objectContaining({ model: 'gpt-6.2-astra' }) })]);
    expect(preview.body['incompatible']).toEqual([expect.objectContaining({ taskId: 'T4', reason: 'exact-policy' })]);
    // The legacy per-kind count still sees no Codex work.
    expect((await call('GET', '/v1/status', OPERATOR)).body['workByKind']?.['codex']?.['claimable'] ?? 0).toBe(0);

    const body = JSON.parse(
      example(GUIDE, 'claim-request')
        .text.replace('<a random secret of at least 16 characters, kept for the worker\'s life>', 'k'.repeat(32))
        .replace('<graphRev from the preview>', String(preview.body['graphRev']))
        .replace('<policyDigest from the preview>', String(preview.body['policyDigest'])),
    ) as Json;
    // Binding preparation completes on the daemon's tick.
    timer = setInterval(() => void h?.orch.tick(), 100);
    let claim = await call('POST', '/v1/claims', WORKER, body);
    for (let i = 0; claim.status === 202 && i < 50; i++) {
      await new Promise((r) => setTimeout(r, Math.min(Number(claim.body['retryAfterMs'] ?? 100), 500)));
      claim = await call('POST', '/v1/claims', WORKER, body);
    }
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    expect(claim.body).toMatchObject({ taskId: 'T1', runner: 'codex', model: 'gpt-6.2-astra', effort: 'medium' });
    expect(claim.body['binding']['warning']['id']).toMatch(/^pw-/);
    const status = (await call('GET', '/v1/status', OPERATOR)).body;
    expect(status['substitutionWarnings']).toEqual([expect.objectContaining({ taskId: 'T1', warningId: claim.body['binding']['warning']['id'], requested: 'claude-code/claude-opus-5-5/medium', effective: 'codex/gpt-6.2-astra/medium' })]);
    // The issue's selectors are unchanged.
    expect(h!.orch.selectionFor('T1')).toMatchObject({ runner: 'claude-code' });
  });

  it('the configure body turns a default run pull-equivalent; before it the preview is exact; a launch parked before stays exact-only', async () => {
    await slice(`nodes:\n${node('T1')}`, { mode: 'pull' });
    await h!.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const before = await call('POST', '/v1/claims/preview', WORKER, data(GUIDE, 'preview-request'));
    expect(before.body).toMatchObject({ policyMode: 'off', claimWith: 'exact', negotiation: { code: 'negotiationUnavailable' } });
    const put = await call('PUT', '/v1/config', OPERATOR, data(GUIDE, 'policy-configure'));
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const status = (await call('GET', '/v1/status', OPERATOR)).body;
    expect(status['config']['profileEquivalence']['source']).toBe('argument');
    const after = await call('POST', '/v1/claims/preview', WORKER, data(GUIDE, 'preview-request'));
    expect(after.body).toMatchObject({ policyMode: 'pull-equivalent', claimWith: 'negotiated' });
    // As the guide says: a launch parked before the policy applied is not translated (legacyLaunch) until it is prepared again.
    expect(after.body['eligible']).toEqual([]);
    expect(after.body['incompatible']).toEqual([expect.objectContaining({ taskId: 'T1', reason: 'legacyLaunch' })]);
    expect(readFileSync(path.join(root, GUIDE), 'utf8').replace(/\s+/g, ' ')).toContain('stays exact-only (`legacyLaunch` in the preview');
  });

  it('an OpenCode worker with the documented inventory is offered a Sonnet task as DeepSeek through OpenRouter; a wrong digest names the run\'s', async () => {
    const runner = data(GUIDE, 'policy-opencode')['runner'];
    await slice(`nodes:\n${node('T1', ', runner: claude-code, model: claude-sonnet-5-5, effort: high')}`, runner);
    await h!.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    const profile = data(GUIDE, 'profile-opencode');
    const preview = await call('POST', '/v1/claims/preview', WORKER, { workerId: 'oc-1', access: 'local', runner: 'opencode', executionProfile: profile });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body['eligible']).toEqual([
      expect.objectContaining({ taskId: 'T1', outcome: 'translated', effective: expect.objectContaining({ runner: 'opencode', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'high' }) }),
    ]);

    const digest = profile['inventory'][0]['endpointPolicyDigest'] as string;
    const wrong = structuredClone(profile);
    wrong['inventory'][0]['endpointPolicyDigest'] = `sha256:${'0'.repeat(64)}`;
    const stale = await call('POST', '/v1/claims/preview', WORKER, { workerId: 'oc-1', access: 'local', runner: 'opencode', executionProfile: wrong });
    expect(stale.status, JSON.stringify(stale.body)).toBe(200);
    expect(stale.body['eligible']).toEqual([]);
    expect(JSON.stringify(stale.body['incompatible'])).toContain(`but the run's is ${digest}`);
  });

  it.each(['spawn', 'mixed'])('a %s run never translates: the documented preview answers exact', async (mode) => {
    const runner = { ...data(GUIDE, 'policy-file')['runner'], mode };
    await slice(`nodes:\n${node('T1', ', behavior: hang')}`, runner);
    const preview = await call('POST', '/v1/claims/preview', WORKER, data(GUIDE, 'preview-request'));
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({ claimWith: 'exact', negotiation: { available: false, code: 'negotiationUnavailable' } });
    expect(preview.body['eligible'] ?? []).toEqual([]);
  });

  it('the documented availability refresh answers the operator', async () => {
    await slice(`nodes:\n${node('T1', ', behavior: hang')}`, { mode: 'spawn' });
    const r = await call('POST', '/v1/runners/availability/refresh', OPERATOR);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, mode: 'spawn' });
    expect(readFileSync(path.join(root, GUIDE), 'utf8')).toContain('`POST /v1/runners/availability/refresh` (operator token)');
  });
});

const CODEX_README = 'hosts/codex/README.md';
const OPENCODE_README = 'hosts/opencode/README.md';
const CLAUDE_README = 'hosts/claude-code/README.md';

describe('every documented example is exercised here', () => {
  it('the example ids in each file are exactly the ones this suite runs', () => {
    expect(exampleIds(GUIDE).sort()).toEqual(['claim-request', 'exact-label', 'policy-configure', 'policy-file', 'policy-opencode', 'preview-request', 'profile-claude', 'profile-codex', 'profile-opencode']);
    expect(exampleIds(CODEX_README)).toEqual(['codex-profile']);
    expect(exampleIds(OPENCODE_README).sort()).toEqual(['opencode-policy', 'opencode-profile']);
    expect(exampleIds(CLAUDE_README)).toEqual(['workflow-args']);
  });
});

describe('the host README examples', () => {
  it('the profiles pass the claim parser; the OpenCode README policy and profile are the guide\'s; the workflow args are what work.js accepts', () => {
    expect(parseProfileField(data(CODEX_README, 'codex-profile')).ok).toBe(true);
    expect(parseProfileField(data(OPENCODE_README, 'opencode-profile')).ok).toBe(true);
    const ocPolicy = profileEquivalenceConfigSchema.parse(data(OPENCODE_README, 'opencode-policy')['runner']['profileEquivalence']);
    expect(policyDigestOf(ocPolicy)).toBe(policyDigestOf(profileEquivalenceConfigSchema.parse(data(GUIDE, 'policy-opencode')['runner']['profileEquivalence'])));
    expect(data(OPENCODE_README, 'opencode-profile')).toEqual(data(GUIDE, 'profile-opencode'));
    const args = data(CLAUDE_README, 'workflow-args');
    expect(parseProfileField(args['executionProfile']).ok).toBe(true);
    expect(args['executionProfile']['runner']).toBe('claude-code');
    expect(args['claimKey'].length).toBeGreaterThanOrEqual(16);
    expect(args['claimKey'].length).toBeLessThanOrEqual(240);
    expect(args['claimKey'].trim()).toBe(args['claimKey']);
  });

  it('the Codex README profile takes a Claude Code task as gpt-6.2-astra; the Claude Code README profile takes a Codex Sol task as Sonnet and refuses ultra without allowLossyEffort', async () => {
    const runner = data(GUIDE, 'policy-file')['runner'];
    await slice(`nodes:\n${node('T1')}${node('T2', ', runner: codex, model: gpt-6.2-sol, effort: high')}${node('T3', ', runner: codex, model: gpt-6.2-sol, effort: ultra')}`, runner);
    await h!.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 3);
    const codex = await call('POST', '/v1/claims/preview', WORKER, { workerId: 'cx-1', access: 'local', runner: 'codex', executionProfile: data(CODEX_README, 'codex-profile') });
    expect(codex.status, JSON.stringify(codex.body)).toBe(200);
    expect(codex.body['eligible']).toEqual(
      expect.arrayContaining([expect.objectContaining({ taskId: 'T1', outcome: 'translated', ruleId: 'coding-v1.complex.codex', effective: expect.objectContaining({ runner: 'codex', model: 'gpt-6.2-astra', effort: 'medium' }) })]),
    );
    const args = data(CLAUDE_README, 'workflow-args');
    const claude = await call('POST', '/v1/claims/preview', WORKER, { workerId: 'work-1-1', access: 'local', runner: 'claude-code', executionProfile: args['executionProfile'] });
    expect(claude.status, JSON.stringify(claude.body)).toBe(200);
    const eligible = claude.body['eligible'] as Json[];
    expect(eligible.find((e) => e['taskId'] === 'T2')).toMatchObject({ outcome: 'translated', effective: { runner: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' } });
    expect(eligible.find((e) => e['taskId'] === 'T3')).toBeUndefined();
    expect(claude.body['incompatible']).toEqual(expect.arrayContaining([expect.objectContaining({ taskId: 'T3', reason: 'lossy-effort-disallowed' })]));
  });
});

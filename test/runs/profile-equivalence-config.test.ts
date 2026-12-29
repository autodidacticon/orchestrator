/**
 * runner.profileEquivalence as a configuration key: file layer, durable override, `--set`, report.
 * See openspec/changes/provider-profile-equivalence specs/model-selection "Profile equivalence configuration surfaces"
 * and "Profile equivalence policy", design §4.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { stringify as toYaml } from 'yaml';
import { type ConfigInput, defaultConfig, loadConfig } from '../../src/config.js';
import { codingV1Digest } from '../../src/runner/coding-v1.js';
import { DEFAULT_PROFILE_EQUIVALENCE_DIGEST, matrixDigestOf } from '../../src/runner/equivalence-config.js';
import { contentDigest, parseProfileEquivalencePolicy } from '../../src/runner/equivalence.js';
import { applyOverridePatch, configSummary, mergeOverrides, type Overrides, parseOverridePatch, parseSetFlags, readOverrides, reportOf, resolveLayers } from '../../src/runs/resolve.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Matrix A: the 1.1 fixture policy (several targets, rules, endpoint policies). */
const policyA = JSON.parse(readFileSync(path.join(here, '../fixtures/equivalence/policy.json'), 'utf8')) as Record<string, unknown>;
/** Matrix B: a different complete policy. */
const policyB = { mode: 'off', allowLossyEffort: true, allowedTargets: [{ runner: 'codex', provider: 'openai' }] };
const digestOf = (p: unknown): string => {
  const r = parseProfileEquivalencePolicy(p);
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value.digest;
};
/** A repository whose orchestrator.yaml holds exactly `raw`. */
const file = (raw: ConfigInput) => ({ base: defaultConfig(raw), fileRaw: raw as Record<string, unknown> });
/** A key-order permutation of a JSON value, recursively (arrays keep their order). */
const reversed = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(reversed) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reversed(x)])) : v;
const kvStore = (doc?: unknown) => ({ getKv: (k: string) => (k === 'config.overrides' && doc !== undefined ? JSON.stringify(doc) : undefined) });

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe('runner.profileEquivalence: default off', () => {
  it('a run without a policy resolves mode off from the default layer, and the override document holds no such key', () => {
    const r = resolveLayers({ base: defaultConfig(), fileRaw: {} });
    expect(r.profileEquivalence).toMatchObject({ source: 'default', revision: 'coding-v1', digest: DEFAULT_PROFILE_EQUIVALENCE_DIGEST, matrixDigest: codingV1Digest() });
    expect(r.profileEquivalence.value).toEqual({ version: 1, mode: 'off', matrix: 'coding-v1', allowLossyEffort: false, allowedTargets: [], endpointPolicies: [], aliases: [], targets: [], rules: [] });
    expect(r.config.runner.profileEquivalence.mode).toBe('off');
    expect(r.overrides).toEqual({});
    // The default digest is the 1.1 digest of an absent policy.
    expect(DEFAULT_PROFILE_EQUIVALENCE_DIGEST).toBe(digestOf(undefined));
    // No file: an in-memory config equal to the default reads `default`, one that differs reads `file`.
    expect(resolveLayers({ base: defaultConfig() }).profileEquivalence.source).toBe('default');
    expect(resolveLayers({ base: defaultConfig({ runner: { profileEquivalence: policyB as never } }) }).profileEquivalence.source).toBe('file');
    // Other keys' resolution is unchanged by the new key.
    const before = resolveLayers({ base: defaultConfig(), fileRaw: {} });
    expect(before.kind).toEqual({ value: 'claude-code', source: 'default' });
    expect(before.model.value).toBe('claude-opus-5-5');
  });

  it('a patch or --set flags that do not name the policy leave it out of the stored document', () => {
    const inputs = { base: defaultConfig(), fileRaw: {} };
    const applied = applyOverridePatch(inputs, {}, { capacity: 3 });
    expect(applied).toMatchObject({ ok: true, next: { capacity: 3 } });
    expect(applied.ok && 'profileEquivalence' in applied.next).toBe(false);
    expect('profileEquivalence' in parseSetFlags(['capacity=3'])).toBe(false);
  });
});

describe('runner.profileEquivalence: the file layer', () => {
  it('the file sets matrix A: reported from the file with its revision, digest and bundled matrix digest', () => {
    const r = resolveLayers(file({ runner: { profileEquivalence: policyA as never } }));
    expect(r.profileEquivalence).toMatchObject({ source: 'file', revision: 'coding-v1', digest: digestOf(policyA), matrixDigest: codingV1Digest() });
    expect(r.config.runner.profileEquivalence.mode).toBe('pull-equivalent');
    const report = reportOf(r, 1);
    expect(report.config.profileEquivalence).toMatchObject({ source: 'file', digest: digestOf(policyA), revision: 'coding-v1' });
    // The compact config.resolved summary carries the source, revision and digest, not the whole policy.
    expect(configSummary(report)['profileEquivalence']).toEqual({ mode: 'pull-equivalent', revision: 'coding-v1', source: 'file', digest: digestOf(policyA), matrixDigest: codingV1Digest() });
  });

  it('loads the policy from YAML with the same digest as JSON in another key order, and refuses a bad file naming the field', async () => {
    const d = mkdtempSync(path.join(tmpdir(), 'orch-pe-cfg-'));
    dirs.push(d);
    const good = path.join(d, 'good.yaml');
    writeFileSync(good, toYaml({ runner: { profileEquivalence: reversed(policyA) } }));
    const cfg = await loadConfig(good);
    expect(contentDigest(cfg.runner.profileEquivalence)).toBe(digestOf(policyA));
    const bad = path.join(d, 'bad.yaml');
    const dup = { ...policyA, aliases: [...(policyA['aliases'] as unknown[]), (policyA['aliases'] as unknown[])[1]] };
    writeFileSync(bad, toYaml({ runner: { profileEquivalence: dup } }));
    await expect(loadConfig(bad)).rejects.toThrow(/runner.*profileEquivalence.*aliases.*duplicate alias sonnet|duplicate alias sonnet/s);
    const unknownMatrix = path.join(d, 'matrix.yaml');
    writeFileSync(unknownMatrix, toYaml({ runner: { profileEquivalence: { matrix: 'coding-v9' } } }));
    const err = (await loadConfig(unknownMatrix).catch((e: unknown) => e)) as { issues?: Array<{ path: unknown[]; message: string }> };
    expect(err.issues?.[0]).toMatchObject({ path: ['runner', 'profileEquivalence', 'matrix'], message: expect.stringContaining('unknown matrix revision "coding-v9"') });
  });
});

describe('runner.profileEquivalence: durable override', () => {
  it('file A, override B, then clear: reports B from argument and then A from file, with their digests', () => {
    const inputs = file({ runner: { profileEquivalence: policyA as never } });
    const set = applyOverridePatch(inputs, {}, { profileEquivalence: policyB });
    if (!set.ok) throw new Error(set.error);
    const withB = resolveLayers(inputs, set.next);
    expect(withB.profileEquivalence).toMatchObject({ source: 'argument', revision: 'coding-v1', digest: digestOf(policyB) });
    expect(withB.config.runner.profileEquivalence).toMatchObject({ mode: 'off', allowLossyEffort: true, targets: [], rules: [] });
    const cleared = applyOverridePatch(inputs, set.next, { profileEquivalence: null });
    if (!cleared.ok) throw new Error(cleared.error);
    expect(cleared.next).toEqual({});
    const withA = resolveLayers(inputs, cleared.next);
    expect(withA.profileEquivalence).toMatchObject({ source: 'file', digest: digestOf(policyA) });
  });

  it('an override replaces the whole policy: {} over file A has no targets or rules and is off, from argument', () => {
    const inputs = file({ runner: { profileEquivalence: policyA as never } });
    const r = applyOverridePatch(inputs, {}, { profileEquivalence: {} });
    if (!r.ok) throw new Error(r.error);
    const resolved = resolveLayers(inputs, r.next);
    expect(resolved.profileEquivalence).toMatchObject({ source: 'argument', digest: DEFAULT_PROFILE_EQUIVALENCE_DIGEST });
    expect(resolved.config.runner.profileEquivalence).toMatchObject({ mode: 'off', allowedTargets: [], targets: [], rules: [], endpointPolicies: [], aliases: [] });
    // A second override replaces the first whole: no field of A or B survives into C.
    const parsedA = parseOverridePatch({ profileEquivalence: policyA });
    if (!parsedA.ok) throw new Error(parsedA.error);
    const withA = mergeOverrides({}, parsedA.patch);
    const c = applyOverridePatch(inputs, withA, { profileEquivalence: { allowLossyEffort: true } });
    if (!c.ok) throw new Error(c.error);
    expect(c.next.profileEquivalence).toMatchObject({ mode: 'off', allowLossyEffort: true, targets: [], rules: [] });
  });

  it('a refused policy refuses the whole patch, naming the field inside the policy', () => {
    const inputs = file({ runner: { profileEquivalence: policyA as never } });
    const current: Overrides = { capacity: 5 };
    const dupAlias = { ...policyB, aliases: [
      { alias: 'sonnet', author: 'anthropic', model: 'claude-sonnet-5-5', runner: 'claude-code', role: 'general' },
      { alias: 'sonnet', author: 'anthropic', model: 'claude-sonnet-5-5', runner: 'claude-code', role: 'general' },
    ] };
    const cases: Array<[unknown, string]> = [
      [dupAlias, 'profileEquivalence.aliases.1.alias'],
      [{ matrix: 'coding-v9' }, 'profileEquivalence.matrix'],
      [{ mode: 'always' }, 'profileEquivalence.mode'],
      [{ allowedTargets: [{ runner: 'codex', provider: 'openai', extra: 1 }] }, 'profileEquivalence.allowedTargets.0.extra'],
      [{ unknownField: true }, 'profileEquivalence.unknownField'],
      ['pull-equivalent', 'profileEquivalence'],
    ];
    for (const [policy, key] of cases) {
      const r = applyOverridePatch(inputs, current, { capacity: 3, profileEquivalence: policy });
      expect(r, key).toMatchObject({ ok: false, key });
    }
    // Missing reference: a target naming an endpoint policy that does not exist.
    const missingRef = applyOverridePatch(inputs, current, { profileEquivalence: { allowedTargets: [{ runner: 'opencode', provider: 'deepseek', servingProvider: 'openrouter', endpointPolicy: 'nope' }] } });
    expect(missingRef.ok).toBe(false);
    expect(!missingRef.ok && missingRef.key.startsWith('profileEquivalence.allowedTargets.0')).toBe(true);
    // A refused patch never reaches the document.
    expect(current).toEqual({ capacity: 5 });
  });

  it('a stored policy survives a restart: the document re-read from the store resolves to the same value, source and digest', () => {
    const inputs = file({ runner: { profileEquivalence: policyA as never } });
    const set = applyOverridePatch(inputs, {}, { profileEquivalence: reversed(policyB), capacity: 3 });
    if (!set.ok) throw new Error(set.error);
    const before = resolveLayers(inputs, set.next).profileEquivalence;
    // What the daemon stores under config.overrides, read by a new process.
    const reread = readOverrides(kvStore(JSON.parse(JSON.stringify(set.next))));
    const after = resolveLayers(inputs, reread).profileEquivalence;
    expect(after).toEqual(before);
    expect(after).toMatchObject({ source: 'argument', digest: digestOf(policyB) });
  });
});

describe('runner.profileEquivalence: --set', () => {
  it('takes the complete policy as one JSON object; key order does not change the digest', () => {
    const one = parseSetFlags([`profileEquivalence=${JSON.stringify(policyA)}`]);
    const two = parseSetFlags([`profileEquivalence=${JSON.stringify(reversed(policyA))}`]);
    expect(contentDigest(one.profileEquivalence)).toBe(digestOf(policyA));
    expect(contentDigest(two.profileEquivalence)).toBe(digestOf(policyA));
    // The string startDaemon builds from a parsed override reaches the same policy and digest.
    const startArg = `profileEquivalence=${JSON.stringify(one.profileEquivalence)}`;
    expect(contentDigest(parseSetFlags([startArg]).profileEquivalence)).toBe(digestOf(policyA));
    const r = resolveLayers({ base: defaultConfig(), fileRaw: {} }, one);
    expect(r.profileEquivalence).toMatchObject({ source: 'argument', digest: digestOf(policyA) });
  });

  it('refuses a non-object, a repeated flag, and an invalid policy naming the field', () => {
    expect(() => parseSetFlags(['profileEquivalence=pull-equivalent'])).toThrow(/profileEquivalence expects the complete policy as a JSON object/);
    expect(() => parseSetFlags(['profileEquivalence=[]'])).toThrow(/JSON object/);
    expect(() => parseSetFlags(['profileEquivalence={}', 'profileEquivalence={}'])).toThrow(/given twice/);
    expect(() => parseSetFlags(['profileEquivalence={"matrix":"coding-v9"}'])).toThrow(/--set profileEquivalence\.matrix: unknown matrix revision/);
    expect(() => parseSetFlags(['profileEquivalence.mode=off'])).toThrow(/unknown key/);
  });
});

describe('bundled matrices', () => {
  it('coding-v1 is bundled with its content digest; another name is not', () => {
    expect(matrixDigestOf('coding-v1')).toBe(codingV1Digest());
    expect(matrixDigestOf('coding-v2')).toBeUndefined();
    expect(matrixDigestOf('constructor')).toBeUndefined();
  });
});

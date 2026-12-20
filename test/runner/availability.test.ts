import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { programOf, probeRunner, type ProbeFs, type ProbeInput, RunnerAvailabilityCache, type RunnerAvailability } from '../../src/runner/availability.js';
import { DEFAULT_CLAUDE_COMMAND, DEFAULT_CODEX_COMMAND, DEFAULT_OPENCODE_COMMAND } from '../../src/runner/command.js';
import { defaultProfileEquivalence, parseProfileEquivalencePolicy } from '../../src/runner/equivalence.js';
import { spawnAlternatives } from '../../src/runner/resolve-profile.js';

// provider-profile-equivalence task 2.4: specs/model-selection "Spawn availability diagnostics" and "Spawn and mixed
// preserve requested profiles"; design §7 "Spawn availability".

/** A file system of executable paths; `notExec` exist without the execute bit. */
function fakeFs(exec: Iterable<string>, notExec: Iterable<string> = []): ProbeFs & { calls: string[]; exec: Set<string> } {
  const e = new Set(exec);
  const n = new Set(notExec);
  const calls: string[] = [];
  return {
    calls,
    exec: e,
    async isExecutable(file) {
      calls.push(file);
      return e.has(file) ? 'executable' : n.has(file) ? 'notExecutable' : 'absent';
    },
  };
}

const input = (over: Partial<ProbeInput> = {}): ProbeInput => ({ runner: 'claude-code', adapter: 'command', template: DEFAULT_CLAUDE_COMMAND, pathEnv: '/usr/bin:/opt/bin', ...over });

describe('programOf: the program a template starts, read without a shell', () => {
  it('reads the built-in templates as their CLIs', () => {
    expect(programOf(DEFAULT_CLAUDE_COMMAND)).toEqual({ ok: true, word: 'claude' });
    expect(programOf(DEFAULT_CODEX_COMMAND)).toEqual({ ok: true, word: 'codex' });
    expect(programOf(DEFAULT_OPENCODE_COMMAND)).toEqual({ ok: true, word: 'opencode' });
  });

  it('skips harmless assignments and refuses everything that needs a shell', () => {
    expect(programOf('FOO=1 claude -p')).toEqual({ ok: true, word: 'claude' });
    expect(programOf('/opt/claude/bin/claude -p')).toEqual({ ok: true, word: '/opt/claude/bin/claude' });
    for (const t of ['PATH=/x claude -p', '$HOME/bin/claude -p', '"claude" -p', '`which claude` -p', '~/bin/claude', '{agent} -p', 'claude -p; echo', 'a || claude', 'a | b', 'a &', 'a\nclaude', 'exec claude', 'env claude', 'sh -c "claude"', 'cd {worktree} && claude', '$(which claude)'])
      expect(programOf(t).ok, t).toBe(false);
    expect(programOf('./bin/claude -p')).toMatchObject({ ok: false, reason: 'relativePath' });
    expect(programOf('   ')).toMatchObject({ ok: false, reason: 'shellSyntax' });
  });
});

describe('probeRunner: bounded and non-executing', () => {
  it('missing: a bare name in no PATH directory, an absent absolute path, a non-executable file, no adapter', async () => {
    expect(await probeRunner(input(), { fs: fakeFs([]) })).toMatchObject({ status: 'missing', reason: 'executableMissing', executable: 'claude', authentication: 'unknown' });
    expect(await probeRunner(input({ template: '/opt/x/claude -p' }), { fs: fakeFs([]) })).toMatchObject({ status: 'missing', reason: 'executableMissing' });
    expect(await probeRunner(input({ template: '/opt/x/claude -p' }), { fs: fakeFs([], ['/opt/x/claude']) })).toMatchObject({ status: 'missing', reason: 'notExecutable' });
    expect(await probeRunner(input(), { fs: fakeFs([], ['/usr/bin/claude']) })).toMatchObject({ status: 'missing', reason: 'notExecutable' });
    expect(await probeRunner(input({ adapter: 'none' }), { fs: fakeFs([]) })).toMatchObject({ status: 'missing', reason: 'adapterMissing' });
  });

  it('available: the kind CLI was found, and login and model access stay unknown', async () => {
    const a = await probeRunner(input(), { fs: fakeFs(['/opt/bin/claude']) });
    expect(a).toMatchObject({ status: 'available', reason: 'executableFound', resolvedPath: '/opt/bin/claude', authentication: 'unknown', modelAccess: 'unknown' });
    expect(a.detail).toContain('authentication and model access are not checked');
    // The first PATH hit wins, as in the shell.
    expect(await probeRunner(input(), { fs: fakeFs(['/usr/bin/claude', '/opt/bin/claude']) })).toMatchObject({ resolvedPath: '/usr/bin/claude' });
  });

  it('unknown, never missing: custom commands, shell syntax, relative paths, other adapters, unset or uninspected PATH, errors and timeouts', async () => {
    const fs = fakeFs(['/usr/bin/node', '/usr/bin/my-wrapper']);
    expect(await probeRunner(input({ template: 'node agent.js {briefJson}' }), { fs })).toMatchObject({ status: 'unknown', reason: 'customCommand', resolvedPath: '/usr/bin/node' });
    expect(await probeRunner(input({ template: 'my-wrapper claude' }), { fs })).toMatchObject({ status: 'unknown', reason: 'customCommand' });
    expect(await probeRunner(input({ template: 'PATH=/elsewhere claude -p' }), { fs })).toMatchObject({ status: 'unknown', reason: 'shellSyntax' });
    expect(await probeRunner(input({ template: 'sh -c "claude -p"' }), { fs })).toMatchObject({ status: 'unknown', reason: 'shellSyntax' });
    expect(await probeRunner(input({ template: './claude -p' }), { fs })).toMatchObject({ status: 'unknown', reason: 'relativePath' });
    expect(await probeRunner(input({ adapter: 'other' }), { fs })).toMatchObject({ status: 'unknown', reason: 'notCommandRunner' });
    expect(await probeRunner(input({ pathEnv: undefined }), { fs })).toMatchObject({ status: 'unknown', reason: 'pathUnset' });
    // An empty or relative PATH entry is the worktree, which does not exist yet: absent elsewhere is not proof.
    expect(await probeRunner(input({ pathEnv: '/usr/bin::bin' }), { fs })).toMatchObject({ status: 'unknown', reason: 'pathUninspected' });
    const errFs: ProbeFs = { isExecutable: async () => Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' })) };
    expect(await probeRunner(input(), { fs: errFs })).toMatchObject({ status: 'unknown', reason: 'probeError' });
    const hang: ProbeFs = { isExecutable: () => new Promise(() => undefined) };
    expect(await probeRunner(input(), { fs: hang, timeoutMs: 20 })).toMatchObject({ status: 'unknown', reason: 'probeTimeout' });
  });

  it('is bounded: at most maxPathEntries directories are inspected, and a longer PATH is unknown rather than missing', async () => {
    const dirs = Array.from({ length: 100 }, (_, i) => `/d${i}`);
    const fs = fakeFs([]);
    const a = await probeRunner(input({ pathEnv: dirs.join(':') }), { fs, maxPathEntries: 10 });
    expect(fs.calls).toHaveLength(10);
    expect(a).toMatchObject({ status: 'unknown', reason: 'pathUninspected' });
  });

  it('never runs the program it finds, on the real file system', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-avail-'));
    try {
      const marker = path.join(dir, 'ran');
      const bin = path.join(dir, 'claude');
      writeFileSync(bin, `#!/bin/sh\ntouch ${marker}\n`);
      chmodSync(bin, 0o755);
      writeFileSync(path.join(dir, 'codex'), '#!/bin/sh\n');
      chmodSync(path.join(dir, 'codex'), 0o644);
      expect(await probeRunner(input({ pathEnv: dir }))).toMatchObject({ status: 'available', resolvedPath: bin });
      expect(await probeRunner(input({ runner: 'codex', template: DEFAULT_CODEX_COMMAND, pathEnv: dir }))).toMatchObject({ status: 'missing', reason: 'notExecutable' });
      expect(await probeRunner(input({ runner: 'opencode', template: DEFAULT_OPENCODE_COMMAND, pathEnv: dir }))).toMatchObject({ status: 'missing', reason: 'executableMissing' });
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('RunnerAvailabilityCache', () => {
  it('caches per inputs for ttlMs, rechecks on a changed template or PATH, and refresh drops everything', async () => {
    const now = { value: 0 };
    let probes = 0;
    const fs = fakeFs([]);
    const cache = new RunnerAvailabilityCache({ ttlMs: 1000, now: () => now.value, probe: (i) => (probes++, probeRunner(i, { fs, now: () => now.value })) });
    const i = input();
    await cache.ensure([i]);
    expect(cache.get('claude-code')?.status).toBe('missing');
    fs.exec.add('/opt/bin/claude');
    await cache.ensure([i]);
    expect(probes).toBe(1);
    expect(cache.get('claude-code')?.status).toBe('missing');
    // A configured command is checked at once.
    await cache.ensure([{ ...i, template: '/opt/bin/claude -p' }]);
    expect(probes).toBe(2);
    expect(cache.get('claude-code')?.status).toBe('available');
    await cache.ensure([{ ...i, pathEnv: '/nowhere' }]);
    expect(cache.get('claude-code')?.status).toBe('missing');
    // Same inputs after the TTL.
    now.value = 5000;
    await cache.ensure([{ ...i, pathEnv: '/nowhere' }]);
    expect(probes).toBe(4);
    cache.refresh();
    expect(cache.get('claude-code')).toBeUndefined();
    await cache.ensure([i]);
    expect(cache.get('claude-code')?.status).toBe('available');
  });

  it('concurrent callers share one pass', async () => {
    let probes = 0;
    const cache = new RunnerAvailabilityCache({
      ttlMs: 1000,
      now: () => 0,
      probe: async (i): Promise<RunnerAvailability> => {
        probes++;
        await new Promise((r) => setTimeout(r, 5));
        return probeRunner(i, { fs: fakeFs([]) });
      },
    });
    await Promise.all([cache.ensure([input()]), cache.ensure([input()]), cache.ensure([input()])]);
    expect(probes).toBe(1);
  });
});

describe('spawnAlternatives: proposals from the same matrix, never applied', () => {
  const defaults = {
    'claude-code': { model: 'claude-opus-5-5', effort: 'medium' as const },
    codex: { model: 'gpt-6-astra', effort: 'medium' as const },
    opencode: { model: 'anthropic/claude-sonnet-5-5', effort: 'medium' as const },
    agy: { model: 'gemini-4-neon', effort: 'medium' as const },
  };
  const policy = defaultProfileEquivalence();

  it('missing Claude with Codex available: a concrete Codex profile under the default policy (equivalence off)', () => {
    expect(policy.mode).toBe('off');
    const r = spawnAlternatives({ policy, task: { runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' }, runKind: 'claude-code', defaults, candidates: ['codex'] });
    expect(r.requested).toEqual({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' });
    expect(r.alternatives).toEqual([
      { runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effort: 'high', via: 'role-cell', ruleId: 'coding-v1.complex.codex', effortLoss: null, matrix: 'coding-v1', selectors: { runner: 'codex', model: 'gpt-6.2-astra', effort: 'high' } },
    ]);
    expect(r.unmapped).toEqual([]);
  });

  it('keeps the role; a lossy mapping needs the policy flag: Haiku → Luna, Codex ultra → Claude max only with allowLossyEffort', () => {
    const haiku = spawnAlternatives({ policy, task: { model: 'haiku', effort: 'low' }, runKind: 'claude-code', defaults, candidates: ['codex'] });
    expect(haiku.alternatives[0]).toMatchObject({ runner: 'codex', model: 'gpt-6-luna', effort: 'low' });
    const strict = spawnAlternatives({ policy, task: { runner: 'codex', model: 'gpt-6.2-astra', effort: 'ultra' }, runKind: 'claude-code', defaults, candidates: ['claude-code', 'codex'] });
    expect(strict.alternatives).toEqual([]);
    expect(strict.unmapped).toEqual([expect.objectContaining({ runner: 'claude-code', reason: 'lossy-effort-disallowed' })]);
    expect(strict.unmapped[0]?.detail).toContain('coding-v1.ultra-to-max');
    const lossy = parseProfileEquivalencePolicy({ allowLossyEffort: true });
    if (!lossy.ok) throw new Error('policy');
    const ultra = spawnAlternatives({ policy: lossy.value.policy, task: { runner: 'codex', model: 'gpt-6.2-astra', effort: 'ultra' }, runKind: 'claude-code', defaults, candidates: ['claude-code', 'codex'] });
    expect(ultra.alternatives).toEqual([
      expect.objectContaining({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'max', ruleId: 'coding-v1.complex.claude-code', effortRuleId: 'coding-v1.ultra-to-max', effortLoss: { requested: 'ultra', effective: 'max', direction: 'down' } }),
    ]);
  });

  it('no alternative, with a reason: unknown model, the requested runner itself, OpenCode without a selected cell', () => {
    const unknown = spawnAlternatives({ policy, task: { runner: 'claude-code', model: 'claude-future-9', effort: 'high' }, runKind: 'claude-code', defaults, candidates: ['codex'] });
    expect(unknown.alternatives).toEqual([]);
    expect(unknown.unmapped).toEqual([expect.objectContaining({ runner: 'codex', reason: 'unknown-source' })]);
    const self = spawnAlternatives({ policy, task: { model: 'claude-opus-5-5' }, runKind: 'claude-code', defaults, candidates: ['claude-code'] });
    expect(self).toMatchObject({ alternatives: [], unmapped: [] });
    const oc = spawnAlternatives({ policy, task: { model: 'claude-opus-5-5' }, runKind: 'claude-code', defaults, candidates: ['opencode'] });
    expect(oc.alternatives).toEqual([]);
    expect(oc.unmapped).toEqual([expect.objectContaining({ runner: 'opencode', reason: 'missing-cell' })]);
  });

  it('a selected OpenCode cell becomes a proposal on its route', () => {
    const parsed = parseProfileEquivalencePolicy({
      allowedTargets: [{ runner: 'opencode', provider: 'anthropic', servingProvider: 'anthropic', endpointPolicy: 'anthropic-direct' }],
      endpointPolicies: [{ id: 'anthropic-direct', route: 'direct', servingProvider: 'anthropic', fallback: 'none', requiredControls: ['tools'] }],
      targets: [{ id: 'oc-complex', role: 'complex', runner: 'opencode', author: 'anthropic', servingProvider: 'anthropic', endpointPolicy: 'anthropic-direct', model: 'anthropic/claude-opus-5-5', effortControl: { kind: 'levels', levels: ['low', 'medium', 'high', 'xhigh', 'max'] } }],
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    const r = spawnAlternatives({ policy: parsed.value.policy, task: { runner: 'codex', model: 'gpt-6.2-astra', effort: 'high' }, runKind: 'codex', defaults, candidates: ['opencode'] });
    expect(r.alternatives).toEqual([expect.objectContaining({ runner: 'opencode', model: 'anthropic/claude-opus-5-5', servingProvider: 'anthropic', endpointPolicy: 'anthropic-direct', effort: 'high', ruleId: 'oc-complex' })]);
  });

  it('is pure: the task selectors and the policy are not modified', () => {
    const task = { runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' };
    const p = defaultProfileEquivalence();
    const before = JSON.stringify([task, p]);
    spawnAlternatives({ policy: p, task, runKind: 'claude-code', defaults, candidates: ['codex', 'opencode'] });
    expect(JSON.stringify([task, p])).toBe(before);
  });
});

/**
 * Unit and fixture tests for the Google Antigravity (`agy`) runner: model/effort selection,
 * multi-author execution profile inventory, external `--add-dir` and `--orch-env-file` preparation,
 * Seatbelt-safe `--settings` permission derivation, `stream-json` usage parsing, and exit classification
 * against committed round-1 and round-2 probe fixtures.
 * See specs/worker-runners, specs/model-selection, and specs/health-monitoring.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agyKnownAuthorOf,
  agyPermissions,
  AgyRunner,
  agyScratchPaths,
  agyToolTimeoutSec,
  classifyAgyFailure,
  cleanupAgyLaunch,
  composeAgyCommand,
  formatAgyBriefEnvelope,
  parseAgyUsage,
  prepareAgyLaunch,
  resolveAgySelection,
  sweepAgyScratch,
  UnsupportedAgySelectionError,
} from '../../src/runner/agy.js';
import { defaultProfileEquivalence, parseExecutionProfile, spawnAlternatives } from '../../src/runner/adapter.js';
import { DEFAULT_AGY_COMMAND } from '../../src/runner/command.js';
import { resolveShimStartupFailure } from '../../src/runner/shim-command.js';
import { logPath } from '../../src/runner/subprocess.js';
import type { Launch } from '../../src/state/store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const R1_HEADLESS = path.join(root, 'test/fixtures/agy/headless');
const R2_HEADLESS = path.join(root, 'test/fixtures/agy/round2/headless');
const workSupportMjs = path.join(root, 'hosts/codex/lib/work-support.mjs');

const TOKEN = 'tok-agy-secret-9921';
const SHIM = { command: 'node', args: ['/opt/orch/dist/agent/mcp-shim.js'] };

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function launchIn(worktree: string, over: Partial<Launch> = {}): Launch {
  return {
    launchId: 'L1',
    taskId: 'T1',
    attempt: 1,
    launchNo: 1,
    status: 'launching',
    token: TOKEN,
    branch: 'task/T1/l1',
    worktree,
    baseSha: 'b',
    graphRev: 'r',
    createdAt: 1,
    runner: 'agy',
    model: 'gemini-4-neon',
    effort: 'medium',
    ...over,
  } as Launch;
}

function readFixture(dir: string, id: string): { stdout: string; stderr: string; combined: string } {
  const outFile = path.join(dir, `${id}.stdout.txt`);
  const errFile = path.join(dir, `${id}.stderr.txt`);
  const stdout = existsSync(outFile) ? readFileSync(outFile, 'utf8') : '';
  const stderr = existsSync(errFile) ? readFileSync(errFile, 'utf8') : '';
  return { stdout, stderr, combined: [stderr, stdout].filter(Boolean).join('\n') };
}

describe('resolveAgySelection and agyKnownAuthorOf', () => {
  it('resolves defaults, base names with --effort, max/ultra fallback to xhigh, suffixed slugs, and fixed orchestrator slugs', () => {
    expect(agyKnownAuthorOf('gemini-4-neon')).toBe('google');
    expect(agyKnownAuthorOf('claude-opus-5-5')).toBe('anthropic');
    expect(agyKnownAuthorOf('gpt-oss-120b')).toBe('openai');
    expect(agyKnownAuthorOf('custom-model')).toBeUndefined();

    expect(resolveAgySelection(undefined, undefined)).toEqual({
      requested: { model: 'gemini-4-neon' },
      effective: {
        model: 'gemini-4-neon-medium',
        cliModel: 'gemini-4-neon',
        effort: 'medium',
        effortArg: '--effort medium',
      },
      author: 'google',
    });

    expect(resolveAgySelection('gemini-4-neon', 'max')).toEqual({
      requested: { model: 'gemini-4-neon', effort: 'max' },
      effective: {
        model: 'gemini-4-neon-xhigh',
        cliModel: 'gemini-4-neon',
        effort: 'xhigh',
        effortArg: '--effort xhigh',
      },
      author: 'google',
    });

    expect(resolveAgySelection('gemini-4-hydrogen', 'ultra').effective).toEqual({
      model: 'gemini-4-hydrogen-xhigh',
      cliModel: 'gemini-4-hydrogen',
      effort: 'xhigh',
      effortArg: '--effort xhigh',
    });

    expect(resolveAgySelection('gemini-4-hydrogen-low', undefined)).toEqual({
      requested: { model: 'gemini-4-hydrogen-low' },
      effective: {
        model: 'gemini-4-hydrogen-low',
        cliModel: 'gemini-4-hydrogen-low',
        effort: 'low',
        effortArg: '',
      },
      author: 'google',
    });

    expect(resolveAgySelection('claude-opus-5-5-high', 'medium')).toEqual({
      requested: { model: 'claude-opus-5-5-high', effort: 'medium' },
      effective: {
        model: 'claude-opus-5-5-high',
        cliModel: 'claude-opus-5-5-high',
        effort: 'high',
        effortArg: '',
      },
      author: 'anthropic',
    });

    expect(resolveAgySelection('gpt-oss-120b-medium', 'medium').effective).toEqual({
      model: 'gpt-oss-120b-medium',
      cliModel: 'gpt-oss-120b-medium',
      effort: 'medium',
      effortArg: '',
    });

    expect(resolveAgySelection('gemini-pro-orchestrator', undefined)).toEqual({
      requested: { model: 'gemini-pro-orchestrator' },
      effective: {
        model: 'gemini-pro-orchestrator',
        cliModel: 'gemini-pro-orchestrator',
        effort: null,
        effortArg: '',
      },
      author: 'google',
    });
  });

  it('refuses unsupported model/effort combinations before spawning', () => {
    const invalid: Array<[string | undefined, 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined, boolean?]> = [
      ['claude-opus-5-5', 'xhigh'],
      ['claude-opus-5-5', 'max'],
      ['claude-opus-5-5-xhigh', undefined],
      ['gemini-4-carbon', 'xhigh'],
      ['gpt-oss-120b', 'high'],
      ['gpt-oss-120b', 'low'],
      ['gemini-4-hydrogen-low', 'high'],
      ['gemini-4-hydrogen-low', 'medium', true],
      ['gemini-pro-orchestrator', 'high'],
      ['gemini-pro-orchestrator', 'medium', true],
      ['   ', 'medium'],
      ['bad model; rm -rf /', 'medium'],
    ];
    for (const [model, effort, effortExplicit] of invalid) {
      expect(
        () => resolveAgySelection(model, effort, effortExplicit ? { effortExplicit } : undefined),
        `${String(model)} @ ${String(effort)}`,
      ).toThrow(UnsupportedAgySelectionError);
    }
  });
});

describe('agy execution profiles and coding-v1 equivalence', () => {
  it('accepts google, anthropic, and openai authors on servingProvider antigravity and rejects author/provider mismatches', () => {
    const valid = parseExecutionProfile({
      protocol: 1,
      runner: 'agy',
      inventory: [
        {
          runner: 'agy',
          model: 'gemini-4-neon',
          author: 'google',
          servingProvider: 'antigravity',
          effortControl: { kind: 'levels', levels: ['low', 'medium', 'high', 'xhigh'] },
        },
        {
          runner: 'agy',
          model: 'claude-opus-5-5',
          author: 'anthropic',
          servingProvider: 'antigravity',
          effortControl: { kind: 'levels', levels: ['low', 'medium', 'high'] },
        },
        {
          runner: 'agy',
          model: 'gpt-oss-120b',
          author: 'openai',
          servingProvider: 'antigravity',
          effortControl: { kind: 'levels', levels: ['medium'] },
        },
      ],
      features: { effortOmission: true },
    });
    expect(valid.ok).toBe(true);

    const wrongAuthor = parseExecutionProfile({
      protocol: 1,
      runner: 'agy',
      inventory: [
        {
          runner: 'agy',
          model: 'claude-opus-5-5',
          author: 'google',
          servingProvider: 'antigravity',
          effortControl: { kind: 'levels', levels: ['medium'] },
        },
      ],
      features: {},
    });
    expect(wrongAuthor.ok).toBe(false);

    const wrongProvider = parseExecutionProfile({
      protocol: 1,
      runner: 'agy',
      inventory: [
        {
          runner: 'agy',
          model: 'gemini-4-neon',
          author: 'google',
          servingProvider: 'google',
          effortControl: { kind: 'levels', levels: ['medium'] },
        },
      ],
      features: {},
    });
    expect(wrongProvider.ok).toBe(false);
  });

  it('leaves agy unmapped in coding-v1 equivalence resolution', () => {
    const defaults = {
      'claude-code': { model: 'claude-opus-5-5', effort: 'high' as const },
      codex: { model: 'gpt-5.6-codex', effort: 'high' as const },
      opencode: { model: 'opencode/big-pickle', effort: 'high' as const },
      agy: { model: 'gemini-4-neon', effort: 'medium' as const },
    };
    const fromClaudeToAgy = spawnAlternatives({
      policy: defaultProfileEquivalence(),
      task: { runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' },
      runKind: 'claude-code',
      defaults,
      candidates: ['agy'],
    });
    expect(fromClaudeToAgy.alternatives).toEqual([]);
    expect(fromClaudeToAgy.unmapped[0]?.runner).toBe('agy');
    expect(fromClaudeToAgy.unmapped[0]?.reason).toBe('missing-cell');

    const fromAgyToOthers = spawnAlternatives({
      policy: defaultProfileEquivalence(),
      task: { runner: 'agy', model: 'gemini-4-neon', effort: 'medium' },
      runKind: 'agy',
      defaults,
      candidates: ['claude-code', 'codex'],
    });
    expect(fromAgyToOthers.alternatives).toEqual([]);
    expect(fromAgyToOthers.unmapped.every((u) => u.reason === 'unknown-source')).toBe(true);
  });
});

describe('agy scratch placement, permissions, command composition, and work-support adapter', () => {
  it('places --add-dir lexicographically after both runDir/worktrees/<launch> and remote clones', () => {
    const wtPaths = agyScratchPaths('/Users/alice/.orchestrator/runs/r1/worktrees/L9', 'L9');
    expect(wtPaths.addDir).toBe('/Users/alice/.orchestrator/runs/r1/zz-agy/L9');
    expect(wtPaths.stateDir).toBe('/Users/alice/.orchestrator/runs/r1/agy-state/L9');
    expect(wtPaths.addDir > '/Users/alice/.orchestrator/runs/r1/worktrees/L9').toBe(true);

    const clonePaths = agyScratchPaths('/var/cache/orchestrator/repo', 'L9');
    expect(clonePaths.addDir).toBe('/var/cache/orchestrator/repo_zz_agy/L9');
    expect(clonePaths.stateDir).toBe('/var/cache/orchestrator/repo_agy_state/L9');
    expect(clonePaths.addDir > '/var/cache/orchestrator/repo').toBe(true);
  });

  it('writes 0700/0600 scratch files, keeps tokens out of mcp_config.json, and preserves multiline Unicode briefs', async () => {
    const base = tmp('orch-agy-prep-');
    const mainGit = path.join(base, 'repo', '.git');
    mkdirSync(path.join(mainGit, 'worktrees', 'L1'), { recursive: true });
    writeFileSync(path.join(mainGit, 'worktrees', 'L1', 'commondir'), '../..\n');
    const worktree = path.join(base, 'run', 'worktrees', 'L1');
    mkdirSync(path.join(worktree, '.orchestrator'), { recursive: true });
    writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(mainGit, 'worktrees', 'L1')}\n`);

    const complexBrief = [
      '# Task T1 — Unicode café 🚀 日本語',
      'Metacharacters: $(echo nope) `uname -a` "double" \'single\' $HOME \\backslash ; | & > < * ?',
      'Line 3',
    ].join('\n');
    writeFileSync(path.join(worktree, '.orchestrator', 'brief.md'), complexBrief);

    const prep = await prepareAgyLaunch({
      launch: launchIn(worktree),
      env: { PATH: process.env['PATH'] ?? '', HOME: '/Users/alice', ORCH_API: 'http://127.0.0.1:8123' },
      retryWindowMs: 5000,
      maxWaitMs: 3_600_000,
      allowedTools: ['Bash(npm test:*)'],
      checkCommand: 'npm run lint && npm test',
      shim: SHIM,
    });

    expect(statSync(prep.paths.addDir).mode & 0o777).toBe(0o700);
    expect(statSync(path.dirname(prep.paths.mcpConfigFile)).mode & 0o777).toBe(0o700);
    expect(statSync(prep.paths.stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(prep.paths.mcpConfigFile).mode & 0o777).toBe(0o600);
    expect(statSync(prep.paths.envFile).mode & 0o777).toBe(0o600);
    expect(statSync(prep.paths.briefFile).mode & 0o777).toBe(0o600);

    const mcpRaw = readFileSync(prep.paths.mcpConfigFile, 'utf8');
    expect(mcpRaw).not.toContain(TOKEN);
    expect(mcpRaw).not.toContain('ORCH_TOKEN');
    const mcp = JSON.parse(mcpRaw) as {
      mcpServers: { orchestrator: { command: string; args: string[]; timeoutSeconds: number; env?: unknown } };
    };
    expect(mcp.mcpServers.orchestrator).toEqual({
      command: SHIM.command,
      args: [...SHIM.args, '--orch-env-file', prep.paths.envFile],
      timeoutSeconds: 3660,
    });
    expect(agyToolTimeoutSec(90_000)).toBe(150);

    const envRaw = readFileSync(prep.paths.envFile, 'utf8');
    expect(envRaw).toContain(`ORCH_TOKEN=${TOKEN}`);
    expect(envRaw).toContain('ORCH_LAUNCH_ID=L1');
    expect(prep.env['ORCH_TOKEN']).toBe('');
    expect(prep.env['AGY_CLI_DISABLE_AUTO_UPDATE']).toBe('1');

    const briefRaw = readFileSync(prep.paths.briefFile, 'utf8');
    expect(briefRaw.endsWith('\n')).toBe(true);
    expect(briefRaw.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(briefRaw)).toEqual({
      event: 'user',
      message: { role: 'user', content: complexBrief },
    });

    const settings = JSON.parse(prep.settingsJson) as ReturnType<typeof agyPermissions>;
    const fileRules = settings.permissions.allow.filter((r) => r.startsWith('write_file(') || r.startsWith('read_file('));
    for (const rule of fileRules) {
      expect(rule).toMatch(/\/\)$/);
      expect(rule).not.toContain('*');
    }
    expect(settings.permissions.allow).toContain(`write_file(${mainGit}/)`);
    expect(settings.permissions.allow).not.toContain(`write_file(${path.dirname(mainGit)}/)`);
    expect(settings.permissions.allow).toContain('command(git *)');
    expect(settings.permissions.allow).toContain('command(npm test *)');
    expect(settings.permissions.allow).toContain('command(npm run lint)');
    expect(settings.permissions.allow).toContain('command(npm test)');
    expect(settings.permissions.allow).toContain('mcp(orchestrator/*)');
    expect(settings.permissions.deny).toEqual([
      'mcp(orchestrator_operator/*)',
      'mcp(*_orchestrator_operator/*)',
      'read_file(~/.gemini/antigravity-cli/mcp/orchestrator_operator/)',
    ]);

    const cmd = composeAgyCommand(launchIn(worktree), {
      paths: prep.paths,
      settingsJson: prep.settingsJson,
      selection: prep.selection,
    });
    expect(cmd).not.toContain(TOKEN);
    expect(cmd).toContain('--disable-slash-commands');
    expect(cmd).not.toMatch(/(?:^|\s)-p(?:\s|$)/);

    const probeOut = execFileSync(
      '/bin/sh',
      ['-c', `agy() { printf '%s\\n' "$@"; printf 'STDIN=%s\\n' "$(cat)"; }\n${cmd}`],
      { encoding: 'utf8' },
    );
    const lines = probeOut.trimEnd().split('\n');
    const stdinLine = lines.pop()!;
    expect(lines).toEqual([
      '--model',
      'gemini-4-neon',
      '--effort',
      'medium',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--print-timeout',
      '0',
      '--disable-slash-commands',
      '--add-dir',
      prep.paths.addDir,
      '--settings',
      prep.settingsJson,
    ]);
    expect(JSON.parse(stdinLine.slice('STDIN='.length))).toEqual({
      event: 'user',
      message: { role: 'user', content: complexBrief },
    });

    const stalePaths = agyScratchPaths(path.join(base, 'run', 'worktrees', 'L_stale'), 'L_stale');
    mkdirSync(stalePaths.addDir, { recursive: true });
    mkdirSync(stalePaths.stateDir, { recursive: true });
    await sweepAgyScratch(path.join(base, 'run'), new Set(['L1']));
    expect(existsSync(stalePaths.addDir)).toBe(false);
    expect(existsSync(stalePaths.stateDir)).toBe(false);
    expect(existsSync(prep.paths.addDir)).toBe(true);

    await cleanupAgyLaunch(worktree, 'L1');
    expect(existsSync(prep.paths.addRoot)).toBe(false);
    expect(existsSync(prep.paths.stateRoot)).toBe(false);
  });

  it('work-support makeAdapter supports agy and refuses unknown runner kinds instead of falling back to Codex', async () => {
    const workSupport = (await import(pathToFileURL(workSupportMjs).href)) as {
      makeAdapter: (kind: string, mods?: Record<string, unknown>, shim?: unknown) => { kind: string };
      parseWorkArgs: (argv: string[]) => { runner: string };
    };
    expect(workSupport.parseWorkArgs(['--runner', 'agy']).runner).toBe('agy');
    const agyAdapter = workSupport.makeAdapter(
      'agy',
      {
        prepareAgyLaunch,
        composeAgyCommand,
        cleanupAgyLaunch,
        classifyAgyFailure,
        parseAgyUsage,
        DEFAULT_AGY_COMMAND,
      },
      SHIM,
    );
    expect(agyAdapter.kind).toBe('agy');
    expect(() => workSupport.makeAdapter('unknown-runner', {})).toThrow(/unsupported.*runner kind/);
  });
});

describe('parseAgyUsage', () => {
  it('maps inclusive input = input_tokens + cache_read_tokens, cachedInput, output, and leaves costUsd and reasoningOutput undefined on real fixtures', () => {
    const h10b = readFixture(R1_HEADLESS, 'H10b-rules');
    expect(parseAgyUsage(h10b.stdout)).toEqual({
      tokens: {
        input: 32_443,
        cachedInput: 17_254,
        output: 463,
      },
      turns: 1,
      durationMs: 9886,
      source: 'agy',
    });

    const r2c5 = readFixture(R2_HEADLESS, 'R2-C5-C8-C1c-clone');
    const parsedR2 = parseAgyUsage(r2c5.stdout);
    expect(parsedR2?.source).toBe('agy');
    expect(parsedR2?.costUsd).toBeUndefined();
    expect(parsedR2?.tokens?.reasoningOutput).toBeUndefined();
    expect((parsedR2?.tokens?.input ?? 0) >= (parsedR2?.tokens?.cachedInput ?? 0)).toBe(true);
  });

  it('tolerates fragmented, duplicate, and truncated streams and ignores zero-token error exits', () => {
    const h3 = readFixture(R1_HEADLESS, 'H3-home');
    expect(parseAgyUsage(h3.stdout)).toBeUndefined();

    const noisy = [
      'non-json preamble',
      '{"event":"step_update","step_update":{"step_index":1,"state":"DONE"}}',
      '{"event":"result","result":{"status":"SUCCESS","num_turns":1,"usage":{"input_tokens":100,"cache_read_tokens":50,"output_tokens":20,"thinking_tokens":15}}}',
      '{"event":"result","result":{"status":"SUCCESS","num_turns":2,"duration_seconds":1.5,"usage":{"input_tokens":200,"cache_read_tokens":75,"output_tokens":30,"thinking_tokens":25}}} trailing-garbage',
      '{"event":"result","result":{"usage":{"input_tokens":999',
    ].join('\n');
    expect(parseAgyUsage(noisy)).toEqual({
      tokens: { input: 275, cachedInput: 75, output: 30 },
      turns: 2,
      durationMs: 1500,
      source: 'agy',
    });
    expect(formatAgyBriefEnvelope('hi')).toBe('{"event":"user","message":{"role":"user","content":"hi"}}\n');
  });
});

describe('classifyAgyFailure against committed probe fixtures', () => {
  it('classifies authFailed, unknownModel, unknownFlag, printTimeout, permissionDenied, and mcpStartupFailed', async () => {
    const h3 = readFixture(R1_HEADLESS, 'H3-home');
    expect(classifyAgyFailure(h3.combined, 1)?.reason).toBe('authFailed');

    const h13 = readFixture(R1_HEADLESS, 'H13-nullmodel');
    expect(classifyAgyFailure(h13.combined, 1)?.reason).toBe('unknownModel');
    const r2n1 = readFixture(R2_HEADLESS, 'R2-N1-probe-38flash');
    expect(classifyAgyFailure(r2n1.combined, 1)?.reason).toBe('unknownModel');

    const n2 = readFixture(R1_HEADLESS, 'N2-badflag');
    expect(classifyAgyFailure(n2.combined, 2)?.reason).toBe('unknownFlag');
    const n5 = readFixture(R1_HEADLESS, 'N5-settings-unknown');
    expect(classifyAgyFailure(n5.combined, 2)?.reason).toBe('unknownFlag');
    expect(classifyAgyFailure('', 2)?.reason).toBe('unknownFlag');

    const h15 = readFixture(R1_HEADLESS, 'H15-timeout');
    expect(classifyAgyFailure(h15.combined, 3)?.reason).toBe('printTimeout');
    expect(classifyAgyFailure('', 3)?.reason).toBe('printTimeout');

    const h9b = readFixture(R1_HEADLESS, 'H9b-norule-order');
    expect(classifyAgyFailure(h9b.combined, 0)?.reason).toBe('permissionDenied');
    const r2c3a = readFixture(R2_HEADLESS, 'R2-C3a-unlisted-deny');
    expect(classifyAgyFailure(r2c3a.combined, 0)?.reason).toBe('permissionDenied');

    const h7 = readFixture(R1_HEADLESS, 'H7-badshim');
    const rawH7 = classifyAgyFailure(h7.combined, 0);
    expect(rawH7).toBeUndefined();
    expect(
      resolveShimStartupFailure(rawH7, {
        reported: false,
        shimAnnounces: true,
        shimReady: false,
        shimContacted: false,
        exitCode: 0,
      })?.reason,
    ).toBe('mcpStartupFailed');

    const logDir = tmp('orch-agy-runner-log-');
    const runner = new AgyRunner({
      settings: () => ({}),
      allowedTools: () => [],
      maxWaitMs: 60_000,
      retryWindowMs: 2000,
      logDir,
      shim: SHIM,
    });
    const launch = launchIn(logDir);
    expect(await runner.readFailure(launch)).toBeUndefined();
    writeFileSync(logPath(logDir, launch.launchId), h15.combined);
    expect((await runner.readFailure(launch))?.reason).toBe('printTimeout');
    writeFileSync(logPath(logDir, launch.launchId), h10bStdout());
    expect((await runner.readUsage(launch))?.tokens?.input).toBe(32_443);
  });
});

function h10bStdout(): string {
  return readFileSync(path.join(R1_HEADLESS, 'H10b-rules.stdout.txt'), 'utf8');
}

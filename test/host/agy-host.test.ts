/**
 * Host contract tests for `hosts/agy/` (Google Antigravity operator host, Track 1a):
 * plugin manifest, strict `agy plugin validate`, dependency-free launcher without `orchestrator` on `PATH`,
 * `mcp_config.json` timeout above `WAIT_CAP_MS`, worker-gated `SessionStart` JSON hook (and absence of `Stop` hooks),
 * and `orchestrator-{import,run,review,work}` skill editions pinned by block hashes against `hosts/codex/`.
 * See specs/host-integration "Antigravity host".
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { skillText } from './skill-text.js';

const execFileP = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const host = path.join(root, 'hosts/agy');
const launcher = path.join(host, 'bin/orchestrator.mjs');
const pkgJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string };
const hostPkg = JSON.parse(readFileSync(path.join(host, 'package.json'), 'utf8')) as {
  name: string;
  private?: boolean;
  dependencies: Record<string, string>;
};
const claudePkg = JSON.parse(readFileSync(path.join(root, 'hosts/claude-code/package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
};
const pluginManifest = JSON.parse(readFileSync(path.join(host, 'plugin.json'), 'utf8')) as {
  name: string;
  version: string;
  description: string;
};

const SUBSTITUTIONS: Array<[string, string]> = [
  [
    '`mcp__orchestrator_operator__import_issues`',
    '`call_mcp_tool` (`ServerName`: `orchestrator_operator` or `<plugin>_orchestrator_operator`, `ToolName`: `"import_issues"`)',
  ],
  [
    '`mcp__orchestrator_operator__<tool>`',
    '`call_mcp_tool` (`ServerName`: `orchestrator_operator` or `<plugin>_orchestrator_operator`, `ToolName`: `"<tool>"`)',
  ],
  ['from a Codex session', 'from an Antigravity session'],
  ['(Codex host)', '(Antigravity host)'],
  ['hosts/codex/README.md', 'hosts/agy/README.md'],
];

const EDITION_BLOCKS: Record<string, Record<string, string>> = {
  import: {
    'which in Antigravity is an `mcpServers.linear` or `mcpServers.atlassian` entry in `mcp_config.json`': '9e36f3bdb61dbee3',
    'for an `agy` run also the commit policy (for example "detected: npm test on main; workers agy gemini-4-neon': '51766083dec658b9',
    '`runner:<kind>` (`claude-code`, `codex`, `opencode`, or `agy`)': '6023086d46a5eb21',
    '`codex`, `opencode`, or `agy` object for another kind': 'cef90cdaa3e72c47',
  },
  review: {
    "when this session's `permissions` rules reject the command": 'aad73ec57c9c3744',
  },
  run: {
    'Antigravity has no `this-session` native workers, so this session operates the daemon': '644ced2a3ba8152f',
    'ask whether to use `headless` or a shell worker pool (`orchestrator-work --runner agy`)': 'ee081148d4304176',
    'For local pull workers run from a shell, follow `orchestrator-work`.': '61f9f73d2eab5f5e',
    "The bounded timeout is below the server's `timeoutSeconds` in `mcp_config.json`.": 'fe2f6d285d06b1bd',
    'An Antigravity session has no `this-session` native workers: `run_workflow` cannot pin exact': '257ddd6457c741f1',
    'offer `start` with `mode: "spawn"` or the shell work loop (`orchestrator-work` skill, hosts/agy/README.md)': '7975e57b5328cb58',
    'node <hosts/codex>/bin/work.mjs --runner agy --workers <n>': '5400f9790639b863',
    '`npx orchestrator-work --runner agy ...` from an install of the package': '1280fcd80ea365a7',
    'Each `agy` worker runs headless outside this session with `--disable-slash-commands`': 'e62d17b44aa447d0',
    '`--set runnerKind=agy`) is `claude-code` by default, `codex`, `opencode`, or `agy`.': 'fce50de91e2ff1de',
    'In headless `agy`, the operator tools run only when `--settings` grants `permissions.allow`': 'd800a6cdc60229c7',
    '`gemini-4-neon` for `agy`, `gpt-6-astra` for `codex`': 'c28be2bfaf88cfc6',
    '`runner.claude`, `runner.codex`, `runner.opencode`, or `runner.agy` in `orchestrator.yaml`': '08725cde229040d2',
    '`runner.agy.*` (`model`, `effort` up to `xhigh`, `commit`: `agent` by default': 'c4c768799d3cec5e',
    'rules appended to the derived list for spawned Claude Code and Antigravity agents': 'bb9a7f23f88f7d8a',
    'example `orchestrator-work --runner agy --execution-profile <file>`': 'e24a05ac36afff78',
    'for an `agy` or `claude-code` launch, adding a rule through `configure`': 'b0bead7b5462ea0c',
    'Antigravity declares no session-end hook (`Stop` fires on every turn)': '9090f9395e851822',
  },
};

const CODEX_EDITION_HASHES: Record<string, string[]> = {
  import: ['0c4116d09bb92dfd', '14e8bcf7a84fccfa', 'b0f7d0dfe69b0417', 'f4c35887de9b43f5'],
  review: ['ba354e24b7e4f365'],
  run: [
    '11b62a1fea8b3c0a',
    '12a7b82ed681df30',
    '51e8c8a072851ee2',
    '544806045bd228cc',
    '54d939772cff397c',
    '57e267c3a0c01024',
    '6153bf9ca14f3600',
    '636160aa5b7c5c70',
    '6e45d63a5dcf3179',
    '716ad7ab0a0b74a5',
    '743bfcfa54430f29',
    '82cc9ea2feb1b41b',
    '9b2a0741723e20a0',
    'a2d42e90e0375554',
    'bc729d2a99361204',
    'd3bcb510f3ecd4fb',
    'dbf9cbf7f6868603',
    'ebdd988fd8c4227b',
  ],
};

const blockHash = (block: string) => createHash('sha256').update(block).digest('hex').slice(0, 16);

function blocks(text: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  for (const line of text.split('\n')) {
    if (line === '' || /^(- |#)/.test(line)) {
      if (cur.length) out.push(cur.join(' ').replace(/\s+/g, ' ').trim());
      cur = line === '' ? [] : [line];
    } else cur.push(line);
  }
  if (cur.length) out.push(cur.join(' ').replace(/\s+/g, ' ').trim());
  return out;
}

function attentionHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), 'orch-agy-home-'));
  const dir = path.join(home, 'runs', 'r1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'repo'), '/tmp/fixture-agy-repo\n');
  writeFileSync(path.join(dir, 'daemon.pid'), '999999\n');
  writeFileSync(
    path.join(dir, 'daemon.json'),
    JSON.stringify({
      pid: 999_999,
      url: 'http://127.0.0.1:1',
      port: 1,
      startedAt: 1,
      exit: { reason: 'idle', at: Date.now() - 120_000, digest: { claimable: 2 } },
    }),
  );
  return home;
}

describe('antigravity (agy) operator host', () => {
  it('validates plugin.json, package.json, .gitignore, and agy plugin validate --strict without colliding with Codex marketplace.json', async () => {
    expect(pluginManifest.name).toBe('orchestrator-agy');
    expect(pluginManifest.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(pluginManifest.version).toBe(pkgJson.version);
    expect(pluginManifest.description.length).toBeGreaterThan(10);

    expect(hostPkg.private).toBe(true);
    expect(hostPkg.name).not.toBe(pkgJson.name);
    expect(Object.keys(hostPkg.dependencies)).toEqual([pkgJson.name]);
    expect(hostPkg.dependencies[pkgJson.name]).toBe(claudePkg.dependencies[pkgJson.name]);
    expect(hostPkg.dependencies[pkgJson.name]).toBe(pkgJson.version);

    const gitignore = readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n');
    expect(gitignore).toContain('hosts/agy/node_modules/');
    expect(existsSync(path.join(host, 'node_modules'))).toBe(false);

    const codexMarketplace = path.join(root, '.agents/plugins/marketplace.json');
    if (existsSync(codexMarketplace)) {
      const mkt = JSON.parse(readFileSync(codexMarketplace, 'utf8')) as { plugins?: Array<{ name?: string }> };
      expect(mkt.plugins?.some((p) => p.name === 'orchestrator-codex')).toBe(true);
    }

    try {
      const { stdout } = await execFileP('agy', ['plugin', 'validate', host, '--strict', '--json'], { cwd: root });
      const report = JSON.parse(stdout) as {
        name: string;
        components: Record<string, number>;
        findings?: Array<{ severity: string; message: string }>;
      };
      expect(report.name).toBe('orchestrator-agy');
      expect(report.components).toEqual({
        agents: 0,
        hooks: 1,
        mcpServers: 1,
        rules: 0,
        sidecars: 0,
        skills: 4,
      });
      const badFindings = (report.findings ?? []).filter((f) => f.severity === 'error' || f.severity === 'warning');
      expect(badFindings).toEqual([]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      console.warn('agy CLI not installed; strict plugin validation skipped');
    }
  });

  it('sets mcp_config.json timeoutSeconds above WAIT_CAP_MS with ${PLUGIN_ROOT} launcher path', async () => {
    const mcpClient = (await import(pathToFileURL(path.join(root, 'src/operator/mcp-client.ts')).href)) as {
      WAIT_CAP_MS: number;
    };
    const mcp = JSON.parse(readFileSync(path.join(host, 'mcp_config.json'), 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[]; timeoutSeconds: number }>;
    };
    expect(Object.keys(mcp.mcpServers)).toEqual(['orchestrator_operator']);
    const srv = mcp.mcpServers['orchestrator_operator']!;
    expect(srv).toEqual({
      command: 'node',
      args: ['${PLUGIN_ROOT}/bin/orchestrator.mjs', 'mcp'],
      timeoutSeconds: 180,
    });
    expect(srv.timeoutSeconds * 1000).toBeGreaterThan(mcpClient.WAIT_CAP_MS + 30_000);
  });

  it('resolves checkout, local node_modules, and npx when no orchestrator executable is on PATH, and matches Codex byte for byte', async () => {
    expect(readFileSync(launcher).equals(readFileSync(path.join(root, 'hosts/codex/bin/orchestrator.mjs')))).toBe(true);

    const copy = mkdtempSync(path.join(tmpdir(), 'orch-agy-launcher-'));
    try {
      const bareBin = path.join(copy, 'bare-bin');
      mkdirSync(bareBin, { recursive: true });
      symlinkSync(process.execPath, path.join(bareBin, 'node'));

      const dryRun = async (dir: string) => {
        const { stdout } = await execFileP(path.join(bareBin, 'node'), [path.join(dir, 'bin/orchestrator.mjs'), 'mcp'], {
          env: { PATH: bareBin, HOME: copy, ORCH_LAUNCHER_DRY_RUN: '1' },
        });
        return JSON.parse(stdout) as { source: string; command: string; args: string[] };
      };

      const fromCheckout = await dryRun(host);
      expect(fromCheckout.source).toBe('checkout');
      expect(fromCheckout.args.at(-1)).toMatch(/src\/operator\/mcp\.(js|ts)$/);

      const isolatedHost = path.join(copy, 'agy-plugin');
      cpSync(host, isolatedHost, { recursive: true });
      const fromNpx = await dryRun(isolatedHost);
      expect(fromNpx.source).toBe('npx');
      expect(fromNpx.args).toEqual(['--yes', `--package=${pkgJson.name}@${pkgJson.version}`, 'orchestrator-mcp']);

      const localPkg = path.join(isolatedHost, 'node_modules', ...pkgJson.name.split('/'));
      mkdirSync(path.join(localPkg, 'dist/src/operator'), { recursive: true });
      writeFileSync(path.join(localPkg, 'package.json'), JSON.stringify({ name: pkgJson.name, engines: { node: '>=22.13.0' } }));
      writeFileSync(path.join(localPkg, 'dist/src/operator/mcp.js'), '');
      const fromPlugin = await dryRun(isolatedHost);
      expect(fromPlugin.source).toBe('plugin');
      expect(fromPlugin.args[0]).toBe(path.join(realpathSync(localPkg), 'dist/src/operator/mcp.js'));
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it('declares SessionStart with 10s timeout and no Stop or SessionEnd hook, and gates worker sessions out of injectSteps', () => {
    const hooksRaw = readFileSync(path.join(host, 'hooks.json'), 'utf8');
    const hooks = JSON.parse(hooksRaw) as Record<string, Record<string, Array<{ type: string; command: string; timeout: number }>>>;
    const group = hooks['orchestrator-session']!;
    expect(Object.keys(group)).toEqual(['SessionStart']);
    expect(group['SessionStart']).toEqual([
      {
        type: 'command',
        command: 'node ./hooks/session-start-agy.mjs',
        timeout: 10,
      },
    ]);
    expect(hooksRaw).not.toContain('"Stop"');
    expect(hooksRaw).not.toContain('"SessionEnd"');

    expect(
      readFileSync(path.join(host, 'hooks/session-start.mjs')).equals(
        readFileSync(path.join(root, 'hosts/codex/hooks/session-start.mjs')),
      ),
    ).toBe(true);
    expect(
      readFileSync(path.join(host, 'hooks/session-start.mjs')).equals(
        readFileSync(path.join(root, 'hosts/claude-code/hooks/session-start.mjs')),
      ),
    ).toBe(true);

    const home = attentionHome();
    const worktree = mkdtempSync(path.join(tmpdir(), 'orch-agy-wt-'));
    const emptyHome = mkdtempSync(path.join(tmpdir(), 'orch-agy-empty-'));
    try {
      const plainLine = execFileSync(process.execPath, [path.join(host, 'hooks/session-start.mjs')], {
        encoding: 'utf8',
        env: { ...process.env, ORCH_HOME: home },
      }).trim();
      expect(plainLine).toContain('need attention');

      const operatorOut = spawnSync(process.execPath, [path.join(host, 'hooks/session-start-agy.mjs')], {
        encoding: 'utf8',
        cwd: host,
        env: { ...process.env, ORCH_HOME: home, ORCH_LAUNCH_ID: '' },
        input: JSON.stringify({ hookEventName: 'SessionStart', cwd: '/tmp/operator-project' }),
      });
      expect(operatorOut.status).toBe(0);
      expect(JSON.parse(operatorOut.stdout)).toEqual({
        injectSteps: [{ systemMessage: { systemMessage: plainLine } }],
      });

      const emptyOut = spawnSync(process.execPath, [path.join(host, 'hooks/session-start-agy.mjs')], {
        encoding: 'utf8',
        cwd: host,
        env: { ...process.env, ORCH_HOME: emptyHome, ORCH_LAUNCH_ID: '' },
        input: JSON.stringify({ hookEventName: 'SessionStart', cwd: '/tmp/operator-project' }),
      });
      expect(JSON.parse(emptyOut.stdout)).toEqual({});

      const workerByEnv = spawnSync(process.execPath, [path.join(host, 'hooks/session-start-agy.mjs')], {
        encoding: 'utf8',
        cwd: host,
        env: { ...process.env, ORCH_HOME: home, ORCH_LAUNCH_ID: 'launch-123' },
        input: JSON.stringify({ hookEventName: 'SessionStart', cwd: '/tmp/operator-project' }),
      });
      expect(JSON.parse(workerByEnv.stdout)).toEqual({});

      mkdirSync(path.join(worktree, '.orchestrator'), { recursive: true });
      writeFileSync(path.join(worktree, '.orchestrator', 'brief.md'), '# worker brief\n');
      const workerByBrief = spawnSync(process.execPath, [path.join(host, 'hooks/session-start-agy.mjs')], {
        encoding: 'utf8',
        cwd: host,
        env: { ...process.env, ORCH_HOME: home, ORCH_LAUNCH_ID: '' },
        input: JSON.stringify({ hookEventName: 'SessionStart', cwd: worktree }),
      });
      expect(JSON.parse(workerByBrief.stdout)).toEqual({});
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(worktree, { recursive: true, force: true });
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('keeps orchestrator-{import,run,review} in step with Codex by block hashes and ships orchestrator-work for shell agy workers', () => {
    const folders = readdirSync(path.join(host, 'skills')).sort();
    expect(folders).toEqual(['orchestrator-import', 'orchestrator-review', 'orchestrator-run', 'orchestrator-work']);

    for (const folder of folders) {
      const text = readFileSync(path.join(host, 'skills', folder, 'SKILL.md'), 'utf8');
      expect(text, folder).toMatch(new RegExp(`^---\\nname: ${folder}\\ndescription: .+ from an Antigravity session\\b.*\\n---\\n`));
      expect(text, folder).toContain('call_mcp_tool');
      expect(text, folder).toContain('Pass `repo`');
      expect(text, folder).not.toContain('mcp__orchestrator_operator__');
      expect(text, folder).not.toContain('${CLAUDE_PLUGIN_ROOT}');
      expect(text, folder).not.toMatch(/tool_timeout_sec|approval_policy|config\.toml|mcp__linear__|CODEX_THREAD_ID/);
    }

    for (const shortName of ['import', 'review', 'run'] as const) {
      let codex = skillText(path.join(root, 'hosts/codex/skills', shortName, 'SKILL.md'));
      for (const [from, to] of SUBSTITUTIONS) codex = codex.replaceAll(from, to);
      const agy = skillText(path.join(host, 'skills', `orchestrator-${shortName}`, 'SKILL.md'));
      const a = blocks(codex);
      const b = blocks(agy);
      const differ = b.filter((block) => !a.includes(block));
      expect(
        a.filter((block) => !b.includes(block)).map(blockHash).sort(),
        `${shortName}: Codex-specific blocks changed`,
      ).toEqual(CODEX_EDITION_HASHES[shortName]);
      const pinned = EDITION_BLOCKS[shortName]!;
      const anchors = Object.keys(pinned);
      for (const block of differ) {
        const held = anchors.filter((x) => block.includes(x));
        expect(held, `${shortName}: ${block.slice(0, 120)}`).toHaveLength(1);
        expect(
          blockHash(block),
          `${shortName}: the block anchored by ${held[0]} changed; update its pinned hash if intended. Block: ${block}`,
        ).toBe(pinned[held[0]!]);
      }
      for (const anchor of anchors) {
        expect(differ.some((block) => block.includes(anchor)), `${shortName}: ${anchor}`).toBe(true);
      }
    }

    const workSkill = readFileSync(path.join(host, 'skills/orchestrator-work/SKILL.md'), 'utf8');
    expect(workSkill).toContain('orchestrator-work --runner agy');
    expect(workSkill).toContain('do not run `this-session` native workers');
    expect(workSkill).toContain('run_workflow');
  });

  it('documents verified vs unverified Antigravity paths, host wiring, and a valid agy execution profile in hosts/agy/README.md', async () => {
    const readme = readFileSync(path.join(host, 'README.md'), 'utf8');
    for (const phrase of [
      '`agy` 1.5.13',
      'Antigravity IDE was not run and is `unverified`',
      '${PLUGIN_ROOT}/bin/orchestrator.mjs',
      '"timeoutSeconds": 180',
      'SessionStart',
      'NO_TOOL_CALL',
      '`stdio`',
      '`sessionEnded`',
      'orchestrator-work --runner agy',
      '--orch-env-file',
      '--disable-slash-commands',
      'cost.unpricedLaunches',
      'GEMINI_API_KEY',
      'ORCH_E2E_AGY=1',
      'ORCH_E2E_AGY_WORK=1',
      'ORCH_E2E_AGY_HOST=1',
    ]) {
      expect(readme, phrase).toContain(phrase);
    }

    const profileBlock = /```json\n(\{\n\s*"protocol": 1,[\s\S]*?\n\})\n```/.exec(readme)?.[1];
    expect(profileBlock).toBeDefined();
    const adapterMod = (await import(pathToFileURL(path.join(root, 'src/runner/adapter.ts')).href)) as {
      parseExecutionProfile: (raw: unknown) => { ok: boolean; value?: { runner: string } };
    };
    const parsed = adapterMod.parseExecutionProfile(JSON.parse(profileBlock!));
    expect(parsed.ok).toBe(true);
    expect(parsed.value?.runner).toBe('agy');
  });
});

/**
 * Opt-in live end-to-end suite for `hosts/agy/` (Track 1a operator host):
 * `ORCH_E2E_AGY_HOST=1 npx vitest run test/e2e/agy-host.test.ts`
 * Skips with a warning (unverified, not a pass) when `agy` is missing or `agy models` exits non-zero (signed out).
 * Runs a real `agy` session configured with `hosts/agy/mcp_config.json`'s `orchestrator_operator` launcher
 * to import, start, monitor, and finish a two-task scripted run (`this-session` Track 1b is not supported).
 * See specs/host-integration "Antigravity host".
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { formatAgyBriefEnvelope } from '../../src/index.js';
import { stopDaemon } from '../../src/runs/lifecycle.js';
import { gitIn, makeRepo, scriptedAgent, tsxLoader } from '../slice/harness.js';

const enabled = process.env['ORCH_E2E_AGY_HOST'] === '1';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hostDir = path.join(root, 'hosts/agy');

function probeAgyModels(): { ok: boolean; model: string; warning?: string } {
  const ver = spawnSync('agy', ['--version'], { encoding: 'utf8', timeout: 15_000 });
  if (ver.error || ver.status !== 0) {
    return { ok: false, model: '', warning: 'agy CLI missing on PATH; ORCH_E2E_AGY_HOST skipped (unverified)' };
  }
  const models = spawnSync('agy', ['models'], { encoding: 'utf8', timeout: 30_000 });
  if (models.error || models.status !== 0) {
    return { ok: false, model: '', warning: 'agy models exited non-zero (signed out); ORCH_E2E_AGY_HOST skipped (unverified)' };
  }
  const override = process.env['ORCH_E2E_AGY_MODEL']?.trim();
  if (override) return { ok: true, model: override };
  if (/\bgemini-3\.8-flash-low\b/.test(models.stdout)) return { ok: true, model: 'gemini-3.8-flash-low' };
  return {
    ok: true,
    model: 'gemini-4-hydrogen-low',
    warning: 'gemini-3.8-flash-low not in agy models catalog; falling back to gemini-4-hydrogen-low',
  };
}

const preflight = enabled ? probeAgyModels() : { ok: false, model: '' };
if (enabled && preflight.warning) console.warn(preflight.warning);

describe.skipIf(!enabled || !preflight.ok)('e2e: Antigravity (agy) operator host (Track 1a)', () => {
  it('operates a two-task scripted run to finished through hosts/agy/bin/orchestrator.mjs mcp', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-e2e-agy-host-')));
    const orchHome = path.join(dir, 'orch-home');
    const repo = makeRepo(dir);
    const addDir = `${repo}_zz_operator`;
    mkdirSync(path.join(addDir, '.agents'), { recursive: true });

    writeFileSync(
      path.join(repo, 'orchestrator.yaml'),
      [
        'checkCommand: "true"',
        'capacity: 2',
        `runnerCommand: "node --import ${tsxLoader} ${scriptedAgent} {briefJson}"`,
        'runner:',
        '  mode: spawn',
        '  confirmProfile: false',
      ].join('\n') + '\n',
    );
    writeFileSync(
      path.join(repo, 'graph.yaml'),
      [
        'nodes:',
        '  - { id: T1, title: First scripted task, deps: [], behavior: commitAndSubmit }',
        '  - { id: T2, title: Second scripted task, deps: [T1], behavior: commitAndSubmit }',
      ].join('\n') + '\n',
    );
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-q', '-m', 'add scripted orchestrator config and graph');

    const rawMcp = readFileSync(path.join(hostDir, 'mcp_config.json'), 'utf8').replaceAll('${PLUGIN_ROOT}', hostDir);
    writeFileSync(path.join(addDir, '.agents', 'mcp_config.json'), rawMcp, { mode: 0o600 });

    const settings = JSON.stringify({
      permissions: {
        allow: [
          'mcp(orchestrator_operator/*)',
          `read_file(${path.join(homedir(), '.gemini/antigravity-cli/mcp/orchestrator_operator')}/)`,
          `read_file(${repo}/)`,
        ],
      },
    });

    const prompt = [
      `Use call_mcp_tool on ServerName "orchestrator_operator" to operate the run in repo "${repo}".`,
      `1. Call ToolName "run" with {"repo": "${repo}", "destination": "headless", "path": "graph.yaml"}.`,
      `2. Call ToolName "wait" with {"repo": "${repo}", "until": "finished", "compact": true} until finished is true.`,
      `3. Call ToolName "stop" with {"repo": "${repo}"}.`,
      'Reply with "ORCH_AGY_HOST_FINISHED".',
    ].join('\n');

    try {
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(
          'agy',
          [
            '--model',
            preflight.model,
            '--input-format',
            'stream-json',
            '--output-format',
            'stream-json',
            '--print-timeout',
            '180s',
            '--disable-slash-commands',
            '--add-dir',
            addDir,
            '--settings',
            settings,
          ],
          {
            cwd: repo,
            env: { ...process.env, ORCH_HOME: orchHome, AGY_CLI_DISABLE_AUTO_UPDATE: '1' },
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
        child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
        child.stdin.end(formatAgyBriefEnvelope(prompt));
      });

      expect(result.code, result.stderr).toBe(0);
      const trailers = gitIn(repo, 'log', '--first-parent', '--format=%(trailers:key=Orchestrator-Task,valueonly)', 'main')
        .split('\n')
        .filter(Boolean)
        .sort();
      expect(trailers).toEqual(['T1', 'T2']);
    } finally {
      await stopDaemon({ repo, env: { ...process.env, ORCH_HOME: orchHome }, reap: true }).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10 * 60_000);
});

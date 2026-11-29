// Drive the installed `opencode run` against capture-server.mjs and print the captured request bodies.
// Usage: node probe.mjs <config.json> <model> [variant] [script.json]
// The config's `baseURL` placeholder "__BASE__" is replaced by the capture server's URL. Runs in a temporary
// project with private XDG data/config dirs and a dummy OPENROUTER_API_KEY; nothing leaves 127.0.0.1.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const [configFile, model, variant, scriptFile, projectConfig] = process.argv.slice(2);
const dir = mkdtempSync(path.join(tmpdir(), 'oc-probe-'));
const out = path.join(dir, 'requests.jsonl');
const server = spawn(process.execPath, [path.join(here, 'capture-server.mjs'), out, ...(scriptFile ? [scriptFile] : [])], { stdio: ['ignore', 'pipe', 'inherit'] });
const port = await new Promise((resolve) => server.stdout.on('data', (d) => { const m = /listening (\d+)/.exec(String(d)); if (m) resolve(m[1]); }));
const base = `http://127.0.0.1:${port}/api/v1`;
const config = readFileSync(configFile, 'utf8').replaceAll('__BASE__', base);
const project = path.join(dir, 'project');
mkdirSync(project);
if (projectConfig) writeFileSync(path.join(project, 'opencode.json'), readFileSync(projectConfig, 'utf8').replaceAll('__BASE__', base));
const env = { ...process.env, OPENCODE_CONFIG_CONTENT: config, XDG_DATA_HOME: path.join(dir, 'data'), XDG_CONFIG_HOME: path.join(dir, 'config'), PWD: project, OPENROUTER_API_KEY: 'sk-or-probe-dummy' };
const args = ['run', '--format', 'json', '--pure', '--print-logs', '--log-level', 'WARN', '-m', model, ...(variant ? ['--variant', variant] : [])];
const oc = spawn('opencode', args, { cwd: project, env, stdio: ['pipe', 'pipe', 'pipe'] });
let stdout = '';
let stderr = '';
oc.stdout.on('data', (d) => (stdout += d));
oc.stderr.on('data', (d) => (stderr += d));
oc.stdin.end('Reply with the single word OK.');
const timer = setTimeout(() => oc.kill('SIGKILL'), 90_000);
const code = await new Promise((resolve) => oc.on('close', resolve));
clearTimeout(timer);
server.kill();
const requests = existsSync(out) ? readFileSync(out, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
process.stdout.write(JSON.stringify({ code, args, requests, stdout: stdout.slice(-4000), stderr: stderr.slice(-4000) }, null, 2) + '\n');

// Print `opencode debug config` for a launch config layered over optional project/.opencode/global configs.
// Usage: node resolved-config.mjs <launch-config.json> [project-opencode.json] [dot-opencode.json] [global.json] [OPENCODE_CONFIG file]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const [launch, project, dot, global, envFile] = process.argv.slice(2);
const dir = mkdtempSync(path.join(tmpdir(), 'oc-resolved-'));
const proj = path.join(dir, 'project');
mkdirSync(path.join(proj, '.opencode'), { recursive: true });
mkdirSync(path.join(dir, 'config', 'opencode'), { recursive: true });
const sub = (f) => readFileSync(f, 'utf8').replaceAll('__BASE__', 'http://127.0.0.1:1/api/v1');
if (project) writeFileSync(path.join(proj, 'opencode.json'), sub(project));
if (dot) writeFileSync(path.join(proj, '.opencode', 'opencode.json'), sub(dot));
if (global) writeFileSync(path.join(dir, 'config', 'opencode', 'opencode.json'), sub(global));
const env = { ...process.env, OPENCODE_CONFIG_CONTENT: sub(launch), XDG_DATA_HOME: path.join(dir, 'data'), XDG_CONFIG_HOME: path.join(dir, 'config'), PWD: proj };
if (envFile) env.OPENCODE_CONFIG = path.resolve(envFile);
else delete env.OPENCODE_CONFIG;
const r = spawnSync('opencode', ['debug', 'config', '--pure'], { cwd: proj, env, encoding: 'utf8', timeout: 60_000 });
process.stdout.write(r.stdout || r.stderr);

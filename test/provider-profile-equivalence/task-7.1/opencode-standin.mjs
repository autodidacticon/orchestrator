#!/usr/bin/env node
// PPE repair 7.1 (test/provider-profile-equivalence/task-7.1): a model-free stand-in for `opencode`, put in front of a worker loop's command template.
//
// - Every invocation appends one JSON line to $FAKE_OPENCODE_LOG: the argv, the cwd, the OPENCODE_CONFIG_CONTENT it
//   was given, the config-layer variables, the shim identity variables, and for `run` the stdin it read.
// - `debug config ...` prints OpenCode's resolved configuration. With $FAKE_OPENCODE_REAL (the path of a real opencode
//   1.18.30) it runs that binary's own `debug config`, which starts no session and calls no model; otherwise it emulates
//   OpenCode's layering: the global config ($XDG_CONFIG_HOME/opencode/opencode.json), the file named by OPENCODE_CONFIG,
//   the project's opencode.json, .opencode/opencode.json, then OPENCODE_CONFIG_CONTENT, deep-merged in that order (a
//   later layer wins on the keys it sets; an earlier layer keeps the keys it adds).
// - `run ...` calls no model: it records itself and prints the recorded session events of
//   test/fixtures/opencode/events/H1.jsonl, so the loop sees a turn that began and ended without a report.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const env = process.env;

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

const isDebug = argv[0] === 'debug' && argv[1] === 'config';
const isRun = argv[0] === 'run';
const stdin = isRun ? readStdin() : undefined;
const pick = (keys) => Object.fromEntries(keys.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));
if (env.FAKE_OPENCODE_LOG) {
  appendFileSync(
    env.FAKE_OPENCODE_LOG,
    `${JSON.stringify({
      kind: isDebug ? 'debug-config' : isRun ? 'run' : 'other',
      argv,
      cwd: process.cwd(),
      config: env.OPENCODE_CONFIG_CONTENT,
      env: pick(['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'OPENCODE_CONFIG', 'ORCH_API', 'ORCH_LAUNCH_ID', 'ORCH_TOKEN', 'ORCH_ACCESS', 'ORCH_BRANCH', 'ORCH_WORKTREE', 'ORCH_RETRY_WINDOW_MS']),
      ...(isRun ? { stdinBytes: stdin.length } : {}),
    })}\n`,
  );
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function merge(a, b) {
  if (!isObj(a) || !isObj(b)) return b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = k in out ? merge(out[k], v) : v;
  return out;
}
const layer = (file) => {
  if (!file || !existsSync(file)) return {};
  return JSON.parse(readFileSync(file, 'utf8'));
};

if (isDebug) {
  if (env.FAKE_OPENCODE_REAL) {
    const r = spawnSync(env.FAKE_OPENCODE_REAL, argv, { stdio: ['ignore', 'inherit', 'inherit'], env });
    process.exit(r.status ?? 1);
  }
  const cwd = process.cwd();
  let resolved = {};
  for (const l of [
    env.XDG_CONFIG_HOME ? layer(path.join(env.XDG_CONFIG_HOME, 'opencode', 'opencode.json')) : {},
    layer(env.OPENCODE_CONFIG),
    layer(path.join(cwd, 'opencode.json')),
    layer(path.join(cwd, '.opencode', 'opencode.json')),
    env.OPENCODE_CONFIG_CONTENT ? JSON.parse(env.OPENCODE_CONFIG_CONTENT) : {},
  ])
    resolved = merge(resolved, l);
  process.stdout.write(`${JSON.stringify(resolved, null, 2)}\n`);
  process.exit(0);
}

if (isRun) {
  process.stdout.write(readFileSync(path.resolve(here, '../../fixtures/opencode/events/H1.jsonl'), 'utf8'));
  process.exit(0);
}

process.stderr.write(`opencode stand-in: unsupported arguments ${argv.join(' ')}\n`);
process.exit(2);

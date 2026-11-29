#!/usr/bin/env node
// SessionEnd hook: tell every alive daemon this session's thread identity so
// the attachments of its operator server end and their claimed launches are
// handed back with keep. Best effort, within the SessionEnd budget; no package
// code. See specs/host-integration "Session end hook".
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const home = process.env.ORCH_HOME || path.join(homedir(), '.orchestrator');

function read(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}

async function main() {
  const stdin = process.stdin.isTTY ? {} : await Promise.race([readStdin(), new Promise((r) => setTimeout(() => r({}), 200))]);
  // Missing identity must never fall back to ancestry: siblings share the desktop process.
  if (typeof stdin.session_id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(stdin.session_id)) return;
  const session = { host: 'codex', id: stdin.session_id };
  const reason = typeof stdin.reason === 'string' ? stdin.reason : 'sessionEnded';
  let dirs = [];
  try {
    dirs = readdirSync(path.join(home, 'runs'));
  } catch {
    return;
  }
  const targets = [];
  for (const d of dirs) {
    const runDir = path.join(home, 'runs', d);
    const pid = Number((read(path.join(runDir, 'daemon.pid')) || '').trim());
    let info;
    try {
      info = JSON.parse(read(path.join(runDir, 'daemon.json')) || 'null');
    } catch {
      info = undefined;
    }
    if (info && info.url && Number.isInteger(pid) && pid > 0 && info.pid === pid && alive(pid)) targets.push(info.url);
  }
  if (!targets.length) return;
  await Promise.allSettled(
    targets.map((url) =>
      fetch(`${url}/v1/attachments/ended`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders('/v1/attachments/ended') },
        body: JSON.stringify({ session, reason }),
        signal: AbortSignal.timeout(400),
      }),
    ),
  );
}

/** The API credential for a route: ORCH_WORKER_TOKEN on a worker route, else ORCH_OPERATOR_TOKEN; none when unset. Mirrors src/agent/auth.ts clientAuthHeaders. */
function authHeaders(route) {
  const p = String(route).split('?')[0];
  const worker = p === '/v1/claims' || /^\/v1\/launches\/[^/]+\/(release|usage)$/.test(p) || p.startsWith('/v1/verify/');
  const token = (process.env[worker ? 'ORCH_WORKER_TOKEN' : 'ORCH_OPERATOR_TOKEN'] ?? '').trim();
  return token ? { authorization: `Bearer ${token}` } : {};
}

main()
  .catch(() => undefined)
  .finally(() => process.exit(0));

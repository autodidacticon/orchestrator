#!/usr/bin/env node
/**
 * Antigravity SessionStart JSON wrapper around the shared `session-start.mjs` script.
 * Suppresses operator startup notices inside orchestrator worker launches (`ORCH_LAUNCH_ID` or `.orchestrator/brief.md`)
 * and wraps non-empty notices as `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}`.
 * See specs/host-integration "Antigravity host: MCP configuration and hooks".
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function readStdinPayload() {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

function isWorkerSession(payload) {
  if (process.env.ORCH_LAUNCH_ID) return true;
  const dirs = [payload?.cwd, ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []), process.cwd()];
  for (const dir of dirs) {
    if (typeof dir === 'string' && dir && existsSync(path.join(dir, '.orchestrator', 'brief.md'))) return true;
  }
  return false;
}

function main() {
  const payload = readStdinPayload();
  if (isWorkerSession(payload)) {
    process.stdout.write('{}\n');
    return;
  }
  let line = '';
  try {
    line = execFileSync(process.execPath, [path.join(here, 'session-start.mjs')], {
      encoding: 'utf8',
      env: process.env,
      timeout: 8000,
    }).trim();
  } catch {
    line = '';
  }
  if (!line) {
    process.stdout.write('{}\n');
    return;
  }
  process.stdout.write(`${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: line } }] })}\n`);
}

try {
  main();
} catch {
  process.stdout.write('{}\n');
}

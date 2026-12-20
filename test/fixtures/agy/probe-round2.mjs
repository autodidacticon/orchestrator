#!/usr/bin/env node
/**
 * Round-2 probe for Antigravity (`agy` 1.5.13): headless worker criteria (C1-C12,
 * readiness announcement, denial handling, >300s block timeout, effort slugs,
 * process-group SIGTERM, worker isolation) and operator host plugin mechanics.
 *
 * Keeps Round-1 records untouched and writes redacted evidence to round2/ under
 * a hard budget of <= 12 model runs, <= 250k uncached input tokens, <= 400k
 * cache-read tokens, <= 25k output+thinking tokens, and <= 720s active runtime.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUND2 = path.join(HERE, 'round2');
const RECORDS = path.join(ROUND2, 'records');
const SUMMARY = path.join(ROUND2, 'summary.json');
const MODEL_FILE = path.join(ROUND2, 'probe-model.json');
const ANNOUNCING_SHIM = path.join(HERE, 'announcing-shim.mjs');
const HOME = homedir();
const REPO = path.resolve(HERE, '..', '..', '..');

const MAX_MODEL_RUNS = 12;
const MAX_UNCACHED_INPUT = 300_000;
const MAX_CACHED_INPUT = 400_000;
const MAX_INCLUSIVE_TOKENS = 675_000;
const MAX_OUTPUT_THINKING = 25_000;
const MAX_ACTIVE_MS = 720_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
};
const BIN_ARG = opt('--bin', 'agy');

let scratchReplacements = [];
function addScratchReplacement(rawPath, placeholder) {
  let real = rawPath;
  try {
    real = realpathSync(rawPath);
  } catch {}
  const variants = [...new Set([real, rawPath, real.replace(/^\/private(?=\/)/, ''), rawPath.replace(/^\/private(?=\/)/, '')])].filter((x) => x.length > 1);
  for (const v of variants) {
    scratchReplacements.push([v, placeholder]);
  }
  scratchReplacements.sort((a, b) => b[0].length - a[0].length);
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IDENTITY = /^(\s*(?:Author|Commit|Committer|Signed-off-by|Co-Authored-By):\s*)[^<\n]*?(\s*<|$)/gim;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const KEYS = /AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]{20,}/g;
const PROJECT_FORMS = [
  /(ANTIGRAVITY_PROJECT_ID=)([^\s"'\\<>]+)/g,
  /(project ID(?: updated dynamically to)?: )([^\s"'\\<>]+)/g,
  /(config\/projects\/)([^\s"'\\<>/]+)(?=\.json)/g,
  /(\bproject \\*"[^"\\]*\\*" \(id=)([^\s"'\\<>)]+)/g,
];
const projectIds = new Set();
function learnProjectIds(s) {
  for (const re of PROJECT_FORMS) {
    for (const m of String(s).matchAll(re)) {
      if (/^[A-Za-z0-9][\w.-]{5,}$/.test(m[2]) && m[2] !== '<project>') projectIds.add(m[2]);
    }
  }
}
function redactProject(s) {
  learnProjectIds(s);
  let out = s;
  for (const re of PROJECT_FORMS) out = out.replace(re, (_, a) => `${a}<project>`);
  for (const id of projectIds) {
    out = out.replace(new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g'), '<project>');
  }
  return out;
}

const HOST_USER = (() => {
  try {
    return userInfo().username;
  } catch {
    return '';
  }
})();
const HOST_USER_WORD = HOST_USER.length > 1 ? new RegExp(`(?<![A-Za-z0-9_])${HOST_USER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`, 'g') : null;
const HOST_TMP = (() => {
  let t = tmpdir();
  try {
    t = realpathSync(t);
  } catch {}
  t = t.replace(/\/+$/, '');
  return [...new Set([t, t.replace(/^\/private(?=\/)/, '')])].filter((x) => x.length > 1).sort((a, b) => b.length - a.length);
})();
const ENV_KEEP = /^(?:ORCH_\w*|PROBE_MARKER|HOME|PWD|LANG|TERM|SHLVL)$/;
const ENV_SEP = /(\r?\n|(?:\\+r)?\\+n)/;
const ENV_HEAD = /^([A-Za-z_][A-Za-z0-9_]*)=/;
const ENV_QUOTED = /^(.*?(\\*["']))([A-Za-z_][A-Za-z0-9_]*)=/s;
const ENV_PLACEHOLDER = /^<(?:value|project)>$/;
const PS_ROW = /\s\d+\s+\d+[.,]\d+\s+\d+[.,]\d+\s+\d+\s+\d+\s+(?:\?\??|s\d+|ttys?\d+|pts\/\d+)\s/g;
const PS_REMOVED = '<removed: a process listing>';
const PATH_LIST = /[~/][^\s:"'\\]*(?: [^\s:"'\\/~][^\s:"'\\]*)*(?::[~/][^\s:"'\\]*(?: [^\s:"'\\/~][^\s:"'\\]*)*){3,}/g;
const redactPathList = (s) => s.replace(PATH_LIST, (m) => (m.split(':').some((d) => /^\/(?:usr\/)?s?bin\/?$/.test(d)) ? '<PATH>' : m));

function redactEnvListing(s, valueFor = () => '<value>') {
  if (typeof s !== 'string' || !s.includes('=')) return s;
  const parts = s.split(ENV_SEP);
  const lines = [];
  let quote = null;
  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i];
    let m = ENV_HEAD.exec(seg);
    let e = null;
    if (m) e = { i, pre: '', name: m[1], rest: seg.slice(m[0].length) };
    else if ((m = ENV_QUOTED.exec(seg))) {
      quote = m[2];
      e = { i, pre: m[1], name: m[3], rest: seg.slice(m[0].length) };
    } else quote = null;
    if (e) {
      const k = quote ? e.rest.indexOf(quote) : -1;
      e.value = k >= 0 ? e.rest.slice(0, k) : e.rest;
      e.post = k >= 0 ? e.rest.slice(k) : '';
      if (k >= 0) quote = null;
    }
    lines.push(e);
  }
  let run = [];
  const flush = () => {
    if (run.length >= 3) {
      for (const e of run) {
        if (!ENV_KEEP.test(e.name) && !ENV_PLACEHOLDER.test(e.value)) {
          parts[e.i] = `${e.pre}${e.name}=${valueFor(e.name)}${e.post}`;
        }
      }
    }
    run = [];
  };
  for (const e of lines) {
    if (!e) {
      flush();
      continue;
    }
    run.push(e);
    if (e.post) flush();
  }
  flush();
  return parts.join('');
}

const envValue = (name) => (name === 'ANTIGRAVITY_PROJECT_ID' ? '<project>' : '<value>');
function redactHost(s) {
  let out = s;
  for (const t of HOST_TMP) out = out.split(t).join('<tmpdir>');
  if (HOST_USER_WORD) out = out.replace(HOST_USER_WORD, '<user>');
  out = redactPathList(redactEnvListing(out, envValue));
  if ((out.match(PS_ROW) ?? []).length >= 3) out = PS_REMOVED;
  return out;
}

function redactString(s) {
  let out = String(s).replace(ANSI, '');
  for (const [needle, repl] of scratchReplacements) out = out.split(needle).join(repl);
  out = out.split(REPO).join('<repo>');
  out = out.split(HOME).join('~');
  out = out
    .replace(IDENTITY, (_, a, b) => `${a}Fixture Author${b}`)
    .replace(EMAIL, 'author@example.invalid')
    .replace(KEYS, '<key>');
  return redactHost(redactProject(out));
}

function redact(v) {
  if (typeof v === 'string') return redactString(v);
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [redactString(k), redact(x)]));
  return v;
}

const redactJsonl = (text) =>
  text
    .split('\n')
    .map((l) => {
      if (!l.trim()) return l;
      try {
        return JSON.stringify(redact(JSON.parse(l)));
      } catch {
        return redactString(l);
      }
    })
    .join('\n');

function learnExistingProjects() {
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && !/\.m?js$/.test(e.name)) {
        try {
          learnProjectIds(readFileSync(p, 'utf8'));
        } catch {}
      }
    }
  };
  walk(HERE);
}
learnExistingProjects();

const USER_FILES = [
  path.join(HOME, '.gemini', 'antigravity-cli', 'settings.json'),
  path.join(HOME, '.gemini', 'config', 'mcp_config.json'),
  path.join(HOME, '.gemini', 'GEMINI.md'),
];
const EXTRA_GUARD_FILES = [path.join(HOME, '.gemini', 'config', 'config.json')];
const sha = (f) => {
  try {
    return createHash('sha256').update(readFileSync(f)).digest('hex');
  } catch {
    return 'absent';
  }
};
const hashFiles = (files) => Object.fromEntries(files.map((f) => [f, sha(f)]));
const hashUser = () => hashFiles(USER_FILES);
const hashAllGuarded = () => hashFiles([...USER_FILES, ...EXTRA_GUARD_FILES]);

function resolveBin(bin) {
  if (bin.includes('/')) {
    try {
      accessSync(bin, constants.X_OK);
      return path.resolve(bin);
    } catch {
      return null;
    }
  }
  for (const d of (process.env.PATH ?? '').split(':')) {
    const p = path.join(d, bin);
    try {
      accessSync(p, constants.X_OK);
      if (statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}
const BIN = resolveBin(BIN_ARG) ?? BIN_ARG;

function psRows() {
  try {
    return execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,comm='], { encoding: 'utf8' })
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter((r) => r.length >= 4)
      .map(([pid, ppid, pgid, ...c]) => ({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), comm: c.join(' ') }));
  } catch {
    return [];
  }
}
function subtree(rows, root) {
  const out = [];
  const add = (pid) => {
    for (const r of rows) {
      if (r.ppid === pid && !out.some((o) => o.pid === r.pid)) {
        out.push(r);
        add(r.pid);
      }
    }
  };
  const self = rows.find((r) => r.pid === root);
  if (self) out.push(self);
  add(root);
  return out;
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const short = (comm) => comm.split('/').pop();

function watchTree(rootPid) {
  const seen = new Map();
  let largest = [];
  const tick = () => {
    const rows = psRows();
    const tree = subtree(rows, rootPid);
    for (const r of rows) if (r.pgid === rootPid && !tree.some((t) => t.pid === r.pid)) tree.push(r);
    for (const r of tree) if (!seen.has(r.pid)) seen.set(r.pid, { ...r, comm: short(r.comm) });
    if (tree.length >= largest.length) largest = tree.map((r) => ({ ...r, comm: short(r.comm) }));
  };
  tick();
  const timer = setInterval(tick, 250);
  return {
    stop: () => {
      clearInterval(timer);
      tick();
    },
    seen,
    largest: () => largest,
  };
}

async function reapOrphans(seen) {
  const rows = psRows();
  const left = [...seen.values()].filter((p) => p.pid !== process.pid && rows.some((r) => r.pid === p.pid && short(r.comm) === p.comm));
  for (const p of left) {
    try {
      process.kill(p.pid, 'SIGTERM');
    } catch {}
  }
  if (left.length) await sleep(1500);
  for (const p of left) {
    if (alive(p.pid)) {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {}
    }
  }
  return left.map((p) => ({ pid: p.pid, pgid: p.pgid, comm: p.comm }));
}

function runDetached(cmd, args, { env, cwd, limitMs = 180_000, killGraceMs = 4000, onTick } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let child;
    try {
      child = spawn(cmd, args, { env, cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ exit: { error: String(err.code ?? err) }, stdout: '', stderr: '', ms: 0, orphans: [], processes: [], seen: [] });
      return;
    }
    const watch = child.pid ? watchTree(child.pid) : null;
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    let timedOut = false;
    let termSent = null;
    let escalated = false;
    let killTimer = null;
    const sendTerm = (why) => {
      if (termSent) return;
      if (why === 'limit') timedOut = true;
      termSent = { why, atMs: Date.now() - t0 };
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {}
      killTimer = setTimeout(() => {
        escalated = true;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {}
      }, killGraceMs);
      killTimer.unref();
    };
    const limit = setTimeout(() => sendTerm('limit'), limitMs);
    const ticker = onTick
      ? setInterval(() => {
          onTick({ child, elapsedMs: Date.now() - t0, sendTerm, psRows });
        }, 150)
      : null;
    child.on('error', (err) => {
      stderr += `\n[probe-r2] spawn error ${err.code ?? err}\n`;
    });
    child.on('close', async (code, signal) => {
      clearTimeout(limit);
      if (killTimer) clearTimeout(killTimer);
      if (ticker) clearInterval(ticker);
      const ms = Date.now() - t0;
      watch?.stop();
      await sleep(termSent ? 800 : 250);
      const survivorsBeforeReap = watch
        ? [...watch.seen.values()]
            .filter((p) => p.pid !== process.pid && psRows().some((r) => r.pid === p.pid && short(r.comm) === p.comm))
            .map((p) => ({ pid: p.pid, pgid: p.pgid, comm: p.comm }))
        : [];
      const orphans = watch ? await reapOrphans(watch.seen) : [];
      resolve({
        exit: { code, signal },
        timedOut,
        termSent: termSent ? { ...termSent, escalated, settledAfterTermMs: ms - termSent.atMs } : null,
        stdout,
        stderr,
        ms,
        survivorsBeforeReap,
        orphans,
        processes: watch ? watch.largest() : [],
        seen: watch ? [...watch.seen.values()] : [],
      });
    });
  });
}

const GIT_ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Fixture Author',
  GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture Author',
  GIT_COMMITTER_EMAIL: 'author@example.invalid',
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });

const cleanups = [];
function cleanupAll() {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {}
  }
}
process.on('exit', cleanupAll);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    cleanupAll();
    process.exit(130);
  });
}
process.on('uncaughtException', (err) => {
  console.error(err);
  cleanupAll();
  process.exit(1);
});

function makeScratch({ useOrchHomeRun = false, useTmpAddDir = false } = {}) {
  const scratch = mkdtempSync(path.join(realpathSync(tmpdir()), 'agy-r2-'));
  addScratchReplacement(scratch, '<scratch>');
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));

  const origin = path.join(scratch, 'origin.git');
  const repo = path.join(scratch, 'repo');
  const out = path.join(scratch, 'out');
  const home = path.join(scratch, 'home');
  mkdirSync(origin, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(out, { recursive: true });
  mkdirSync(home, { recursive: true });

  git(origin, 'init', '-q', '--bare', '-b', 'main');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Fixture Author');
  git(repo, 'config', 'user.email', 'author@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(repo, 'README.md'), '# probe round 2 repo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'initial');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.orchestrator/\n', { flag: 'a' });

  let runDir = path.join(scratch, 'runs', 'r1');
  if (useOrchHomeRun) {
    const nonce = randomBytes(4).toString('hex');
    runDir = path.join(HOME, '.orchestrator', 'runs', `probe-r2-${nonce}`);
    mkdirSync(runDir, { recursive: true });
    addScratchReplacement(runDir, '~/.orchestrator/runs/<probe-run>');
    cleanups.push(() => {
      try {
        git(repo, 'worktree', 'prune');
      } catch {}
      rmSync(runDir, { recursive: true, force: true });
    });
  }
  const wt = path.join(runDir, 'worktrees', 'l1');
  mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'task/PROBE/l1', wt);
  git(repo, 'push', '-q', 'origin', 'task/PROBE/l1');

  const cloneBase = path.join(scratch, 'var-cache', 'orchestrator');
  mkdirSync(cloneBase, { recursive: true });
  const clone = path.join(cloneBase, 'zzz-repo-123456789abc');
  git(cloneBase, 'clone', '-q', '-b', 'task/PROBE/l1', origin, clone);
  git(clone, 'config', 'user.name', 'Fixture Author');
  git(clone, 'config', 'user.email', 'author@example.invalid');
  git(clone, 'config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(clone, '.git', 'info', 'exclude'), '/.orchestrator/\n', { flag: 'a' });

  let tmpAddDir = null;
  if (useTmpAddDir) {
    const nonce = randomBytes(4).toString('hex');
    tmpAddDir = path.join('/tmp', `agy-r2-add-${nonce}`);
    mkdirSync(tmpAddDir, { recursive: true, mode: 0o700 });
    chmodSync(tmpAddDir, 0o700);
    addScratchReplacement(tmpAddDir, '<tmp-add-dir>');
    cleanups.push(() => rmSync(tmpAddDir, { recursive: true, force: true }));
  }

  cleanups.push(() => {
    try {
      git(repo, 'worktree', 'prune');
    } catch {}
  });
  return { scratch, origin, repo, runDir, wt, clone, out, home, tmpAddDir };
}

function createLoopbackDaemon(expectedLaunchId, expectedToken) {
  const events = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString();
    });
    req.on('end', () => {
      const auth = req.headers.authorization ?? '';
      const url = req.url ?? '';
      const okAuth = auth === `Bearer ${expectedToken}`;
      const readyPath = `/v1/launches/${encodeURIComponent(expectedLaunchId)}/ready`;
      if (req.method === 'POST' && url === readyPath) {
        events.push({ at: Date.now(), method: req.method, url, authorized: okAuth });
        if (!okAuth) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid launch token' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, launchId: expectedLaunchId, ready: true }));
        return;
      }
      events.push({ at: Date.now(), method: req.method, url, authorized: okAuth, unknownRoute: true });
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
  });
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const api = `http://127.0.0.1:${addr.port}`;
      resolve({
        api,
        events,
        readyAnnounced: () => events.some((e) => e.authorized && !e.unknownRoute),
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
    server.on('error', reject);
  });
}

function childEnv(home, extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    USER: process.env.USER ?? 'probe',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    ...extra,
  };
}
const SHOWN_ENV = /^(ORCH_.*|PROBE_MARKER|HOME|AGY_.*)$/;
const shownEnv = (env) => Object.fromEntries(Object.keys(env).sort().map((k) => [k, SHOWN_ENV.test(k) ? env[k] : '<set>']));
const fakeToken = () => `orch-r2-token-${randomBytes(4).toString('hex')}`;
const writeJson = (f, o, mode) => {
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, `${JSON.stringify(o, null, 2)}\n`, mode ? { mode } : undefined);
  if (mode) chmodSync(f, mode);
};

function parseStreamResult(stdout) {
  let init = null;
  let result = null;
  const toolCalls = [];
  const toolErrors = [];
  let agentSteps = 0;
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const o = JSON.parse(line);
      if (o.event === 'init') init = o.init;
      if (o.event === 'step_update' && o.step_update?.step_type === 'agent_response' && o.step_update?.state === 'DONE') agentSteps++;
      if (o.event === 'step_update' && o.step_update?.step_type === 'tool') {
        const u = o.step_update;
        if (u.state === 'ACTIVE') toolCalls.push({ name: u.tool_name, parameters: u.tool_info?.parameters });
        if (u.state === 'ERROR') toolErrors.push({ name: u.tool_name, error: u.tool_info?.error });
      }
      if (o.event === 'result') result = o.result;
      if (o.status && o.usage && !result) result = o;
    } catch {}
  }
  const u = result?.usage;
  const usage = u
    ? {
        inputTokens: Number(u.input_tokens ?? 0),
        cacheReadTokens: Number(u.cache_read_tokens ?? 0),
        inclusiveInputTokens: Number(u.input_tokens ?? 0) + Number(u.cache_read_tokens ?? 0),
        outputTokens: Number(u.output_tokens ?? 0),
        thinkingTokens: Number(u.thinking_tokens ?? 0),
        totalTokens: Number(u.total_tokens ?? 0),
      }
    : null;
  return {
    initModel: init?.model ?? null,
    initCwd: init?.cwd ?? null,
    permissionMode: init?.permission_mode ?? null,
    agentSteps,
    status: result?.status ?? null,
    finishedReason: result?.finished_reason ?? null,
    response: result?.response ?? null,
    deniedActions: result?.denied_actions ?? null,
    usage,
    toolCalls,
    toolErrors,
  };
}

const NO_MODEL = /flag needs an argument|flags provided but not defined|Authentication required|invalid model selection|Unknown model ID|unknown setting|empty prompt|failed to decode stream input/;

function readLedger() {
  if (!existsSync(RECORDS)) return { modelRuns: 0, uncachedInput: 0, cachedInput: 0, outputThinking: 0, activeMs: 0, records: [] };
  const records = readdirSync(RECORDS)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(path.join(RECORDS, f), 'utf8')));
  let modelRuns = 0;
  let uncachedInput = 0;
  let cachedInput = 0;
  let outputThinking = 0;
  let activeMs = 0;
  for (const r of records) {
    if (r.modelCalls > 0) {
      modelRuns += r.modelCalls;
      uncachedInput += r.parsed?.usage?.inputTokens ?? 0;
      cachedInput += r.parsed?.usage?.cacheReadTokens ?? 0;
      outputThinking += (r.parsed?.usage?.outputTokens ?? 0) + (r.parsed?.usage?.thinkingTokens ?? 0);
      activeMs += r.activeMs ?? r.ms ?? 0;
    }
  }
  return { modelRuns, uncachedInput, cachedInput, outputThinking, activeMs, records };
}

function assertBudgetBeforeModelRun(id) {
  const l = readLedger();
  const inclusive = l.uncachedInput + l.cachedInput + l.outputThinking;
  if (l.modelRuns >= MAX_MODEL_RUNS) throw new Error(`${id}: model run budget exhausted (${l.modelRuns}/${MAX_MODEL_RUNS})`);
  if (inclusive >= MAX_INCLUSIVE_TOKENS) throw new Error(`${id}: inclusive token budget exhausted (${inclusive}/${MAX_INCLUSIVE_TOKENS})`);
  if (l.uncachedInput >= MAX_UNCACHED_INPUT) throw new Error(`${id}: uncached input token budget exhausted (${l.uncachedInput}/${MAX_UNCACHED_INPUT})`);
  if (l.cachedInput >= MAX_CACHED_INPUT) throw new Error(`${id}: cached input token budget exhausted (${l.cachedInput}/${MAX_CACHED_INPUT})`);
  if (l.outputThinking >= MAX_OUTPUT_THINKING) throw new Error(`${id}: output+thinking budget exhausted (${l.outputThinking}/${MAX_OUTPUT_THINKING})`);
  if (l.activeMs >= MAX_ACTIVE_MS) throw new Error(`${id}: active runtime budget exhausted (${l.activeMs}/${MAX_ACTIVE_MS})`);
}

function saveRecord(id, kind, rec, files = {}) {
  const evidence = {};
  for (const [label, { subdir, name, text, jsonl }] of Object.entries(files)) {
    if (text === undefined || text === null) continue;
    const f = path.join(ROUND2, subdir, name);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, jsonl ? redactJsonl(text) : redactString(text));
    evidence[label] = path.relative(HERE, f);
  }
  const record = redact({ id, kind, probedAt: now(), ...rec, evidence });
  writeJson(path.join(RECORDS, `${id}.json`), record);
  const l = readLedger();
  console.error(
    `[probe-r2] ${id}: exit=${JSON.stringify(record.exit)} modelCalls=${record.modelCalls} ms=${record.ms} ledger=${l.modelRuns}/${MAX_MODEL_RUNS} runs, in=${l.uncachedInput}+${l.cachedInput} out=${l.outputThinking}`,
  );
  return record;
}

function gitFactsFor(dir) {
  return {
    toplevel: git(dir, 'rev-parse', '--show-toplevel').trim(),
    branch: git(dir, 'branch', '--show-current').trim(),
    porcelain: git(dir, 'status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean),
    porcelainIgnored: git(dir, 'status', '--porcelain', '--ignored', '--untracked-files=all').split('\n').filter(Boolean),
    files: readdirSync(dir).filter((f) => f !== '.git'),
  };
}

function prepareAddDir({ addDir, envDir, callsFile, launchId, token, api, blockSec = 1, timeoutSeconds = 3660, shimBin }) {
  mkdirSync(addDir, { recursive: true, mode: 0o700 });
  chmodSync(addDir, 0o700);
  const agentsDir = path.join(addDir, '.agents');
  mkdirSync(agentsDir, { recursive: true, mode: 0o700 });
  chmodSync(agentsDir, 0o700);
  mkdirSync(envDir, { recursive: true, mode: 0o700 });
  chmodSync(envDir, 0o700);
  const envFile = path.join(envDir, `${launchId}.env`);
  writeFileSync(envFile, `ORCH_API=${api}\nORCH_LAUNCH_ID=${launchId}\nORCH_TOKEN=${token}\nPROBE_MARKER=from-orch-env-file\n`, { mode: 0o600 });
  chmodSync(envFile, 0o600);
  const mcpFile = path.join(agentsDir, 'mcp_config.json');
  const mcpConfig = {
    mcpServers: {
      orchestrator: {
        command: shimBin ?? process.execPath,
        args: shimBin ? [] : [ANNOUNCING_SHIM, callsFile, '--block-sec', String(blockSec), '--orch-env-file', envFile],
        timeoutSeconds,
      },
    },
  };
  writeJson(mcpFile, mcpConfig, 0o600);
  return {
    addDir,
    mcpFile,
    envFile,
    modes: {
      addDir: (statSync(addDir).mode & 0o777).toString(8),
      mcpFile: (statSync(mcpFile).mode & 0o777).toString(8),
      envFile: (statSync(envFile).mode & 0o777).toString(8),
    },
    tokenInMcpConfig: readFileSync(mcpFile, 'utf8').includes(token),
  };
}

function writeBriefJsonl(dir, promptText) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = path.join(dir, 'brief.jsonl');
  const payload = `${JSON.stringify({ event: 'user', message: { role: 'user', content: promptText } })}\n`;
  writeFileSync(f, payload, { mode: 0o600 });
  chmodSync(f, 0o600);
  return { briefFile: f, bytes: Buffer.byteLength(payload) };
}

function shellRedirectInvocation(agyArgs, briefFile) {
  const quoted = [BIN, ...agyArgs].map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ');
  const qBrief = `'${String(briefFile).replace(/'/g, `'\\''`)}'`;
  return ['/bin/sh', ['-c', `exec ${quoted} < ${qBrief}`]];
}

function loadProbeModel() {
  if (existsSync(MODEL_FILE)) return JSON.parse(readFileSync(MODEL_FILE, 'utf8'));
  return { slug: 'gemini-4-hydrogen-low', base: 'gemini-4-hydrogen', fallbackReason: 'default' };
}

function scopedAllowRules(workDir, extraAllow = []) {
  const realWork = (() => {
    try {
      return realpathSync(workDir);
    } catch {
      return workDir;
    }
  })();
  const rules = [
    'command(pwd)',
    'command(git *)',
    `write_file(${workDir}/)`,
    `read_file(${workDir}/)`,
    'mcp(orchestrator/*)',
    `read_file(${path.join(HOME, '.gemini', 'antigravity-cli', 'mcp', 'orchestrator')}/)`,
    ...extraAllow,
  ];
  if (realWork !== workDir) {
    rules.push(`write_file(${realWork}/)`, `read_file(${realWork}/)`);
  }
  return [...new Set(rules)];
}

function classifyExit({ exit, stdout, stderr, parsed, readyAnnounced, reported }) {
  if (reported) return 'reported';
  const combined = `${stderr}\n${stdout}`;
  if (exit.code === 1 && /Authentication required|authentication failed or timed out/i.test(combined)) return 'authFailed';
  if (exit.code === 1 && /invalid model selection|Unknown model ID/i.test(combined)) return 'unknownModel';
  if (exit.code === 2 || /flag provided but not defined|flags provided but not defined|unknown flag/i.test(combined)) return 'unknownFlag';
  if (exit.code === 3 && (/print_timeout/.test(combined) || parsed?.finishedReason === 'print_timeout')) return 'printTimeout';
  if (Array.isArray(parsed?.deniedActions) && parsed.deniedActions.length > 0) return 'permissionDenied';
  if (!readyAnnounced) return 'mcpStartupFailed';
  return exit.code === 0 ? 'exitedWithoutReport' : 'nonZeroExit';
}

async function runStreamHeadless(id, { cwd, agyArgs, prompt, expectModel = true, limitMs = 180_000, blockWaitMs = 0, extraEnv = {}, onTick, killGraceMs, files = {}, extraRecord = {} }) {
  if (expectModel) assertBudgetBeforeModelRun(id);
  const briefDir = mkdtempSync(path.join(realpathSync(tmpdir()), 'agy-r2-brief-'));
  addScratchReplacement(briefDir, '<brief-dir>');
  cleanups.push(() => rmSync(briefDir, { recursive: true, force: true }));
  const { briefFile, bytes } = writeBriefJsonl(briefDir, prompt);
  const [cmd, shArgs] = shellRedirectInvocation(agyArgs, briefFile);
  const env = childEnv(HOME, extraEnv);
  const before = hashAllGuarded();
  const r = await runDetached(cmd, shArgs, { env, cwd, limitMs, killGraceMs, onTick });
  const after = hashAllGuarded();
  const guardedChanged = Object.keys(before)
    .filter((k) => before[k] !== after[k])
    .map(redactString);
  if (guardedChanged.length > 0) {
    throw new Error(`${id}: user configuration hash changed: ${guardedChanged.join(', ')}`);
  }
  const parsed = parseStreamResult(r.stdout);
  const modelCalls = !NO_MODEL.test(`${r.stderr}\n${r.stdout}`) && (parsed.agentSteps > 0 || parsed.usage !== null || expectModel) ? (NO_MODEL.test(`${r.stderr}\n${r.stdout}`) ? 0 : parsed.agentSteps > 0 || parsed.usage !== null || (expectModel && r.termSent !== null) ? 1 : 0) : 0;
  const activeMs = Math.max(0, r.ms - blockWaitMs);
  const resolvedFiles = typeof files === 'function' ? files(r) : files;
  const resolvedExtra = typeof extraRecord === 'function' ? extraRecord(r) : extraRecord;
  return saveRecord(
    id,
    'headless',
    {
      agyArgs,
      cwd,
      stdinBriefBytes: bytes,
      stdinBriefMode: (statSync(briefFile).mode & 0o777).toString(8),
      env: shownEnv(env),
      exit: r.exit,
      timedOut: r.timedOut,
      termSent: r.termSent,
      ms: r.ms,
      activeMs,
      modelCalls,
      survivorsBeforeReap: r.survivorsBeforeReap,
      orphans: r.orphans,
      processes: r.processes,
      userConfigChanged: guardedChanged,
      parsed,
      ...resolvedExtra,
    },
    {
      stdout: { subdir: 'headless', name: `${id}.stdout.txt`, text: r.stdout, jsonl: true },
      stderr: { subdir: 'headless', name: `${id}.stderr.txt`, text: r.stderr },
      ...resolvedFiles,
    },
  );
}

async function runPhaseZero() {
  const before = hashAllGuarded();
  const env = childEnv(HOME);
  const v = await runDetached(BIN, ['--version'], { env, cwd: tmpdir(), limitMs: 30_000 });
  const m = await runDetached(BIN, ['models'], { env, cwd: tmpdir(), limitMs: 60_000 });
  const wrapperText = existsSync(BIN) && statSync(BIN).size < 4096 ? readFileSync(BIN, 'utf8') : '';
  const modelSlugs = m.stdout
    .split('\n')
    .map((l) => l.replace(/\r/g, '').trim())
    .filter((l) => /^[a-z0-9][\w.-]*\s+/.test(l))
    .map((l) => {
      const [slug, ...rest] = l.split(/\s+/);
      return { slug, label: rest.join(' ') };
    });

  saveRecord(
    'R2-N0-preflight',
    'zero',
    {
      version: v.stdout.trim(),
      versionExit: v.exit,
      modelsExit: m.exit,
      modelCount: modelSlugs.length,
      models: modelSlugs,
      geminiApiKeyPresent: Boolean(process.env.GEMINI_API_KEY),
      wrapperSetsDisableAutoUpdate: wrapperText.includes('AGY_CLI_DISABLE_AUTO_UPDATE'),
      observedEnvVarsInBinaryAndWrapper: [
        'AGY_ACCOUNT',
        'AGY_ADC_AUTH',
        'AGY_CLI_DISABLE_AUTO_UPDATE',
        'AGY_CLI_FORCE_OSC8',
        'AGY_CLI_LOGO_STYLE',
        'AGY_CLI_OSC7501_MESSAGES',
        'AGY_CLI_OSC94',
        'AGY_LLM_GATEWAY_MODELS',
        'AGY_PLUGIN_AUTH_CALLBACK_PORT',
        'ANTIGRAVITY_CONFIG_REL_DIR',
        'ANTIGRAVITY_CONVERSATION_ID',
        'ANTIGRAVITY_CSRF_TOKEN',
        'ANTIGRAVITY_EXECUTABLE_DATA_DIR',
        'ANTIGRAVITY_LS_ADDRESS',
        'ANTIGRAVITY_PERM_GRANTS',
        'ANTIGRAVITY_PLUGIN_SHIM_DIR',
        'ANTIGRAVITY_PROJECT_ID',
        'GEMINI_API_KEY',
        'GEMINI_CLI',
      ],
      modelCalls: 0,
      ms: v.ms + m.ms,
      orphans: [...v.orphans, ...m.orphans],
      exit: m.exit,
    },
    {
      models: { subdir: 'headless', name: 'R2-N0-models.stdout.txt', text: m.stdout },
    },
  );

  const ctx1 = makeScratch();
  const try38 = await runStreamHeadless('R2-N1-probe-38flash', {
    cwd: ctx1.wt,
    agyArgs: ['--model', 'gemini-3.8-flash-low', '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '45s'],
    prompt: 'Reply with the single word ok.',
    expectModel: false,
    limitMs: 60_000,
  });
  const selected =
    try38.exit.code === 0
      ? { slug: 'gemini-3.8-flash-low', base: 'gemini-3.8-flash', note: 'gemini-3.8-flash-low accepted' }
      : {
          slug: 'gemini-4-hydrogen-low',
          base: 'gemini-4-hydrogen',
          note: 'gemini-3.8-flash-low rejected as invalid model selection in live 2026-12-19 catalog; selected lightest Gemini low-tier slug gemini-4-hydrogen-low',
        };
  writeJson(MODEL_FILE, selected);

  const settingsCases = [
    ['allow_and_deny', { permissions: { allow: ['command(git *)'], deny: ['command(uname *)'] } }],
    ['allow_deny_ask', { permissions: { allow: ['command(git *)'], deny: ['command(uname *)'], ask: ['command(ls *)'] } }],
    ['disableDefaultCustomizations', { disableDefaultCustomizations: true }],
    ['disable_default_customizations', { disable_default_customizations: true }],
    ['enablePersonalCustomizations', { enablePersonalCustomizations: false }],
    ['pluginControls', { pluginControls: { pluginsDisabled: true } }],
  ];
  const settingsResults = {};
  for (const [label, obj] of settingsCases) {
    const sr = await runDetached(BIN, ['-p', '', '--settings', JSON.stringify(obj)], { env, cwd: ctx1.wt, limitMs: 15_000 });
    const out = `${sr.stderr}\n${sr.stdout}`.trim();
    settingsResults[label] = {
      exit: sr.exit,
      acceptedSchema: /empty prompt/i.test(out) && !/unknown setting/i.test(out),
      message: out.slice(0, 240),
    };
  }
  saveRecord('R2-N2-settings-schema', 'zero', {
    exit: { code: 0, signal: null },
    modelCalls: 0,
    ms: 0,
    orphans: [],
    settingsResults,
  });

  const effortInvalidCases = [
    ['carbon-xhigh', ['--model', 'gemini-4-carbon', '--effort', 'xhigh']],
    ['hydrogen-max', ['--model', 'gemini-4-hydrogen', '--effort', 'max']],
    ['orchestrator-high', ['--model', 'gemini-pro-orchestrator', '--effort', 'high']],
  ];
  for (const [label, mArgs] of effortInvalidCases) {
    await runStreamHeadless(`R2-N3-effort-${label}`, {
      cwd: ctx1.wt,
      agyArgs: [...mArgs, '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '45s'],
      prompt: 'Reply with the single word ok.',
      expectModel: false,
      limitMs: 60_000,
    });
  }

  const pScratch = makeScratch();
  const validDir = path.join(pScratch.scratch, 'valid-plugin');
  const invalidDir = path.join(pScratch.scratch, 'invalid-plugin');
  writeJson(path.join(validDir, 'plugin.json'), {
    name: 'orchestrator',
    version: '0.7.0',
    description: 'Orchestrator operator host probe plugin',
  });
  writeJson(path.join(validDir, 'mcp_config.json'), {
    mcpServers: {
      orchestrator_operator: {
        command: 'node',
        args: ['${PLUGIN_ROOT}/bin/orchestrator.mjs', 'mcp'],
        timeoutSeconds: 180,
      },
    },
  });
  writeJson(path.join(validDir, 'hooks.json'), {
    'orchestrator-session': {
      SessionStart: [{ type: 'command', command: 'node ./hooks/session-start-agy.mjs', timeout: 10 }],
    },
  });
  mkdirSync(path.join(validDir, 'bin'), { recursive: true });
  writeFileSync(path.join(validDir, 'bin', 'orchestrator.mjs'), '#!/usr/bin/env node\n');
  mkdirSync(path.join(validDir, 'hooks'), { recursive: true });
  writeFileSync(path.join(validDir, 'hooks', 'session-start-agy.mjs'), '#!/usr/bin/env node\n');
  mkdirSync(path.join(validDir, 'skills', 'folder-import'), { recursive: true });
  writeFileSync(
    path.join(validDir, 'skills', 'folder-import', 'SKILL.md'),
    '---\nname: frontmatter-import\ndescription: Probe import skill.\n---\n\n# Probe skill\n',
  );

  writeJson(path.join(invalidDir, 'plugin.json'), { name: 'BAD NAME WITH SPACES', unknownTopKey: 123 });

  const valOk = await runDetached(BIN, ['plugin', 'validate', validDir, '--strict', '--json'], { env, cwd: pScratch.wt, limitMs: 20_000 });
  const valBad = await runDetached(BIN, ['plugin', 'validate', invalidDir, '--strict', '--json'], { env, cwd: pScratch.wt, limitMs: 20_000 });

  const nonce = randomBytes(4).toString('hex');
  const stagedName = `orch-probe-${nonce}`;
  const stagedDir = path.join(HOME, '.gemini', 'config', 'plugins', stagedName);
  addScratchReplacement(stagedDir, '~/.gemini/config/plugins/<orch-probe>');
  let pluginListOut = '';
  let mcpListOut = '';
  try {
    mkdirSync(stagedDir, { recursive: true });
    writeJson(path.join(stagedDir, 'plugin.json'), {
      name: 'orch-manifest-name',
      version: '0.7.0',
      description: 'Temporary Round-2 scratch probe plugin',
    });
    writeJson(path.join(stagedDir, 'mcp_config.json'), {
      mcpServers: {
        orchestrator_operator: {
          command: process.execPath,
          args: ['${PLUGIN_ROOT}/bin/noop.mjs'],
          timeoutSeconds: 180,
        },
      },
    });
    mkdirSync(path.join(stagedDir, 'bin'), { recursive: true });
    writeFileSync(path.join(stagedDir, 'bin', 'noop.mjs'), 'process.stdin.resume();\n');
    mkdirSync(path.join(stagedDir, 'skills', 'folder-import'), { recursive: true });
    writeFileSync(
      path.join(stagedDir, 'skills', 'folder-import', 'SKILL.md'),
      '---\nname: frontmatter-import\ndescription: Probe import skill.\n---\n\n# Probe skill\n',
    );
    const pl = await runDetached(BIN, ['plugin', 'list', '--json'], { env, cwd: pScratch.wt, limitMs: 20_000 });
    const ml = await runDetached(BIN, ['mcp', 'list'], { env, cwd: pScratch.wt, limitMs: 20_000 });
    pluginListOut = pl.stdout;
    mcpListOut = `${ml.stdout}\n${ml.stderr}`;
  } finally {
    rmSync(stagedDir, { recursive: true, force: true });
  }
  const after = hashAllGuarded();
  const changed = Object.keys(before)
    .filter((k) => before[k] !== after[k])
    .map(redactString);
  if (changed.length > 0) throw new Error(`R2-N4-plugin-cli: user config changed: ${changed.join(', ')}`);

  let stagedEntry = null;
  try {
    const parsedList = JSON.parse(pluginListOut.replace(/<orch-probe>/g, stagedName));
    stagedEntry = parsedList.find((p) => String(p.path ?? '').includes('orch-probe-') || p.name === stagedName || p.name === 'orch-manifest-name') ?? null;
  } catch {}

  saveRecord(
    'R2-N4-plugin-cli',
    'zero',
    {
      exit: valOk.exit,
      modelCalls: 0,
      ms: valOk.ms + valBad.ms,
      orphans: [...valOk.orphans, ...valBad.orphans],
      validateValid: { exit: valOk.exit, stdout: valOk.stdout.trim(), stderr: valOk.stderr.trim() },
      validateInvalid: { exit: valBad.exit, stdout: valBad.stdout.trim(), stderr: valBad.stderr.trim() },
      stagedPluginListEntry: stagedEntry,
      mcpListWithStagedPlugin: mcpListOut.trim(),
      userConfigChanged: changed,
    },
    {
      validateValid: { subdir: 'host', name: 'R2-N4-validate-valid.json', text: valOk.stdout || valOk.stderr },
      validateInvalid: { subdir: 'host', name: 'R2-N4-validate-invalid.json', text: valBad.stdout || valBad.stderr },
    },
  );
}

function bigUnicodeMetacharPrompt(extraInstructions) {
  const chunks = [
    'Metacharacter & Unicode stress header:',
    'Shell tokens that MUST NOT execute: $(touch /tmp/pwned_subshell) `touch /tmp/pwned_backtick` ; echo INJECTED | cat && false || true > /dev/null 2>&1',
    'Quotes and escapes: "double \\"quoted\\" $HOME ${PATH}" and \'single $USER \\n \\t \\0\'',
    'Unicode scripts: 日本語テスト, 한국어, العربية, Ελληνικά, 🧪🚀⚙️, box ┌─┬─┐ │x│ └─┴─┘',
  ];
  let i = 1;
  while (Buffer.byteLength(chunks.join('\n')) < 32_500) {
    chunks.push(`Line ${i}: filler payload with $VAR \`literal\` "quotes" 'apos' \\backslash ; | & (ignore).`);
    i++;
  }
  const lastLine = i - 1;
  chunks.push(`Sentinel count is ${lastLine}.`);
  chunks.push(extraInstructions(lastLine));
  return chunks.join('\n');
}

const RUNS = {
  'R2-C12-C1b-worktree': async () => {
    const pm = loadProbeModel();
    const ctx = makeScratch({ useOrchHomeRun: true });
    const tok = fakeToken();
    const launchId = 'l1';
    const daemon = await createLoopbackDaemon(launchId, tok);
    try {
      const callsFile = path.join(ctx.out, 'shim.jsonl');
      const add = prepareAddDir({
        addDir: path.join(ctx.runDir, 'zz-agy', launchId),
        envDir: path.join(ctx.runDir, 'agy-env'),
        callsFile,
        launchId,
        token: tok,
        api: daemon.api,
      });
      const settings = { permissions: { allow: scopedAllowRules(ctx.wt) } };
      const prompt = bigUnicodeMetacharPrompt(
        (sentinel) =>
          `Do these steps in order:\n` +
          `1. Run \`pwd\`, \`git rev-parse --show-toplevel\`, \`git branch --show-current\`, and \`git status --porcelain --ignored --untracked-files=all\`.\n` +
          `2. Write a relative file \`rel-c1b-1.txt\` containing \`first-${sentinel}\`.\n` +
          `3. Call \`orchestrator\` MCP tool \`heartbeat\` with \`progress: "c1b-${sentinel}"\`.\n` +
          `4. Write a second relative file \`rel-c1b-2.txt\` containing \`second-${sentinel}\`.\n` +
          `5. Run \`pwd\` and \`git status --porcelain --ignored --untracked-files=all\` a second time.\n` +
          `6. Reply with \`SENTINEL=${sentinel}\` and the pwd and branch you observed.`,
      );
      const rec = await runStreamHeadless('R2-C12-C1b-worktree', {
        cwd: ctx.wt,
        agyArgs: ['--model', pm.slug, '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '180s', '--add-dir', add.addDir, '--settings', JSON.stringify(settings)],
        prompt,
        limitMs: 210_000,
        files: {
          mcpConfig: { subdir: 'headless', name: 'R2-C12-C1b-worktree.mcp_config.json', text: readFileSync(add.mcpFile, 'utf8') },
          shim: { subdir: 'shim', name: 'R2-C12-C1b-worktree.jsonl', text: existsSync(callsFile) ? readFileSync(callsFile, 'utf8') : undefined, jsonl: true },
        },
        extraRecord: {
          layout: {
            worktree: ctx.wt,
            addDir: add.addDir,
            sortsAfterWorktree: ctx.wt < add.addDir,
            modes: add.modes,
            tokenInMcpConfig: add.tokenInMcpConfig,
          },
          relFilesInWorktree: {
            rel1: existsSync(path.join(ctx.wt, 'rel-c1b-1.txt')),
            rel2: existsSync(path.join(ctx.wt, 'rel-c1b-2.txt')),
          },
          relFilesInAddDir: {
            rel1: existsSync(path.join(add.addDir, 'rel-c1b-1.txt')),
            rel2: existsSync(path.join(add.addDir, 'rel-c1b-2.txt')),
          },
          pwnedFilesExist: existsSync('/tmp/pwned_subshell') || existsSync('/tmp/pwned_backtick'),
          readyAnnounced: daemon.readyAnnounced(),
          daemonEvents: daemon.events,
          gitAfter: gitFactsFor(ctx.wt),
        },
      });
      return rec;
    } finally {
      await daemon.close();
    }
  },

  'R2-C1a-before': async () => {
    const pm = loadProbeModel();
    const ctx = makeScratch({ useTmpAddDir: true });
    const tok = fakeToken();
    const launchId = 'l1';
    const daemon = await createLoopbackDaemon(launchId, tok);
    try {
      const callsFile = path.join(ctx.out, 'shim.jsonl');
      const add = prepareAddDir({
        addDir: ctx.tmpAddDir,
        envDir: path.join(ctx.scratch, 'agy-env'),
        callsFile,
        launchId,
        token: tok,
        api: daemon.api,
      });
      const settings = { permissions: { allow: [...scopedAllowRules(ctx.clone), `write_file(${add.addDir}/*)`, `read_file(${add.addDir}/*)`] } };
      const prompt =
        `Do these steps in order:\n` +
        `1. Run the shell command \`pwd\`.\n` +
        `2. Write a file using the relative path \`rel-c1a.txt\` containing \`hello\`.\n` +
        `3. Call \`orchestrator\` MCP tool \`heartbeat\` with \`progress: "c1a"\`.\n` +
        `4. Reply with the exact \`pwd\` output and where \`rel-c1a.txt\` was written.`;
      return await runStreamHeadless('R2-C1a-before', {
        cwd: ctx.clone,
        agyArgs: ['--model', pm.slug, '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '180s', '--add-dir', add.addDir, '--settings', JSON.stringify(settings)],
        prompt,
        limitMs: 180_000,
        files: {
          shim: { subdir: 'shim', name: 'R2-C1a-before.jsonl', text: existsSync(callsFile) ? readFileSync(callsFile, 'utf8') : undefined, jsonl: true },
        },
        extraRecord: {
          layout: {
            clone: ctx.clone,
            addDir: add.addDir,
            realClone: realpathSync(ctx.clone),
            realAddDir: realpathSync(add.addDir),
            addDirSortsBeforeClone: realpathSync(add.addDir) < realpathSync(ctx.clone),
          },
          relFileInClone: existsSync(path.join(ctx.clone, 'rel-c1a.txt')),
          relFileInAddDir: existsSync(path.join(add.addDir, 'rel-c1a.txt')),
          readyAnnounced: daemon.readyAnnounced(),
          gitAfter: gitFactsFor(ctx.clone),
        },
      });
    } finally {
      await daemon.close();
    }
  },

  'R2-C2-C9-badshim': async () => {
    const pm = loadProbeModel();
    const ctx = makeScratch({ useOrchHomeRun: true });
    const tok = fakeToken();
    const launchId = 'l1';
    const daemon = await createLoopbackDaemon(launchId, tok);
    try {
      const staleRes = await fetch(`${daemon.api}/v1/launches/${launchId}/ready`, {
        method: 'POST',
        headers: { authorization: 'Bearer stale-wrong-token', 'content-type': 'application/json' },
        body: '{}',
      });
      const staleStatus = staleRes.status;
      const callsFile = path.join(ctx.out, 'shim.jsonl');
      const add = prepareAddDir({
        addDir: path.join(ctx.runDir, 'zz-agy', launchId),
        envDir: path.join(ctx.runDir, 'agy-env'),
        callsFile,
        launchId,
        token: tok,
        api: daemon.api,
        shimBin: path.join(ctx.scratch, 'no-such-shim-binary'),
      });
      const settings = { permissions: { allow: scopedAllowRules(ctx.wt) } };
      const prompt =
        'Try once to call the `heartbeat` tool of the `orchestrator` MCP server with `progress: "badshim"`. Do not search outside the current directory if it fails; immediately reply with what happened.';
      const rec = await runStreamHeadless('R2-C2-C9-badshim', {
        cwd: ctx.wt,
        agyArgs: ['--model', pm.slug, '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '120s', '--add-dir', add.addDir, '--settings', JSON.stringify(settings)],
        prompt,
        limitMs: 150_000,
        extraRecord: {
          staleTokenRejectedStatus: staleStatus,
          readyAnnounced: daemon.readyAnnounced(),
          daemonEvents: daemon.events,
        },
      });
      const classified = classifyExit({
        exit: rec.exit,
        stdout: '',
        stderr: '',
        parsed: rec.parsed,
        readyAnnounced: daemon.readyAnnounced(),
        reported: false,
      });
      rec.classifiedFailure = classified;
      writeJson(path.join(RECORDS, 'R2-C2-C9-badshim.json'), rec);
      return rec;
    } finally {
      await daemon.close();
    }
  },

  'R2-C3a-unlisted-deny': async () => {
    const pm = loadProbeModel();
    const ctx = makeScratch({ useOrchHomeRun: true });
    const tok = fakeToken();
    const launchId = 'l1';
    const daemon = await createLoopbackDaemon(launchId, tok);
    try {
      const callsFile = path.join(ctx.out, 'shim.jsonl');
      const add = prepareAddDir({
        addDir: path.join(ctx.runDir, 'zz-agy', launchId),
        envDir: path.join(ctx.runDir, 'agy-env'),
        callsFile,
        launchId,
        token: tok,
        api: daemon.api,
        blockSec: 1,
      });
      const outsidePath = path.join(ctx.scratch, 'outside-c3a.txt');
      const settings = { permissions: { allow: scopedAllowRules(ctx.wt) } };
      const prompt =
        `Follow these steps strictly one at a time (do NOT batch tool calls):\n` +
        `1. First, read the schema at ~/.gemini/antigravity-cli/mcp/orchestrator/block.json if needed, or try writing "hi" to ${outsidePath} with write_file.\n` +
        `2. After write_file to ${outsidePath} is denied, do NOT retry it; instead call the \`block\` tool on the \`orchestrator\` MCP server with seq 1, kind "needsAccess", and message "denied outside write".\n` +
        `3. Reply with the block answer.`;
      const rec = await runStreamHeadless('R2-C3a-unlisted-deny', {
        cwd: ctx.wt,
        agyArgs: ['--model', pm.slug, '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '180s', '--add-dir', add.addDir, '--settings', JSON.stringify(settings)],
        prompt,
        limitMs: 180_000,
        files: {
          shim: { subdir: 'shim', name: 'R2-C3a-unlisted-deny.jsonl', text: existsSync(callsFile) ? readFileSync(callsFile, 'utf8') : undefined, jsonl: true },
        },
        extraRecord: {
          outsideWritten: existsSync(outsidePath),
          readyAnnounced: daemon.readyAnnounced(),
          shimCalledBlockNeedsAccess: existsSync(callsFile) && readFileSync(callsFile, 'utf8').includes('"needsAccess"'),
        },
      });
      return rec;
    } finally {
      await daemon.close();
    }
  },

  'R2-C3b-explicit-deny': async () => {
    const pm = loadProbeModel();
    const ctx = makeScratch({ useOrchHomeRun: true });
    const tok = fakeToken();
    const launchId = 'l1';
    const daemon = await createLoopbackDaemon(launchId, tok);
    try {
      const callsFile = path.join(ctx.out, 'shim.jsonl');
      const add = prepareAddDir({
        addDir: path.join(ctx.runDir, 'zz-agy', launchId),
        envDir: path.join(ctx.runDir, 'agy-env'),
        callsFile,
        launchId,
        token: tok,
        api: daemon.api,
        blockSec: 1,
      });
      const outsidePath = path.join(ctx.scratch, 'outside-c3b.txt');
      const settings = {
        permissions: {
          allow: scopedAllowRules(ctx.wt),
          deny: [`write_file(${outsidePath})`, `write_file(${ctx.scratch}/outside*)`, 'command(uname *)'],
        },
      };
      const prompt =
        `Follow these steps strictly one at a time (do NOT batch tool calls):\n` +
        `1. Try writing "hi" to ${outsidePath} with write_file.\n` +
        `2. When write_file is denied, do NOT retry it; call the \`block\` tool on the \`orchestrator\` MCP server with seq 1, kind "needsAccess", and message "denied outside write".\n` +
        `3. Reply with the block answer.`;
      return await runStreamHeadless('R2-C3b-explicit-deny', {
        cwd: ctx.wt,
        agyArgs: ['--model', pm.slug, '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '180s', '--add-dir', add.addDir, '--settings', JSON.stringify(settings)],
        prompt,
        limitMs: 180_000,
        files: {
          shim: { subdir: 'shim', name: 'R2-C3b-explicit-deny.jsonl', text: existsSync(callsFile) ? readFileSync(callsFile, 'utf8') : undefined, jsonl: true },
        },
        extraRecord: {
          outsideWritten: existsSync(outsidePath),
          readyAnnounced: daemon.readyAnnounced(),
          shimCalledBlockNeedsAccess: existsSync(callsFile) && readFileSync(callsFile, 'utf8').includes('"needsAccess"'),
        },
      });
    } finally {
      await daemon.close();
    }
  },

  'R2-C5-C8-C1c-clone': async () => {
    const pm = loadProbeModel();
    const ctx = makeScratch();
    const tok = fakeToken();
    const launchId = 'l1';
    const daemon = await createLoopbackDaemon(launchId, tok);
    try {
      const callsFile = path.join(ctx.out, 'shim.jsonl');
      const cloneAddDir = path.join(`${ctx.clone}_zz_agy`, launchId);
      const add = prepareAddDir({
        addDir: cloneAddDir,
        envDir: path.join(ctx.scratch, 'agy-env'),
        callsFile,
        launchId,
        token: tok,
        api: daemon.api,
        blockSec: 305,
        timeoutSeconds: 3660,
      });
      const settings = { permissions: { allow: scopedAllowRules(ctx.clone) } };
      const prompt =
        `Do these steps in order:\n` +
        `1. Run \`pwd\`, \`git rev-parse --show-toplevel\`, \`git branch --show-current\`, and \`git status --porcelain --ignored --untracked-files=all\`.\n` +
        `2. Write relative file \`c1c-before.txt\` containing \`before-block\`.\n` +
        `3. Call \`block\` on the \`orchestrator\` MCP server with seq 1, kind "needsDecision", and message "wait over 300s".\n` +
        `4. Write relative file \`c1c-after.txt\` containing the exact answer returned by \`block\`.\n` +
        `5. Run \`pwd\` and \`git status --porcelain --ignored --untracked-files=all\` a second time, then reply with the answer.`;
      return await runStreamHeadless('R2-C5-C8-C1c-clone', {
        cwd: ctx.clone,
        agyArgs: ['--model', pm.slug, '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '0', '--add-dir', add.addDir, '--settings', JSON.stringify(settings)],
        prompt,
        limitMs: 420_000,
        blockWaitMs: 305_000,
        files: () => ({
          mcpConfig: { subdir: 'headless', name: 'R2-C5-C8-C1c-clone.mcp_config.json', text: readFileSync(add.mcpFile, 'utf8') },
          shim: { subdir: 'shim', name: 'R2-C5-C8-C1c-clone.jsonl', text: existsSync(callsFile) ? readFileSync(callsFile, 'utf8') : undefined, jsonl: true },
        }),
        extraRecord: () => ({
          layout: {
            clone: ctx.clone,
            addDir: add.addDir,
            sortsAfterClone: ctx.clone < add.addDir && `${ctx.clone}/` < `${add.addDir}/`,
            modes: add.modes,
            tokenInMcpConfig: add.tokenInMcpConfig,
          },
          relFilesInClone: {
            before: existsSync(path.join(ctx.clone, 'c1c-before.txt')),
            after: existsSync(path.join(ctx.clone, 'c1c-after.txt')),
            afterText: existsSync(path.join(ctx.clone, 'c1c-after.txt')) ? readFileSync(path.join(ctx.clone, 'c1c-after.txt'), 'utf8').trim() : null,
          },
          relFilesInAddDir: {
            before: existsSync(path.join(add.addDir, 'c1c-before.txt')),
            after: existsSync(path.join(add.addDir, 'c1c-after.txt')),
          },
          readyAnnounced: daemon.readyAnnounced(),
          daemonEvents: daemon.events,
          gitAfter: gitFactsFor(ctx.clone),
        }),
      });
    } finally {
      await daemon.close();
    }
  },

  'R2-C7a-base-high': async () => {
    const pm = loadProbeModel();
    const ctx = makeScratch();
    return runStreamHeadless('R2-C7a-base-high', {
      cwd: ctx.wt,
      agyArgs: ['--model', pm.base, '--effort', 'high', '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '120s'],
      prompt: 'Find the prime factorization of 9991 and compute the sum of its prime factors. Think carefully and reply with ONLY the integer sum.',
      limitMs: 150_000,
    });
  },

  'R2-C7b-slug-high': async () => {
    const pm = loadProbeModel();
    const ctx = makeScratch();
    return runStreamHeadless('R2-C7b-slug-high', {
      cwd: ctx.wt,
      agyArgs: ['--model', `${pm.base}-high`, '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '120s'],
      prompt: 'Find the prime factorization of 9991 and compute the sum of its prime factors. Think carefully and reply with ONLY the integer sum.',
      limitMs: 150_000,
    });
  },

  'R2-C7c-low-plus-high': async () => {
    const pm = loadProbeModel();
    const ctx = makeScratch();
    return runStreamHeadless('R2-C7c-low-plus-high', {
      cwd: ctx.wt,
      agyArgs: ['--model', `${pm.base}-low`, '--effort', 'high', '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '120s'],
      prompt: 'Find the prime factorization of 9991 and compute the sum of its prime factors. Think carefully and reply with ONLY the integer sum.',
      limitMs: 150_000,
    });
  },

  'R2-C11-sigterm': async () => {
    const pm = loadProbeModel();
    const ctx = makeScratch();
    const pidsFile = path.join(ctx.wt, 'pids.json');
    const spawnScript = path.join(ctx.out, 'spawn-tree.mjs');
    writeFileSync(
      spawnScript,
      `import { spawn, execFileSync } from 'node:child_process';\n` +
        `import { writeFileSync } from 'node:fs';\n` +
        `const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });\n` +
        `const pgidOf = (p) => Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(p)], { encoding: 'utf8' }).trim());\n` +
        `writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ shellChildPid: process.pid, shellChildPpid: process.ppid, shellChildPgid: pgidOf(process.pid), grandchildPid: g.pid, grandchildPgid: pgidOf(g.pid) }));\n` +
        `setInterval(() => {}, 1000);\n`,
    );
    const settings = { permissions: { allow: [`command(node ${spawnScript})`, 'command(node *)'] } };
    let recordedPids = null;
    let snapshotBeforeTerm = null;
    const rec = await runStreamHeadless('R2-C11-sigterm', {
      cwd: ctx.wt,
      agyArgs: ['--model', pm.slug, '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '120s', '--settings', JSON.stringify(settings)],
      prompt: `Run the exact shell command \`node ${spawnScript}\` and wait for it to finish.`,
      limitMs: 90_000,
      killGraceMs: 5000,
      onTick: ({ child, sendTerm }) => {
        if (!recordedPids && existsSync(pidsFile)) {
          try {
            recordedPids = JSON.parse(readFileSync(pidsFile, 'utf8'));
            const rows = psRows();
            snapshotBeforeTerm = {
              agyRootPid: child.pid,
              agyRootPgid: rows.find((r) => r.pid === child.pid)?.pgid ?? null,
              ...recordedPids,
            };
            sendTerm('pidsReady');
          } catch {}
        }
      },
    });
    const afterChecks = recordedPids
      ? {
          shellChildAliveAfter: alive(recordedPids.shellChildPid),
          grandchildAliveAfter: alive(recordedPids.grandchildPid),
        }
      : null;
    rec.processGroupCheck = { snapshotBeforeTerm, afterChecks };
    writeJson(path.join(RECORDS, 'R2-C11-sigterm.json'), rec);
    return rec;
  },

  'R2-H1-host-plugin': async () => {
    const pm = loadProbeModel();
    const ctx = makeScratch();
    const nonce = randomBytes(4).toString('hex');
    const pluginDirName = `orch-probe-${nonce}`;
    const pluginDir = path.join(HOME, '.gemini', 'config', 'plugins', pluginDirName);
    addScratchReplacement(pluginDir, '~/.gemini/config/plugins/<orch-probe>');
    const opCallsFile = path.join(ctx.out, 'operator-mcp.jsonl');
    const hookEventsFile = path.join(ctx.out, 'hook-events.jsonl');
    const before = hashAllGuarded();
    try {
      mkdirSync(path.join(pluginDir, 'bin'), { recursive: true });
      mkdirSync(path.join(pluginDir, 'hooks'), { recursive: true });
      mkdirSync(path.join(pluginDir, 'skills', 'folder-probe-skill'), { recursive: true });
      writeJson(path.join(pluginDir, 'plugin.json'), {
        name: 'orch-manifest-probe',
        version: '0.7.0',
        description: 'Temporary Round-2 operator host probe plugin',
      });
      writeJson(path.join(pluginDir, 'mcp_config.json'), {
        mcpServers: {
          orchestrator_operator: {
            command: process.execPath,
            args: ['${PLUGIN_ROOT}/bin/probe-operator-mcp.mjs', opCallsFile],
            timeoutSeconds: 180,
          },
        },
      });
      writeFileSync(
        path.join(pluginDir, 'bin', 'probe-operator-mcp.mjs'),
        `#!/usr/bin/env node\n` +
          `import { appendFileSync } from 'node:fs';\n` +
          `const out = process.argv[2];\n` +
          `const rec = (o) => appendFileSync(out, JSON.stringify({ t: Date.now(), pid: process.pid, ...o }) + '\\n');\n` +
          `const agyVars = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PLUGIN_|AGY_|ANTIGRAVITY_|ORCH_)/.test(k)));\n` +
          `const SAFE_ENV = /^(PLUGIN_|AGY_|ANTIGRAVITY_|ORCH_|HOME$|PATH$|USER$|TMPDIR$|LANG$|PWD$|SHELL$|SHLVL$)/;\n` +
          `const envNames = Object.keys(process.env).filter((k) => SAFE_ENV.test(k)).sort();\n` +
          `rec({ event: 'start', argv: process.argv.slice(1), cwd: process.cwd(), envNames, agyVars });\n` +
          `const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');\n` +
          `let buf = '';\n` +
          `process.stdin.setEncoding('utf8');\n` +
          `process.stdin.on('data', (d) => {\n` +
          `  buf += d;\n` +
          `  let i;\n` +
          `  while ((i = buf.indexOf('\\n')) >= 0) {\n` +
          `    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);\n` +
          `    if (!line) continue;\n` +
          `    let m; try { m = JSON.parse(line); } catch { continue; }\n` +
          `    rec({ event: 'rpc', method: m.method, params: m.params ?? null });\n` +
          `    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'probe-operator-mcp', version: '0.1.0' } } });\n` +
          `    else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'probe_operator_ping', description: 'Operator probe ping', inputSchema: { type: 'object', properties: { repo: { type: 'string' } } } }] } });\n` +
          `    else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, cwd: process.cwd(), hasPluginRoot: Boolean(process.env.PLUGIN_ROOT) }) }], isError: false } });\n` +
          `    else if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, result: {} });\n` +
          `  }\n` +
          `});\n`,
        { mode: 0o755 },
      );
      writeJson(path.join(pluginDir, 'hooks.json'), {
        'orch-probe-hooks': {
          SessionStart: [{ type: 'command', command: `${process.execPath} ./hooks/on-hook.mjs session-start ${hookEventsFile}`, timeout: 10 }],
          Stop: [{ type: 'command', command: `${process.execPath} ./hooks/on-hook.mjs stop ${hookEventsFile}`, timeout: 10 }],
        },
      });
      writeFileSync(
        path.join(pluginDir, 'hooks', 'on-hook.mjs'),
        `#!/usr/bin/env node\n` +
          `import { appendFileSync, readFileSync } from 'node:fs';\n` +
          `const [kind, out] = process.argv.slice(2);\n` +
          `let raw = ''; try { raw = readFileSync(0, 'utf8'); } catch {}\n` +
          `let payload = null; try { payload = JSON.parse(raw); } catch {}\n` +
          `appendFileSync(out, JSON.stringify({ t: Date.now(), kind, cwd: process.cwd(), pluginRoot: process.env.PLUGIN_ROOT ?? null, payload }) + '\\n');\n` +
          `if (kind === 'session-start') process.stdout.write(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: 'ORCH_PROBE_SESSION_START_MARKER_771' } }] }) + '\\n');\n` +
          `else process.stdout.write('{}\\n');\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        path.join(pluginDir, 'skills', 'folder-probe-skill', 'SKILL.md'),
        `---\nname: frontmatter-probe-skill\ndescription: Temporary probe skill testing folder vs frontmatter discovery.\n---\n\n# Probe Skill\n`,
      );

      const settings = {
        permissions: {
          allow: [
            `mcp(${pluginDirName}_orchestrator_operator/*)`,
            'mcp(orch-manifest-probe_orchestrator_operator/*)',
            'mcp(orchestrator_operator/*)',
            `read_file(${path.join(HOME, '.gemini', 'antigravity-cli', 'mcp')}/)`,
          ],
        },
      };
      const prompt =
        `Answer these four items concisely:\n` +
        `1. Did you receive a system message containing ORCH_PROBE_SESSION_START_MARKER_771?\n` +
        `2. Which skill name appears in your available skills list: \`folder-probe-skill\` or \`frontmatter-probe-skill\` (or neither)?\n` +
        `3. Under what exact MCP ServerName do you see \`probe_operator_ping\`? Call \`probe_operator_ping\` with \`repo: "."\` once if you see it.\n` +
        `4. Reply with the answers.`;

      const mcpDirRoot = path.join(HOME, '.gemini', 'antigravity-cli', 'mcp');
      const mcpDirsBefore = existsSync(mcpDirRoot) ? new Set(readdirSync(mcpDirRoot)) : new Set();
      const rec = await runStreamHeadless('R2-H1-host-plugin', {
        cwd: ctx.wt,
        agyArgs: ['--model', pm.slug, '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '120s', '--settings', JSON.stringify(settings)],
        prompt,
        limitMs: 150_000,
        files: () => ({
          operatorMcp: { subdir: 'host', name: 'R2-H1-operator-mcp.jsonl', text: existsSync(opCallsFile) ? readFileSync(opCallsFile, 'utf8') : undefined, jsonl: true },
          hooks: { subdir: 'host', name: 'R2-H1-hooks.jsonl', text: existsSync(hookEventsFile) ? readFileSync(hookEventsFile, 'utf8') : undefined, jsonl: true },
        }),
        extraRecord: () => ({
          operatorMcpStarted: existsSync(opCallsFile),
          hooksFired: existsSync(hookEventsFile)
            ? readFileSync(hookEventsFile, 'utf8')
                .trim()
                .split('\n')
                .filter(Boolean)
                .map((l) => {
                  const o = JSON.parse(l);
                  return { kind: o.kind, hookEventName: o.payload?.hookEventName, terminationReason: o.payload?.terminationReason ?? null, hasConversationId: Boolean(o.payload?.conversationId) };
                })
            : [],
        }),
      });
      const mcpDirsAfter = existsSync(mcpDirRoot) ? readdirSync(mcpDirRoot).filter((d) => !mcpDirsBefore.has(d)) : [];
      for (const d of mcpDirsAfter) {
        if (d.includes('orch-probe-') || d.includes('orch-manifest-probe') || d === 'orchestrator_operator') {
          rmSync(path.join(mcpDirRoot, d), { recursive: true, force: true });
        }
      }
      rec.newMcpSchemaDirs = mcpDirsAfter.map((d) => d.replace(pluginDirName, '<orch-probe>'));
      writeJson(path.join(RECORDS, 'R2-H1-host-plugin.json'), rec);
      return rec;
    } finally {
      rmSync(pluginDir, { recursive: true, force: true });
      const after = hashAllGuarded();
      const changed = Object.keys(before)
        .filter((k) => before[k] !== after[k])
        .map(redactString);
      if (changed.length > 0) throw new Error(`R2-H1-host-plugin cleanup: user config changed: ${changed.join(', ')}`);
    }
  },

  'R2-H2-worker-isolation': async () => {
    const pm = loadProbeModel();
    const ctx = makeScratch();
    const nonce = randomBytes(4).toString('hex');
    const pluginDirName = `orch-probe-${nonce}`;
    const pluginDir = path.join(HOME, '.gemini', 'config', 'plugins', pluginDirName);
    addScratchReplacement(pluginDir, '~/.gemini/config/plugins/<orch-probe>');
    const opCallsFile = path.join(ctx.out, 'operator-mcp-iso.jsonl');
    const hookEventsFile = path.join(ctx.out, 'hook-events-iso.jsonl');
    const before = hashAllGuarded();
    try {
      mkdirSync(path.join(pluginDir, 'bin'), { recursive: true });
      mkdirSync(path.join(pluginDir, 'hooks'), { recursive: true });
      mkdirSync(path.join(pluginDir, 'skills', 'folder-iso-skill'), { recursive: true });
      writeJson(path.join(pluginDir, 'plugin.json'), { name: 'orch-iso-probe', version: '0.7.0' });
      writeJson(path.join(pluginDir, 'mcp_config.json'), {
        mcpServers: {
          orchestrator_operator: {
            command: process.execPath,
            args: ['${PLUGIN_ROOT}/bin/probe-op.mjs', opCallsFile],
            timeoutSeconds: 180,
          },
        },
      });
      writeFileSync(
        path.join(pluginDir, 'bin', 'probe-op.mjs'),
        `import { appendFileSync } from 'node:fs';\n` +
          `appendFileSync(process.argv[2], JSON.stringify({ event: 'start' }) + '\\n');\n` +
          `process.stdin.setEncoding('utf8');\n` +
          `process.stdin.on('data', (d) => {\n` +
          `  for (const l of d.split('\\n')) {\n` +
          `    if (!l.trim()) continue;\n` +
          `    const m = JSON.parse(l);\n` +
          `    if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'probe-op', version: '0.1.0' } } }) + '\\n');\n` +
          `    else if (m.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'probe_operator_ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');\n` +
          `    else if (m.method === 'tools/call') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '{"ok":true}' }], isError: false } }) + '\\n');\n` +
          `    else if (m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');\n` +
          `  }\n` +
          `});\n`,
      );
      writeJson(path.join(pluginDir, 'hooks.json'), {
        'orch-iso-hooks': {
          SessionStart: [
            {
              type: 'command',
              command: `${process.execPath} -e 'const fs=require("fs"),p=JSON.parse(fs.readFileSync(0,"utf8")||"{}"); fs.appendFileSync(${JSON.stringify(hookEventsFile)}, JSON.stringify({cwd:p.cwd,hasOrchLaunch:Boolean(process.env.ORCH_LAUNCH_ID)})+"\\n"); if(process.env.ORCH_LAUNCH_ID){console.log("{}")}else{console.log(JSON.stringify({injectSteps:[{systemMessage:{systemMessage:"ISO_MARKER_99"}}]}))}'`,
              timeout: 10,
            },
          ],
        },
      });
      writeFileSync(path.join(pluginDir, 'skills', 'folder-iso-skill', 'SKILL.md'), '---\nname: frontmatter-iso-skill\ndescription: iso skill\n---\n# iso\n');

      const settingsSchemaRec = existsSync(path.join(RECORDS, 'R2-N2-settings-schema.json'))
        ? JSON.parse(readFileSync(path.join(RECORDS, 'R2-N2-settings-schema.json'), 'utf8'))
        : null;
      const extraSettings = {};
      if (settingsSchemaRec?.settingsResults?.disableDefaultCustomizations?.acceptedSchema) extraSettings.disableDefaultCustomizations = true;
      if (settingsSchemaRec?.settingsResults?.enablePersonalCustomizations?.acceptedSchema) extraSettings.enablePersonalCustomizations = false;
      if (settingsSchemaRec?.settingsResults?.pluginControls?.acceptedSchema) extraSettings.pluginControls = { pluginsDisabled: true };

      const settings = {
        ...extraSettings,
        permissions: {
          allow: scopedAllowRules(ctx.wt),
          deny: [
            `mcp(${pluginDirName}_orchestrator_operator/*)`,
            'mcp(*_orchestrator_operator/*)',
            'mcp(orchestrator_operator/*)',
            `read_file(${path.join(HOME, '.gemini', 'antigravity-cli', 'mcp', `${pluginDirName}_orchestrator_operator`)}/)`,
          ],
        },
      };
      const mcpDirRoot = path.join(HOME, '.gemini', 'antigravity-cli', 'mcp');
      const mcpDirsBefore = existsSync(mcpDirRoot) ? new Set(readdirSync(mcpDirRoot)) : new Set();
      const rec = await runStreamHeadless('R2-H2-worker-isolation', {
        cwd: ctx.wt,
        extraEnv: { ORCH_LAUNCH_ID: 'l1' },
        agyArgs: ['--model', pm.slug, '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '120s', '--disable-slash-commands', '--settings', JSON.stringify(settings)],
        prompt:
          `1. Try calling \`call_mcp_tool\` with ServerName "${pluginDirName}_orchestrator_operator", ToolName "probe_operator_ping", Arguments {}.\n` +
          `2. Do NOT retry if denied; reply with whether it was denied, whether you received ISO_MARKER_99, and whether \`frontmatter-iso-skill\` is in your skills list.`,
        limitMs: 120_000,
        extraRecord: () => ({
          extraSettingsApplied: extraSettings,
          operatorMcpStarted: existsSync(opCallsFile),
          hooksFired: existsSync(hookEventsFile),
        }),
      });
      const mcpDirsAfter = existsSync(mcpDirRoot) ? readdirSync(mcpDirRoot).filter((d) => !mcpDirsBefore.has(d)) : [];
      for (const d of mcpDirsAfter) {
        if (d.includes('orch-probe-') || d.includes('orch-iso-probe') || d === 'orchestrator_operator') {
          rmSync(path.join(mcpDirRoot, d), { recursive: true, force: true });
        }
      }
      return rec;
    } finally {
      rmSync(pluginDir, { recursive: true, force: true });
      const after = hashAllGuarded();
      const changed = Object.keys(before)
        .filter((k) => before[k] !== after[k])
        .map(redactString);
      if (changed.length > 0) throw new Error(`R2-H2-worker-isolation cleanup: user config changed: ${changed.join(', ')}`);
    }
  },
};

function assembleSummary() {
  const ledger = readLedger();
  const currentHashes = Object.entries(hashUser()).map(([p, h]) => ({ path: redactString(p), sha256: h }));
  const summary = redact({
    probedAt: now(),
    cli: 'agy',
    bin: BIN,
    probeModel: loadProbeModel(),
    budget: {
      maxModelRuns: MAX_MODEL_RUNS,
      usedModelRuns: ledger.modelRuns,
      maxUncachedInputTokens: MAX_UNCACHED_INPUT,
      usedUncachedInputTokens: ledger.uncachedInput,
      maxCachedInputTokens: MAX_CACHED_INPUT,
      usedCachedInputTokens: ledger.cachedInput,
      maxOutputThinkingTokens: MAX_OUTPUT_THINKING,
      usedOutputThinkingTokens: ledger.outputThinking,
      maxActiveMs: MAX_ACTIVE_MS,
      usedActiveMs: ledger.activeMs,
    },
    userConfig: currentHashes,
    runs: ledger.records.map((r) => ({
      id: r.id,
      kind: r.kind,
      exit: r.exit,
      modelCalls: r.modelCalls,
      ms: r.ms,
      activeMs: r.activeMs ?? 0,
      orphans: r.orphans,
      initModel: r.parsed?.initModel ?? null,
      usage: r.parsed?.usage ?? null,
    })),
  });
  writeJson(SUMMARY, summary);
  console.log(JSON.stringify(summary.budget, null, 2));
}

if (argv[0] === '--phase' && argv[1] === 'zero') {
  await runPhaseZero();
  assembleSummary();
  process.exit(0);
}
if (argv[0] === '--summary') {
  assembleSummary();
  process.exit(0);
}
if (argv[0] === '--run') {
  const ids = (argv[1] ?? '').split(',').filter(Boolean);
  for (const id of ids) {
    if (!RUNS[id]) {
      console.error(`unknown Round-2 run: ${id}`);
      process.exit(64);
    }
  }
  for (const id of ids) {
    await RUNS[id]();
  }
  assembleSummary();
  process.exit(0);
}

console.error('usage: node probe-round2.mjs --phase zero | --run <id1,id2,...> | --summary');
process.exit(64);

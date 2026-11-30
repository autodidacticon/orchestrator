/**
 * provider-profile-equivalence task 4.1: the Codex/OpenCode local work loop (hosts/codex/bin/work.mjs) speaks the
 * negotiation protocol to a scripted fake daemon, so every request body, header and timing is observable:
 * - it sends the configured execution profile to POST /v1/claims/preview (with the worker token, no claim key) and to
 *   the negotiated claim, with one claim key per worker that every repeat presents again;
 * - it repeats a 202 with the identical body after retryAfterMs, doubling, and gives up on a pending binding after
 *   --bind-wait-ms, previewing again with the same key;
 * - it stops on the preview's worker-specific verdict, not on status workByKind;
 * - it prints one WARNING line for the translated binding, before the agent runs, and never prints the claim key.
 * Pure helpers (claimPlan, bindBackoffMs, bindDeadline, translationWarning, loadExecutionProfile) are checked too.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { tsxLoader } from '../../slice/harness.js';
// @ts-expect-error a plain .mjs host script without type declarations
import { authHeaders, BIND_BACKOFF_CAP_MS, bindBackoffMs, bindDeadline, claimPlan, loadExecutionProfile, newClaimKey, parseWorkArgs, translationWarning } from '../../../hosts/codex/bin/work.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const workMjs = path.resolve(here, '../../../hosts/codex/bin/work.mjs');

const ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const PROFILE = { protocol: 1, runner: 'codex', inventory: [{ runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effortControl: { kind: 'levels', levels: ALL } }] };
const WORKER = 'worker-token-0123456789abcdef';
const OPERATOR = 'operator-token-0123456789abcdef';

const BINDING = {
  state: 'bound',
  bindingId: 'pb-1',
  outcome: 'translated',
  source: { runner: 'claude-code', author: 'anthropic', model: 'claude-opus-5-5', effort: 'medium', role: 'complex', requested: {} },
  target: { runner: 'codex', author: 'openai', model: 'gpt-6.2-astra', effort: 'medium', effortControl: 'controlled', effortAction: 'preserve', commitPolicy: 'daemon' },
  ruleId: 'coding-v1.complex.codex',
  warning: {
    id: 'pw-6aaa660f5e2d38d0',
    ruleId: 'coding-v1.complex.codex',
    effortLoss: null,
    message: 'profile translated from claude-code/claude-opus-5-5/medium to codex/gpt-6.2-astra/medium under coding-v1 rule coding-v1.complex.codex; roles are routing policy, not measured equivalence',
  },
};

interface Req {
  at: number;
  method: string;
  url: string;
  auth: string | undefined;
  body: Record<string, unknown>;
}

interface Script {
  /** The claim answers in order; the last one repeats. */
  claims: Array<(r: Req) => { status: number; body: unknown }>;
  /** The preview verdict for each preview in order; the last one repeats. */
  verdicts: string[];
}

let server: Server | undefined;
let child: ChildProcess | undefined;
let dir: string | undefined;
afterEach(async () => {
  child?.kill('SIGKILL');
  child = undefined;
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** A fake daemon: records every request and answers from the script. */
async function fakeDaemon(script: Script, worktree: string): Promise<{ url: string; reqs: Req[] }> {
  const reqs: Req[] = [];
  let claimNo = 0;
  let previewNo = 0;
  let submitted = false;
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (d: Buffer) => (raw += d.toString()));
    req.on('end', () => {
      const r: Req = { at: Date.now(), method: req.method!, url: req.url!, auth: req.headers.authorization, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
      reqs.push(r);
      const p = r.url.split('?')[0]!;
      if (p === '/v1/claims/preview') {
        const verdict = script.verdicts[Math.min(previewNo++, script.verdicts.length - 1)]!;
        const claimable = verdict === 'claim';
        return send(res, 200, {
          ok: true,
          preview: true,
          graphRev: 'g-1',
          policyDigest: 'sha256:p1',
          negotiation: { requested: true, available: true },
          claimWith: 'negotiated',
          exactRunner: ['codex'],
          verdict,
          counts: { claimable: claimable ? 1 : 0, preparing: 0, working: 0 },
          eligible: claimable ? [{ taskId: 'T1', launchId: 'L1', claim: 'negotiated', outcome: 'translated', warning: BINDING.warning, effective: BINDING.target }] : [],
          incompatible: [],
          reserved: [],
        });
      }
      if (p === '/v1/claims') {
        const answer = script.claims[Math.min(claimNo++, script.claims.length - 1)]!(r);
        if (answer.status === 200) submitted = true;
        return send(res, answer.status, answer.body);
      }
      if (p === '/v1/status') {
        // workByKind says nothing is there for codex: a loop reading it would stop at once. byStatus carries every list,
        // as a real daemon's status does (GH-244: the loop reads ownership only from a usable body).
        const byStatus = { unstarted: [], running: [], waiting: [], submitted: submitted ? ['T1'] : [], done: [], failed: [], blocked: [], cancelled: [] };
        return send(res, 200, { latestSeq: 7, workByKind: { codex: { verdict: 'finished' } }, byStatus, workers: [] });
      }
      if (p === '/v1/events') return setTimeout(() => send(res, 200, { events: [] }), 50);
      if (/^\/v1\/launches\/[^/]+\/(release|usage)$/.test(p)) return send(res, 200, { ok: true, outcome: 'released' });
      send(res, 404, { error: 'no route' });
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  void worktree;
  return { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, reqs };
}

/** A worktree whose `agent.sh` stands in for codex: it prints a turn start, keeps its prompt and model, and exits. */
function workspace(): { worktree: string; profileFile: string } {
  dir = mkdtempSync(path.join(tmpdir(), 'ppe-4-1-'));
  const worktree = path.join(dir, 'wt');
  mkdirSync(path.join(worktree, '.orchestrator'), { recursive: true });
  writeFileSync(path.join(worktree, '.orchestrator', 'brief.md'), '# the brief\n');
  writeFileSync(path.join(worktree, 'agent.sh'), `printf '%s\\n' '{"type":"turn.started"}'\ncat > "$(dirname "$0")/seen-prompt.md"\nprintf '%s' "$1" > "$(dirname "$0")/seen-model"\n`);
  const profileFile = path.join(dir, 'profile.json');
  writeFileSync(profileFile, JSON.stringify(PROFILE));
  return { worktree, profileFile };
}

function bound(worktree: string) {
  return (): { status: number; body: unknown } => ({
    status: 200,
    body: {
      ok: true,
      repeated: true,
      launchId: 'L1',
      taskId: 'T1',
      token: 'launch-token-abcdef0123456789',
      worktree,
      briefPath: path.join(worktree, '.orchestrator', 'brief.md'),
      runner: 'codex',
      commitPolicy: 'daemon',
      model: 'gpt-6.2-astra',
      effort: 'medium',
      codex: { settings: { command: `sh {worktree}/agent.sh {model} < {brief}` }, env: {}, maxWaitMs: 1000 },
      binding: BINDING,
    },
  });
}

const pending = (retryAfterMs: number, expiresIn = 600_000) => (): { status: number; body: unknown } => ({
  status: 202,
  body: { ok: true, pending: true, launchId: 'L1', taskId: 'T1', workerId: 'cx-1', bindingId: 'pb-1', expiresAt: Date.now() + expiresIn, retryAfterMs, binding: { ...BINDING, state: 'pending' } },
});

function run(url: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  child = spawn(process.execPath, ['--import', tsxLoader, workMjs, '--url', url, '--poll-ms', '200', '--run-tag', 'cx', '--idle-exit-ms', '60000', ...args], {
    env: { ...process.env, ORCH_WORKER_TOKEN: WORKER, ORCH_OPERATOR_TOKEN: OPERATOR, ORCH_EXECUTION_PROFILE: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', (d: Buffer) => (stdout += d.toString()));
  child.stderr!.on('data', (d: Buffer) => (stderr += d.toString()));
  const c = child;
  return new Promise((resolve) => c.on('close', (code) => resolve({ code, stdout, stderr })));
}

describe('task 4.1: the local loop against a scripted daemon', () => {
  it('previews with the profile, claims with one key, backs off on 202, warns once before the agent, and stops on the worker verdict', async () => {
    const { worktree, profileFile } = workspace();
    const d = await fakeDaemon({ claims: [pending(60), pending(60), pending(60), bound(worktree)], verdicts: ['claim', 'finished'] }, worktree);
    const out = await run(d.url, ['--execution-profile', profileFile]);
    expect(out.code, out.stderr).toBe(0);

    const previews = d.reqs.filter((r) => r.url === '/v1/claims/preview');
    const claims = d.reqs.filter((r) => r.url === '/v1/claims');
    // The preview: the worker route's token, the configured profile verbatim, never a claim key.
    expect(previews.length).toBe(2);
    for (const p of previews) {
      expect(p.auth).toBe(`Bearer ${WORKER}`);
      expect(p.body).toEqual({ workerId: 'cx-1', access: 'local', runner: 'codex', executionProfile: PROFILE });
    }
    // The negotiated claim: the profile, a claim key, and the preview's revisions; three 202s then the 200, all identical.
    expect(claims.length).toBe(4);
    const key = claims[0]!.body['claimKey'] as string;
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    for (const c of claims) {
      expect(c.auth).toBe(`Bearer ${WORKER}`);
      expect(c.body).toEqual({ workerId: 'cx-1', access: 'local', runner: 'codex', executionProfile: PROFILE, claimKey: key, graphRev: 'g-1', policyDigest: 'sha256:p1' });
    }
    // Bounded backoff: retryAfterMs, then doubled (60, 120, 240), so the repeats are spaced and none is immediate.
    const gaps = claims.slice(1).map((c, i) => c.at - claims[i]!.at);
    expect(gaps[0]).toBeGreaterThanOrEqual(55);
    expect(gaps[1]).toBeGreaterThanOrEqual(115);
    expect(gaps[2]).toBeGreaterThanOrEqual(235);
    // Status is read with the worker token when the loop has one (GH-244: a stale operator token must not hide the
    // loop's own launch); it never decides the stop.
    expect(d.reqs.filter((r) => r.url === '/v1/status').every((r) => r.auth === `Bearer ${WORKER}`)).toBe(true);

    // One warning, before the agent starts, naming the warning id, the rule, and both profiles.
    const lines = out.stderr.split('\n');
    const warnings = lines.filter((l) => l.includes('WARNING profile translated'));
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('cx-1: T1 WARNING profile translated (warning pw-6aaa660f5e2d38d0, rule coding-v1.complex.codex): requested claude-code/claude-opus-5-5/medium, executing codex/gpt-6.2-astra/medium');
    const warnAt = lines.findIndex((l) => l.includes('WARNING profile translated'));
    const execAt = lines.findIndex((l) => l.includes('codex exec -m gpt-6.2-astra'));
    expect(execAt).toBeGreaterThan(warnAt);
    // The agent ran the returned target profile with the brief behind the preamble.
    expect(readFileSync(path.join(worktree, 'seen-model'), 'utf8')).toBe('gpt-6.2-astra');
    const prompt = readFileSync(path.join(worktree, 'seen-prompt.md'), 'utf8');
    expect(prompt.endsWith('# the brief\n')).toBe(true);
    // The stop came from this worker's preview verdict.
    expect(out.stderr).toMatch(/cx-1: stops: the run is finished \(this worker's preview verdict\)/);
    // The claim key reaches the daemon only: not the log, not the prompt, not the result.
    expect(out.stderr).not.toContain(key);
    expect(out.stdout).not.toContain(key);
    expect(prompt).not.toContain(key);
    expect(JSON.parse(out.stdout)).toMatchObject({ outcomes: [{ worker: 'cx-1', taskId: 'T1', result: 'started', bindingId: 'pb-1', outcome: 'translated' }] });
  }, 30_000);

  it('a binding still pending after --bind-wait-ms is left to the next cycle, which previews again and presents the same key', async () => {
    const { worktree, profileFile } = workspace();
    // 202 with a 400ms retry hint for 700ms, then the 200. The first cycle claims at 0 and 400; its next repeat would be
    // at 1200, past the 1000ms bound, so it gives up. The second cycle's claims (~410, ~810) get 202 then the 200.
    let firstAt: number | undefined;
    const d = await fakeDaemon(
      {
        claims: [
          (r) => {
            firstAt ??= r.at;
            return r.at - firstAt < 700 ? pending(400)() : bound(worktree)();
          },
        ],
        verdicts: ['claim', 'claim', 'finished'],
      },
      worktree,
    );
    const out = await run(d.url, ['--execution-profile', profileFile, '--bind-wait-ms', '1000']);
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toMatch(/cx-1: T1 binding pb-1 still pending after \d+ms; previewing again/);
    const claims = d.reqs.filter((r) => r.url === '/v1/claims');
    expect(new Set(claims.map((c) => c.body['claimKey'])).size).toBe(1);
    // First cycle: the claim at 0, repeats at 400 and 1200 would pass the 1000ms bound, so only 0 and 400 are sent.
    const previewTimes = d.reqs.filter((r) => r.url === '/v1/claims/preview').map((r) => r.at);
    expect(previewTimes.length).toBeGreaterThanOrEqual(2);
    expect(claims.filter((c) => c.at < previewTimes[1]!).length).toBe(2);
    expect(out.stderr.split('\n').filter((l) => l.includes('WARNING profile translated')).length).toBe(1);
  }, 30_000);

  it('a refused profile (400 from the preview) stops the loop with the daemon\'s reason instead of polling', async () => {
    const { worktree, profileFile } = workspace();
    const d = await fakeDaemon({ claims: [bound(worktree)], verdicts: ['claim'] }, worktree);
    server!.removeAllListeners('request');
    server!.on('request', (req: IncomingMessage, res: ServerResponse) => {
      d.reqs.push({ at: Date.now(), method: req.method!, url: req.url!, auth: req.headers.authorization, body: {} });
      res.writeHead(req.url === '/v1/claims/preview' ? 400 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'invalidNegotiation', error: 'executionProfile is invalid: inventory.0.model: bad' }));
    });
    const out = await run(d.url, ['--execution-profile', profileFile]);
    expect(out.code).toBe(0);
    expect(out.stderr).toMatch(/the daemon refused this loop's execution profile: 400 invalidNegotiation executionProfile is invalid/);
    expect(d.reqs.filter((r) => r.url === '/v1/claims').length).toBe(0);
  }, 30_000);

  it('an older daemon without the preview (404) turns the loop back to exact claims without the profile', async () => {
    const { worktree, profileFile } = workspace();
    const d = await fakeDaemon({ claims: [() => ({ status: 404, body: { ok: false } })], verdicts: ['finished'] }, worktree);
    server!.removeAllListeners('request');
    server!.on('request', (req: IncomingMessage, res: ServerResponse) => {
      let raw = '';
      req.on('data', (b: Buffer) => (raw += b.toString()));
      req.on('end', () => {
        d.reqs.push({ at: Date.now(), method: req.method!, url: req.url!, auth: req.headers.authorization, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} });
        const p = req.url!.split('?')[0];
        const [status, body] = p === '/v1/status' ? [200, { finished: true, latestSeq: 1 }] : [404, { ok: false, error: 'no route' }];
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    const out = await run(d.url, ['--execution-profile', profileFile]);
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr).toContain('the daemon has no claims preview (an older daemon); claiming exactly without the execution profile');
    const claims = d.reqs.filter((r) => r.url === '/v1/claims');
    expect(claims.length).toBe(1);
    expect(claims[0]!.body).toEqual({ workerId: 'cx-1', access: 'local', runner: 'codex' });
    expect(out.stderr).toMatch(/stops: the run is finished/);
  }, 30_000);

  it('a profile file that cannot negotiate for this loop is refused at startup with exit 2', async () => {
    const { profileFile } = workspace();
    writeFileSync(profileFile, JSON.stringify({ ...PROFILE, runner: 'opencode' }));
    const out = await run('http://127.0.0.1:9', ['--execution-profile', profileFile]);
    expect(out.code).toBe(2);
    expect(out.stderr).toContain('the execution profile is for runner "opencode", but this loop runs codex');
  }, 30_000);
});

describe('task 4.1: pure helpers', () => {
  it('claimPlan: negotiated for a negotiated candidate or an own pending binding, exact naming a gate-exact task, exact on the exact path, none otherwise', () => {
    expect(claimPlan({ claimWith: 'negotiated', eligible: [{ taskId: 'T1', claim: 'negotiated' }] })).toEqual({ claim: 'negotiated' });
    expect(claimPlan({ claimWith: 'negotiated', eligible: [], pendingBinding: { bindingId: 'pb' } })).toEqual({ claim: 'negotiated' });
    // A profilePolicy: exact task on this runner: an unnamed negotiated claim declines it, so it is named in an exact claim.
    expect(claimPlan({ claimWith: 'negotiated', eligible: [{ taskId: 'T4', claim: 'exact' }] })).toEqual({ claim: 'exact', taskId: 'T4' });
    expect(claimPlan({ claimWith: 'negotiated', eligible: [{ taskId: 'T4', claim: 'exact' }, { taskId: 'T1', claim: 'negotiated' }] })).toEqual({ claim: 'negotiated' });
    expect(claimPlan({ claimWith: 'negotiated', eligible: [] })).toEqual({ claim: 'none' });
    // Equivalence off: the preview says exact, and the loop claims exactly.
    expect(claimPlan({ claimWith: 'exact', negotiation: { available: false }, eligible: [{ taskId: 'T3', claim: 'exact' }] })).toEqual({ claim: 'exact' });
    expect(claimPlan({ claimWith: 'exact', negotiation: { available: false }, eligible: [] })).toEqual({ claim: 'none' });
    expect(claimPlan({ claimWith: 'exact', negotiation: { available: false }, eligible: [], held: { taskId: 'T1' } })).toEqual({ claim: 'exact' });
    expect(claimPlan({ claimWith: 'exact', negotiation: { available: true }, eligible: [], held: { taskId: 'T1' } })).toEqual({ claim: 'negotiated', thenExact: true });
    expect(claimPlan(undefined)).toEqual({ claim: 'none' });
  });

  it('bindBackoffMs doubles from retryAfterMs (at least 100ms) up to the cap; bindDeadline is the earlier of the wait bound and expiry plus grace', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((n) => bindBackoffMs(n, 250))).toEqual([250, 500, 1000, 2000, 4000, BIND_BACKOFF_CAP_MS, BIND_BACKOFF_CAP_MS]);
    expect(bindBackoffMs(0, 1)).toBe(100);
    expect(bindBackoffMs(0, undefined)).toBe(1000);
    expect(bindBackoffMs(100, 1000)).toBe(BIND_BACKOFF_CAP_MS);
    expect(bindDeadline(1000, { expiresAt: 3000 }, 120_000)).toBe(8000);
    expect(bindDeadline(1000, { expiresAt: 10_000_000 }, 120_000)).toBe(121_000);
    expect(bindDeadline(1000, {}, 120_000)).toBe(121_000);
  });

  it('translationWarning: one line for a translated binding, none for an exact one; an omitted effort reads as no effort', () => {
    expect(translationWarning(undefined)).toBeUndefined();
    expect(translationWarning({ outcome: 'exact', target: BINDING.target })).toBeUndefined();
    expect(translationWarning(BINDING)).toBe(
      `WARNING profile translated (warning pw-6aaa660f5e2d38d0, rule coding-v1.complex.codex): requested claude-code/claude-opus-5-5/medium, executing codex/gpt-6.2-astra/medium: ${BINDING.warning.message}`,
    );
    const omitted = {
      ...BINDING,
      source: { ...BINDING.source, effort: 'high' },
      target: { runner: 'opencode', model: 'openrouter/qwen/qwen3-coder-next', effort: null, effortControl: 'unadjustable', effortAction: 'omit' },
      warning: { ...BINDING.warning, effortLoss: { requested: 'high', effective: null, direction: 'omitted' } },
    };
    const line = translationWarning(omitted) as string;
    expect(line).toContain('executing opencode/openrouter/qwen/qwen3-coder-next/no effort; effort requested high; the target has no adjustable effort');
    expect(line).not.toMatch(/executing [^,]*\/high/);
    const remap = { ...BINDING, warning: { ...BINDING.warning, effortLoss: { requested: 'ultra', effective: 'max', direction: 'down' } } };
    expect(translationWarning(remap)).toContain('; effort ultra -> max (down)');
  });

  it('loadExecutionProfile refuses what cannot negotiate for this loop; newClaimKey is a fresh 43-character key', () => {
    expect(loadExecutionProfile(JSON.stringify(PROFILE), 'codex')).toEqual(PROFILE);
    expect(() => loadExecutionProfile('{', 'codex')).toThrow(/not JSON/);
    expect(() => loadExecutionProfile('[]', 'codex')).toThrow(/JSON object/);
    expect(() => loadExecutionProfile(JSON.stringify({ ...PROFILE, protocol: 2 }), 'codex')).toThrow(/protocol 2 is not 1/);
    expect(() => loadExecutionProfile(JSON.stringify(PROFILE), 'opencode')).toThrow(/runner "codex", but this loop runs opencode/);
    expect(() => loadExecutionProfile(JSON.stringify({ ...PROFILE, inventory: [] }), 'codex')).toThrow(/no inventory/);
    const a = newClaimKey();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newClaimKey()).not.toBe(a);
  });

  it('parseWorkArgs: --execution-profile (else ORCH_EXECUTION_PROFILE) and --bind-wait-ms; none keeps the legacy loop', () => {
    const saved = process.env['ORCH_EXECUTION_PROFILE'];
    try {
      delete process.env['ORCH_EXECUTION_PROFILE'];
      expect(parseWorkArgs([])).toMatchObject({ executionProfileFile: undefined, bindWaitMs: 120_000 });
      expect(parseWorkArgs(['--execution-profile', '/p.json', '--bind-wait-ms', '5000'])).toMatchObject({ executionProfileFile: '/p.json', bindWaitMs: 5000 });
      process.env['ORCH_EXECUTION_PROFILE'] = '/env.json';
      expect(parseWorkArgs([]).executionProfileFile).toBe('/env.json');
      expect(parseWorkArgs(['--execution-profile', '/p.json']).executionProfileFile).toBe('/p.json');
    } finally {
      if (saved === undefined) delete process.env['ORCH_EXECUTION_PROFILE'];
      else process.env['ORCH_EXECUTION_PROFILE'] = saved;
    }
  });

  it('the preview is a worker route: it gets the worker token, as the claim does', () => {
    const saved = [process.env['ORCH_WORKER_TOKEN'], process.env['ORCH_OPERATOR_TOKEN']];
    try {
      process.env['ORCH_WORKER_TOKEN'] = 'w-token';
      process.env['ORCH_OPERATOR_TOKEN'] = 'o-token';
      expect(authHeaders('/v1/claims/preview')).toEqual({ authorization: 'Bearer w-token' });
      expect(authHeaders('/v1/claims')).toEqual({ authorization: 'Bearer w-token' });
      // GH-244: status takes either token, and the loop sends its worker token there; the event stream stays operator-only.
      expect(authHeaders('/v1/status')).toEqual({ authorization: 'Bearer w-token' });
      expect(authHeaders('/v1/events?after=0')).toEqual({ authorization: 'Bearer o-token' });
    } finally {
      process.env['ORCH_WORKER_TOKEN'] = saved[0];
      process.env['ORCH_OPERATOR_TOKEN'] = saved[1];
      if (saved[0] === undefined) delete process.env['ORCH_WORKER_TOKEN'];
      if (saved[1] === undefined) delete process.env['ORCH_OPERATOR_TOKEN'];
    }
  });
});

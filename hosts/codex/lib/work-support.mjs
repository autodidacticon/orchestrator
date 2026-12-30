/**
 * Pure helpers, timers, HTTP client, and per-kind adapters for `orchestrator-work`.
 * See specs/host-integration "Work loop by runner kind" and "Work loop ends a hung agent".
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const PACKAGE_NAME = '@autodidacticon/orchestrator';
export const RUNNER_KINDS = ['codex', 'opencode', 'agy'];
export const DEFAULT_RUNNER = 'codex';
export const WAKE_KINDS = 'launch.claimable,launch.ended,launch.released';
export const DEFAULT_MAX_SILENCE_MS = 45 * 60_000;
export const DEFAULT_GAP_AFTER_MS = 60_000;
export const REPORT_GRACE_MS = 30_000;
export const KILL_GRACE_MS = 5000;
export const EXECUTION_PROFILE_PROTOCOL = 1;
export const DEFAULT_BIND_WAIT_MS = 120_000;
export const OWNERSHIP_READS = 3;
export const OWNERSHIP_BACKOFF_MS = 250;
export const BIND_BACKOFF_CAP_MS = 5000;
const BIND_EXPIRY_GRACE_MS = 5000;
export const HELD_EXACT_CODES = new Set(['workerHoldsLaunch', 'negotiationUnavailable', 'disallowedTarget']);

const STRONG_FAILURE_REASONS = new Set([
  'mcpStartupFailed',
  'providerLimit',
  'authFailed',
  'unknownModel',
  'unknownFlag',
  'printTimeout',
  'startupContended',
  'permissionDenied',
  'sandboxDenied',
  'mcpApprovalRefused',
]);

export const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * Resolve the package modules the loop needs for `kind` from a checkout, host-local install, or tsx re-exec.
 */
export function packageModules(kind = DEFAULT_RUNNER) {
  const roots = [];
  const root = path.resolve(hostDir, '..', '..');
  if (readJson(path.join(root, 'package.json'))?.name === PACKAGE_NAME) roots.push({ root, checkout: true });
  roots.push({ root: path.join(hostDir, 'node_modules', ...PACKAGE_NAME.split('/')), checkout: false });
  const underTsx = process.execArgv.some((a) => a.includes('tsx'));
  const named = (runner, cli, registry) => ({ runner, cli, ...(registry && existsSync(registry) ? { registry } : {}), ...(kind === 'codex' ? { codex: runner } : {}) });
  for (const { root: r, checkout } of roots) {
    const ts = path.join(r, 'src', 'runner', `${kind}.ts`);
    if (checkout && underTsx && existsSync(ts)) return named(ts, path.join(r, 'src', 'operator', 'cli.ts'), path.join(r, 'src', 'runner', 'registry.ts'));
    const js = path.join(r, 'dist', 'src', 'runner', `${kind}.js`);
    if (existsSync(js)) return named(js, path.join(r, 'dist', 'src', 'operator', 'cli.js'), path.join(r, 'dist', 'src', 'runner', 'registry.js'));
    const loader = path.join(r, 'node_modules', 'tsx', 'dist', 'loader.mjs');
    if (checkout && existsSync(ts) && existsSync(loader)) return { reexec: ['--import', loader] };
  }
  return undefined;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function log(line) {
  process.stderr.write(`${new Date().toISOString()} orchestrator-work: ${line}\n`);
}

/** Parse and clamp CLI arguments; `workers` is clamped to `capacity` with a log line. */
export function parseWorkArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      runner: { type: 'string', default: DEFAULT_RUNNER },
      workers: { type: 'string', default: '1' },
      'run-tag': { type: 'string' },
      capacity: { type: 'string' },
      url: { type: 'string' },
      repo: { type: 'string' },
      'idle-exit-ms': { type: 'string', default: '120000' },
      'poll-ms': { type: 'string', default: '2000' },
      'max-failures': { type: 'string', default: '3' },
      'max-silence-ms': { type: 'string' },
      'gap-after-ms': { type: 'string', default: String(DEFAULT_GAP_AFTER_MS) },
      'execution-profile': { type: 'string' },
      'bind-wait-ms': { type: 'string', default: String(DEFAULT_BIND_WAIT_MS) },
      'opencode-routes': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  });
  if (!RUNNER_KINDS.includes(values.runner)) throw new Error(`--runner must be one of ${RUNNER_KINDS.join(', ')}; got ${values.runner}`);
  if (values['opencode-routes'] && values.runner !== 'opencode') throw new Error('--opencode-routes applies only to --runner opencode');
  const requested = Math.max(1, Math.min(16, Number.parseInt(values.workers, 10) || 1));
  const capacity = values.capacity === undefined ? undefined : Number.parseInt(values.capacity, 10);
  const workers = Number.isInteger(capacity) && capacity > 0 && capacity < requested ? capacity : requested;
  if (workers !== requested) log(`workers clamped from ${requested} to the run's capacity ${workers}`);
  return {
    help: values.help === true,
    runner: values.runner,
    workers,
    runTag: values['run-tag'] || `${values.runner}-${process.pid.toString(36)}`,
    url: values.url,
    repo: values.repo,
    idleExitMs: Math.max(0, Number(values['idle-exit-ms']) || 0),
    pollMs: Math.max(100, Number(values['poll-ms']) || 2000),
    maxFailures: Math.max(1, Number.parseInt(values['max-failures'], 10) || 3),
    maxSilenceMs: values['max-silence-ms'] === undefined ? undefined : Math.max(0, Number(values['max-silence-ms']) || 0),
    gapAfterMs: Math.max(0, Number(values['gap-after-ms']) || 0),
    executionProfileFile: values['execution-profile'] || process.env.ORCH_EXECUTION_PROFILE || undefined,
    bindWaitMs: Math.max(1000, Number(values['bind-wait-ms']) || DEFAULT_BIND_WAIT_MS),
    openCodeRoutesFile: values.runner === 'opencode' ? values['opencode-routes'] || process.env.ORCH_OPENCODE_ROUTES || undefined : undefined,
  };
}

/** Parse and validate the configured execution profile against `kind`. */
export function loadExecutionProfile(text, kind) {
  let p;
  try {
    p = JSON.parse(text);
  } catch (err) {
    throw new Error(`the execution profile is not JSON: ${err?.message ?? err}`);
  }
  if (p === null || typeof p !== 'object' || Array.isArray(p)) throw new Error('the execution profile must be a JSON object');
  if (p.protocol !== EXECUTION_PROFILE_PROTOCOL) throw new Error(`the execution profile's protocol ${JSON.stringify(p.protocol)} is not ${EXECUTION_PROFILE_PROTOCOL}, the protocol this loop speaks`);
  if (p.runner !== kind) throw new Error(`the execution profile is for runner ${JSON.stringify(p.runner)}, but this loop runs ${kind}`);
  if (!Array.isArray(p.inventory) || p.inventory.length === 0) throw new Error('the execution profile lists no inventory entry');
  return p;
}

/** A fresh claim key: 32 random bytes, base64url. Never logged. */
export function newClaimKey() {
  return randomBytes(32).toString('base64url');
}

/** Decide what to claim after `POST /v1/claims/preview`. */
export function claimPlan(p) {
  const eligible = Array.isArray(p?.eligible) ? p.eligible : [];
  if (p?.recovery?.claim === 'negotiated' || p?.pendingBinding) return { claim: 'negotiated' };
  if (p?.claimWith === 'negotiated') {
    if (p.pendingBinding || eligible.some((e) => e.claim === 'negotiated')) return { claim: 'negotiated' };
    const exact = eligible.find((e) => e.claim === 'exact');
    return exact ? { claim: 'exact', taskId: exact.taskId } : { claim: 'none' };
  }
  if (p?.held) return p.negotiation?.available ? { claim: 'negotiated', thenExact: true } : { claim: 'exact' };
  return eligible.length > 0 ? { claim: 'exact' } : { claim: 'none' };
}

export function bindBackoffMs(n, retryAfterMs, capMs = BIND_BACKOFF_CAP_MS) {
  const first = Math.max(100, Number.isFinite(Number(retryAfterMs)) ? Number(retryAfterMs) : 1000);
  return Math.min(capMs, first * 2 ** Math.min(n, 20));
}

export function bindDeadline(startedAt, receipt, bindWaitMs) {
  const cap = startedAt + bindWaitMs;
  const exp = Number(receipt?.expiresAt);
  return Number.isFinite(exp) && exp > 0 ? Math.min(cap, exp + BIND_EXPIRY_GRACE_MS) : cap;
}

const profileText = (p) => (p ? `${p.runner ?? '?'}/${p.model ?? '?'}/${p.effort === null || p.effort === undefined ? 'no effort' : p.effort}` : '?');

export function translationWarning(binding) {
  const w = binding?.warning;
  if (!w || binding.outcome === 'exact') return undefined;
  const l = w.effortLoss;
  const loss = l ? `; effort ${l.direction === 'omitted' ? `requested ${l.requested}; the target has no adjustable effort` : `${l.requested} -> ${l.effective} (${l.direction})`}` : '';
  const requested = binding.source ?? w.requested;
  const effective = binding.target ?? w.effective;
  return `WARNING profile translated (warning ${w.id}, rule ${w.ruleId ?? binding.ruleId ?? '?'}): requested ${profileText(requested)}, executing ${profileText(effective)}${loss}${w.message ? `: ${w.message}` : ''}`;
}

/** The stop rule read from `GET /v1/status`. See specs/host-integration "Work loop by runner kind: stop rule". */
export function stopVerdict(s, quietSinceMs, now, idleExitMs, kind = DEFAULT_RUNNER) {
  const verdict = s.workByKind?.[kind]?.verdict;
  if (typeof verdict === 'string') return stopByWorkVerdict(verdict, quietSinceMs, now, idleExitMs, kind);
  if (s.finished === true) return { stop: true, why: 'the run is finished' };
  if (s.stalled === true) return { stop: true, why: 'the run is stalled' };
  const claimable = Number(s.claimableByKind?.[kind] ?? 0);
  const preparing = Number(s.preparingByKind?.[kind] ?? 0);
  const live = (s.liveLaunches ?? []).some((l) => (l.runner ?? 'claude-code') === kind);
  const verifying = new Set(s.verifying ?? []);
  const quiet = claimable === 0 && preparing === 0 && !live && verifying.size === 0 && s.paused !== true;
  if (!quiet) return { stop: false, quiet: false };
  const reviews = (s.awaitingReview ?? []).filter((id) => !verifying.has(id));
  if ((s.openQuestions ?? []).length || reviews.length) return { stop: true, why: `nothing is claimable for ${kind} and the run waits on a human` };
  if (quietSinceMs !== undefined && now - quietSinceMs >= idleExitMs) return { stop: true, why: `nothing claimable for ${kind} for ${idleExitMs}ms` };
  return { stop: false, quiet: true };
}

export function stopByWorkVerdict(verdict, quietSinceMs, now, idleExitMs, kind) {
  switch (verdict) {
    case 'finished':
      return { stop: true, why: 'the run is finished' };
    case 'stalled':
      return { stop: true, why: 'the run is stalled' };
    case 'human':
      return { stop: true, why: `nothing is claimable for ${kind} and the run waits on a human` };
    case 'idle':
      if (quietSinceMs !== undefined && now - quietSinceMs >= idleExitMs) return { stop: true, why: `nothing claimable for ${kind} for ${idleExitMs}ms` };
      return { stop: false, quiet: true };
    default:
      return { stop: false, quiet: false };
  }
}

/** See specs/host-integration "Work loop silence limit". */
export function silenceLimitMs(optMs, claim, statusBody, previous) {
  if (optMs !== undefined) return optMs;
  if (claim?.health === undefined || claim?.health === null) return DEFAULT_MAX_SILENCE_MS;
  const positive = (v) => (v > 0 ? v : DEFAULT_MAX_SILENCE_MS);
  const fromStatus = statusBody?.budgets?.stuckFailAfterMs;
  if (typeof fromStatus === 'number' && Number.isFinite(fromStatus) && fromStatus >= 0) return positive(fromStatus);
  if (previous !== undefined) return previous;
  const fromClaim = Number(claim.health.stuckFailAfterMs);
  return Number.isFinite(fromClaim) ? positive(fromClaim) : DEFAULT_MAX_SILENCE_MS;
}

export function launchState(s, workerId, c) {
  const by = s.byStatus ?? {};
  if ((by.submitted ?? []).includes(c.taskId) || (by.done ?? []).includes(c.taskId)) return 'reported';
  const holds = (s.workers ?? []).some((w) => w.id === workerId && w.launchId === c.launchId);
  if (holds && (by.waiting ?? []).includes(c.taskId)) return 'waiting';
  if (holds && (by.running ?? []).includes(c.taskId)) return 'running';
  return 'ended';
}

export function watchVerdict(state, { now, lastOutputAt, reportedAt, maxSilenceMs, reportGraceMs = REPORT_GRACE_MS }) {
  if (state === 'ended') return { why: 'the daemon ended the launch', hung: true };
  if (state === 'reported') {
    return reportedAt !== undefined && now - reportedAt >= reportGraceMs ? { why: `the launch reported ${Math.round(reportGraceMs / 1000)}s ago and the agent has not exited`, hung: false } : undefined;
  }
  if (state === 'waiting') return undefined;
  if (maxSilenceMs > 0 && now - lastOutputAt >= maxSilenceMs) return { why: `no output for ${Math.round((now - lastOutputAt) / 1000)}s (limit ${maxSilenceMs}ms)`, hung: true };
  return undefined;
}

/** See specs/host-integration "Work loop silence leaves out a sleep". */
export function silenceClock({ now, gapAfterMs = DEFAULT_GAP_AFTER_MS }) {
  let lastOutputAt = now;
  let lastNote = now;
  return {
    get lastOutputAt() {
      return lastOutputAt;
    },
    output(t) {
      lastOutputAt = t;
    },
    waiting(t) {
      lastOutputAt = t;
    },
    note(t) {
      const step = t - lastNote;
      lastNote = t;
      if (!(gapAfterMs > 0) || step <= gapAfterMs) return 0;
      const before = lastOutputAt;
      lastOutputAt = Math.max(before, Math.min(t, before + step));
      return lastOutputAt - before;
    },
    silence(t) {
      return Math.max(0, t - lastOutputAt);
    },
  };
}

export function noteEveryMs(gapAfterMs) {
  return Math.max(1, Math.min(1000, Math.floor(gapAfterMs / 4)));
}

export function renewEveryMs(claim) {
  const every = Number(claim?.lease?.renewEveryMs);
  if (Number.isFinite(every) && every > 0) return every;
  const ttl = Number(claim?.leaseTtlMs);
  return Number.isFinite(ttl) && ttl > 0 ? Math.max(1, Math.floor(ttl / 3)) : undefined;
}

/** See specs/host-integration "Work loop renews the lease". */
export function startRenewal(http, claim, logFn = () => {}) {
  const every = renewEveryMs(claim);
  if (!every) return { stop() {}, every: undefined };
  let stopped = false;
  let inflight = false;
  const timer = setInterval(async () => {
    if (stopped || inflight) return;
    inflight = true;
    try {
      const r = await http('POST', `/v1/launches/${encodeURIComponent(claim.launchId)}/renew`, {}, { authorization: `Bearer ${claim.token}` });
      if (!stopped && (r.status === 401 || r.status === 404 || r.status === 409)) {
        logFn(`${claim.taskId}: lease renewal stopped (${r.status} ${r.body?.reason ?? r.body?.error ?? ''})`);
        stop();
      }
    } catch (err) {
      logFn(`${claim.taskId}: lease renewal failed (${err}); retrying on the next beat`);
    } finally {
      inflight = false;
    }
  }, every);
  timer.unref?.();
  function stop() {
    stopped = true;
    clearInterval(timer);
  }
  return { stop, every };
}

export function killGroup(child, graceMs = KILL_GRACE_MS) {
  const send = (sig) => {
    try {
      process.kill(-child.pid, sig);
    } catch {
      return;
    }
  };
  send('SIGTERM');
  setTimeout(() => send('SIGKILL'), graceMs).unref();
}

const WORK_PREAMBLE_FALLBACK = {
  codex: {
    who: "a Codex worker started by the orchestrator's Codex work loop",
    tools: "the orchestrator MCP server's tools (heartbeat, report, block, prerequisite, inbox, log)",
  },
  opencode: {
    who: "an OpenCode worker started by the orchestrator's work loop",
    tools: "the orchestrator MCP server's tools (orchestrator_heartbeat, orchestrator_report, orchestrator_block, orchestrator_prerequisite, orchestrator_inbox, orchestrator_log)",
  },
  agy: {
    who: "an Antigravity (agy) worker started by the orchestrator's work loop",
    tools: 'the orchestrator MCP server\'s tools via call_mcp_tool (ServerName "orchestrator", ToolName heartbeat, report, block, prerequisite, inbox, log)',
  },
};

export function workerPreamble(c, workerId, kind = DEFAULT_RUNNER, preambleMeta) {
  const pending = c.pending;
  const meta = preambleMeta ?? WORK_PREAMBLE_FALLBACK[kind] ?? WORK_PREAMBLE_FALLBACK.codex;
  const { who, tools } = meta;
  return [
    `You are ${who} (worker ${workerId}). You hold claimed launch ${c.launchId} for task ${c.taskId}; work only in ${c.worktree}.`,
    `Credentials: ${tools} already carry this launch's identity and token. Use them for every report and question; do not call the HTTP API from a command.`,
    'If any orchestrator tool returns 401, your launch has been revoked: stop immediately.',
    'Never write a fallback report file, whatever the brief says about one: this launch has no process the orchestrator watches, so the file is never read. If a tool call fails because the orchestrator cannot be reached, retry it.',
    ...(renewEveryMs(c)
      ? [
          `Lease: the claim states a lease of ${c.lease?.ttlMs ?? c.leaseTtlMs}ms. Call an orchestrator tool (heartbeat with a short progress text will do) at least every ${renewEveryMs(c)}ms, a third of the lease. Run any command expected to take longer than that in the background and call heartbeat while it runs. This loop keeps the lease alive while you run, but only your own calls and changes in the worktree count as progress: a long silence is still reported stuck.`,
        ]
      : []),
    ...(pending
      ? [`A question was asked earlier with seq ${pending.seq}${pending.answer !== undefined ? ` and the answer is: ${pending.answer}` : '; call block with that seq to collect the answer before continuing'}.`]
      : []),
    '',
    'The brief:',
    '',
  ].join('\n');
}

export function codexThreadId(text) {
  const m = /"type"\s*:\s*"thread\.started"\s*,\s*"thread_id"\s*:\s*"([^"]+)"/.exec(text);
  return m ? m[1] : undefined;
}

export function claimHarnessBlock(c, expectedKind) {
  if (c?.harness && c.harness.kind === expectedKind) return c.harness;
  return c?.[expectedKind];
}

export function makeAdapter(kind, mod, worker = {}) {
  if (kind === 'opencode') {
    const { composeOpenCodeCommand, enforceClaimedOpenCodeRoute, claimNeedsOpenCodeRoute, verifyOpenCodeRoute, parseOpenCodeUsage, classifyOpenCodeFailure } = mod;
    const routes = new Map();
    const facts = (oc) => ({ bound: oc.claimBound === true, ...(oc.claimRunner !== undefined ? { runner: oc.claimRunner } : {}), ...(oc.profile ? { profile: oc.profile } : {}) });
    return {
      kind,
      label: 'opencode run',
      shimAnnounces: worker.shim?.announces !== false,
      block: (c) => {
        const raw = claimHarnessBlock(c, 'opencode');
        return raw && { ...raw, claimBound: Boolean(c.binding), claimRunner: c.binding?.target?.runner ?? c.runner };
      },
      async prepare(launch, oc) {
        const retry = { ORCH_RETRY_WINDOW_MS: String(oc.retryWindowMs ?? 60_000) };
        routes.delete(launch.launchId);
        const done = await enforceClaimedOpenCodeRoute({
          claim: facts(oc),
          worker: { material: worker.material, inventory: worker.inventory },
          launch,
          settings: oc.settings,
          allowedTools: oc.allowedTools ?? [],
          maxWaitMs: oc.maxWaitMs,
          template: oc.settings.command,
          ...(worker.shim ? { shim: worker.shim } : {}),
          childEnv: (extra) => launchProcessEnv(oc, { ...retry, ...extra }),
          verify: verifyOpenCodeRoute,
          ...(worker.resolveConfig ? { resolveConfig: worker.resolveConfig } : {}),
        });
        if (done.route) routes.set(launch.launchId, done.route);
        return { ...retry, ...done.extra };
      },
      compose(launch, oc, brief) {
        const route = routes.get(launch.launchId);
        if (claimNeedsOpenCodeRoute(facts(oc)) && !route) throw new Error(`opencode launch ${launch.launchId}: a bound launch is composed only after its route was verified (prepare)`);
        return composeOpenCodeCommand(launch, { template: oc.settings.command, settings: oc.settings, brief, ...(route ? { route } : {}) });
      },
      started: (_text, failure) => !failure || (failure.reason !== 'exitBeforeTurn' && failure.reason !== 'startupContended'),
      parseUsage: parseOpenCodeUsage,
      classifyFailure: classifyOpenCodeFailure,
    };
  }
  if (kind === 'agy') {
    const { prepareAgyLaunch, composeAgyCommand, cleanupAgyLaunch, formatAgyBriefEnvelope, parseAgyUsage, classifyAgyFailure } = mod;
    const prepared = new Map();
    return {
      kind,
      label: 'agy',
      shimAnnounces: worker.shim?.announces !== false,
      block: (c) => claimHarnessBlock(c, 'agy'),
      async prepare(launch, blk) {
        const prep = await prepareAgyLaunch({
          launch,
          env: blk.env ?? {},
          retryWindowMs: blk.retryWindowMs ?? 60_000,
          maxWaitMs: blk.maxWaitMs ?? 3_600_000,
          allowedTools: blk.allowedTools ?? [],
          checkCommand: launch.checkCommand,
          ...(worker.shim ? { shim: worker.shim } : {}),
        });
        prepared.set(launch.launchId, prep);
        return {
          AGY_CLI_DISABLE_AUTO_UPDATE: prep.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? '1',
          ORCH_TOKEN: '',
        };
      },
      async compose(launch, blk, _promptFile, fullPrompt) {
        const prep = prepared.get(launch.launchId);
        if (!prep) throw new Error(`agy launch ${launch.launchId} was not prepared before compose`);
        if (typeof fullPrompt === 'string') {
          await writeFile(prep.paths.briefFile, formatAgyBriefEnvelope(fullPrompt), { encoding: 'utf8', mode: 0o600 });
          await chmod(prep.paths.briefFile, 0o600);
        }
        return composeAgyCommand(launch, {
          template: blk.settings?.command,
          settings: blk.settings,
          paths: prep.paths,
          settingsJson: prep.settingsJson,
          selection: prep.selection,
        });
      },
      started: (text, failure) =>
        text.includes('"event":"init"') ||
        text.includes('"event":"step_update"') ||
        text.includes('"event":"agent_step"') ||
        (Boolean(failure) && failure.reason !== 'exitBeforeTurn'),
      parseUsage: parseAgyUsage,
      classifyFailure: classifyAgyFailure,
      async cleanup(launch) {
        prepared.delete(launch.launchId);
        await cleanupAgyLaunch(launch.worktree, launch.launchId);
      },
    };
  }
  if (kind !== 'codex') throw new Error(`unsupported work-loop runner kind ${kind}`);
  const { composeCodexCommand, writeCodexShimEnv, parseCodexUsage, classifyCodexFailure } = mod;
  return {
    kind,
    label: 'codex exec',
    shimAnnounces: worker.shim?.announces !== false,
    block: (c) => claimHarnessBlock(c, 'codex'),
    async prepare(launch, cx) {
      await writeCodexShimEnv(launch, cx.env ?? {}, cx.retryWindowMs ?? 60_000);
      return {};
    },
    compose: (launch, cx, brief) => composeCodexCommand(launch, { template: cx.settings.command, settings: cx.settings, maxWaitMs: cx.maxWaitMs, brief, ...(worker.shim ? { shim: worker.shim } : {}) }),
    started: (text) => text.includes('"turn.started"'),
    session: (text, cx) => {
      const id = codexThreadId(text);
      return id && `codex session ${id} (${cx.settings?.ephemeral === false ? `kept: codex exec resume ${id}` : 'ephemeral: not kept'})`;
    },
    parseUsage: parseCodexUsage,
    classifyFailure: classifyCodexFailure,
  };
}

export function authHeaders(route, env = process.env) {
  const p = String(route).split('?')[0];
  const worker = p === '/v1/claims' || p === '/v1/claims/preview' || /^\/v1\/launches\/[^/]+\/(release|usage)$/.test(p) || p.startsWith('/v1/verify/');
  const workerToken = (env.ORCH_WORKER_TOKEN ?? '').trim();
  const operatorToken = (env.ORCH_OPERATOR_TOKEN ?? '').trim();
  const token = worker ? workerToken : p === '/v1/status' ? workerToken || operatorToken : operatorToken;
  return token ? { authorization: `Bearer ${token}` } : {};
}

export function usableStatus(body, workerId, c, heldNeedsLiveTask = true) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.workers)) return false;
  const by = body.byStatus;
  if (!by || typeof by !== 'object' || Array.isArray(by) || !['running', 'waiting', 'submitted', 'done'].every((k) => by[k] === undefined || Array.isArray(by[k]))) return false;
  if (!c) return true;
  const live = ['running', 'waiting', 'submitted', 'done'].some((k) => (by[k] ?? []).includes(c.taskId));
  const listed = Object.values(by).some((l) => Array.isArray(l) && l.includes(c.taskId));
  return listed && body.workers.every((w) => (w.id !== workerId || typeof w.launchId === 'string') && (w.launchId !== c.launchId || live || !heldNeedsLiveTask));
}

export const RELEASE_GONE_REASON = /^launch \S+ is (not a live claimed launch|superseded; task is \w+)$/;

export function ownershipDetail(s, workerId, c) {
  if (!s || s.status !== 200 || !usableStatus(s.body, workerId, c)) return { state: 'unknown' };
  const entry = (s.body.workers ?? []).find((w) => w.id === workerId && w.launchId === c.launchId);
  const by = s.body.byStatus ?? {};
  const state = entry && ((by.running ?? []).includes(c.taskId) || (by.waiting ?? []).includes(c.taskId)) ? 'held' : 'gone';
  const active = (by.running ?? []).includes(c.taskId) || (by.waiting ?? []).includes(c.taskId);
  const ids = [s.body.liveLaunches, s.body.workers].flatMap((l) => (Array.isArray(l) ? l : [])).filter((e) => e.taskId === c.taskId && typeof e.launchId === 'string').map((e) => e.launchId);
  const open = state === 'gone' && active && (ids.length === 0 || ids.includes(c.launchId));
  return { state, open, shimReady: entry?.shimReady, shimContacted: entry?.shimContacted, native: Boolean(entry?.native) };
}

export function ownershipOf(s, workerId, c) {
  return ownershipDetail(s, workerId, c).state;
}

/**
 * Upgrade an unannounced exit-without-report to `mcpStartupFailed` when `status.workers[]` reports `shimReady === false`
 * and no stronger diagnosis applies. See specs/worker-runners "Unannounced shim startup classification".
 */
export function resolveWorkShimFailure(failure, facts) {
  if (facts.reported) return undefined;
  if (failure && STRONG_FAILURE_REASONS.has(failure.reason)) return failure;
  if (facts.native || !facts.shimAnnounces || facts.shimReady !== false || facts.shimContacted || facts.spawnFailed || facts.exitCode === 127) {
    return failure;
  }
  return { reason: 'mcpStartupFailed', ...(failure?.detail ? { detail: failure.detail } : {}) };
}

/**
 * What a first-start receipt answer allows: only a positive answer starts the agent. A 404 is a daemon without the
 * route, which leaves the claim as the authorization; a lost reply, a refusal or a server error starts nothing.
 */
export function startVerdict(res) {
  if (res === undefined) return 'unconfirmed';
  if (res.status === 404) return 'start';
  if (res.status !== 200) return 'unconfirmed';
  const action = res.body?.action;
  return action === 'hold' ? 'hold' : action === 'spawn' ? 'start' : action === 'reconcile' || action === 'observe' ? 'bound' : 'unconfirmed';
}

export function makeClient(base, retryWindowMs = 60_000) {
  return async function http(method, route, body, headers = {}) {
    const deadline = Date.now() + retryWindowMs;
    let delay = 200;
    for (;;) {
      try {
        const res = await fetch(`${base}${route}`, {
          method,
          headers: { 'content-type': 'application/json', ...authHeaders(route), ...headers },
          body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
        });
        let json = {};
        try {
          json = await res.json();
        } catch {
          json = {};
        }
        return { status: res.status, body: json };
      } catch (err) {
        if (Date.now() + delay > deadline) throw err;
        await sleep(delay);
        delay = Math.min(delay * 2, 2000);
      }
    }
  };
}

function agentProcessEnv(agentEnv) {
  const merged = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('ORCH_')) merged[k] = v;
  for (const [k, v] of Object.entries(agentEnv ?? {})) {
    if (v === '' || v === undefined) delete merged[k];
    else merged[k] = v;
  }
  return merged;
}

export function launchProcessEnv(blk, extraEnv) {
  return agentProcessEnv({ ...blk.env, ...extraEnv });
}

export function loadOpenCodeRoutes(text, mod) {
  return mod.openCodeRouteMaterialFromText(text);
}

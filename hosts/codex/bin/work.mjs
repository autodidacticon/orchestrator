#!/usr/bin/env node
/**
 * Work loop by runner kind: the pull-mode worker of the Codex and OpenCode hosts.
 * See specs/host-integration "Work loop by runner kind" and "Work loop ends a hung agent".
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, readFileSync, realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  authHeaders,
  BIND_BACKOFF_CAP_MS,
  bindBackoffMs,
  bindDeadline,
  claimPlan,
  codexThreadId,
  DEFAULT_BIND_WAIT_MS,
  DEFAULT_GAP_AFTER_MS,
  DEFAULT_MAX_SILENCE_MS,
  DEFAULT_RUNNER,
  EXECUTION_PROFILE_PROTOCOL,
  HELD_EXACT_CODES,
  hostDir,
  KILL_GRACE_MS,
  killGroup,
  launchProcessEnv,
  launchState,
  loadExecutionProfile,
  loadOpenCodeRoutes,
  log,
  makeAdapter,
  makeClient,
  newClaimKey,
  noteEveryMs,
  OWNERSHIP_BACKOFF_MS,
  OWNERSHIP_READS,
  ownershipDetail,
  ownershipOf,
  startVerdict,
  PACKAGE_NAME,
  packageModules,
  parseWorkArgs,
  readJson,
  RELEASE_GONE_REASON,
  renewEveryMs,
  REPORT_GRACE_MS,
  resolveWorkShimFailure,
  RUNNER_KINDS,
  silenceClock,
  silenceLimitMs,
  sleep,
  startRenewal,
  stopByWorkVerdict,
  stopVerdict,
  translationWarning,
  usableStatus,
  WAKE_KINDS,
  watchVerdict,
  workerPreamble,
} from '../lib/work-support.mjs';

export {
  authHeaders,
  BIND_BACKOFF_CAP_MS,
  bindBackoffMs,
  bindDeadline,
  claimPlan,
  codexThreadId,
  DEFAULT_BIND_WAIT_MS,
  DEFAULT_GAP_AFTER_MS,
  DEFAULT_MAX_SILENCE_MS,
  EXECUTION_PROFILE_PROTOCOL,
  KILL_GRACE_MS,
  killGroup,
  launchProcessEnv,
  launchState,
  loadExecutionProfile,
  loadOpenCodeRoutes,
  makeAdapter,
  makeClient,
  newClaimKey,
  noteEveryMs,
  OWNERSHIP_BACKOFF_MS,
  OWNERSHIP_READS,
  ownershipDetail,
  ownershipOf,
  PACKAGE_NAME,
  packageModules,
  parseWorkArgs,
  RELEASE_GONE_REASON,
  renewEveryMs,
  REPORT_GRACE_MS,
  RUNNER_KINDS,
  silenceClock,
  silenceLimitMs,
  startRenewal,
  stopVerdict,
  translationWarning,
  usableStatus,
  watchVerdict,
  workerPreamble,
};

export async function runWork(opts, mods) {
  const kind = opts.runner ?? DEFAULT_RUNNER;
  const mod = await import(pathToFileURL(mods.runner ?? mods.codex).href);
  const regMod = mods.registry ? await import(pathToFileURL(mods.registry).href) : undefined;
  const descriptor = regMod?.descriptorOf ? regMod.descriptorOf(kind) : undefined;
  const profile = opts.executionProfile ?? (opts.executionProfileFile ? loadExecutionProfile(await readFile(opts.executionProfileFile, 'utf8'), kind) : undefined);
  const material = kind === 'opencode' ? (opts.openCodeRoutes ?? (opts.openCodeRoutesFile ? loadOpenCodeRoutes(await readFile(opts.openCodeRoutesFile, 'utf8'), mod) : undefined)) : undefined;
  if (kind === 'opencode' && profile && !material) log('warning: an execution profile without --opencode-routes (ORCH_OPENCODE_ROUTES): every claim bound to an OpenCode route is released before opencode starts');
  const adapter = makeAdapter(kind, mod, { material, inventory: profile?.inventory, ...(opts.shim ? { shim: opts.shim } : {}), ...(opts.resolveConfig ? { resolveConfig: opts.resolveConfig } : {}) });
  let base = opts.url ?? process.env.ORCH_URL;
  if (!base) {
    const { resolveUrl } = await import(pathToFileURL(mods.cli).href);
    base = await resolveUrl({ repo: opts.repo });
  }
  base = base.replace(/\/+$/, '');
  const http = makeClient(base);
  const active = new Map();
  let stopping = false;
  const outcomes = [];
  const claimKeys = new Map();
  const claimKeyOf = (workerId) => {
    if (!claimKeys.has(workerId)) claimKeys.set(workerId, newClaimKey());
    return claimKeys.get(workerId);
  };
  const warned = new Set();
  const executed = new Set();
  const spawned = new Set();
  const releasedKeep = new Map();
  let previewMissing = false;

  const onSignal = (sig) => {
    if (stopping) return;
    stopping = true;
    log(`${sig}: stopping; live ${kind} processes are terminated and their launches released with keep`);
    for (const { child } of active.values()) killGroup(child);
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => onSignal(sig));

  async function ownershipInfo(workerId, c) {
    let last;
    for (let n = 0; n < OWNERSHIP_READS; n++) {
      if (n > 0) await sleep(OWNERSHIP_BACKOFF_MS * 2 ** (n - 1));
      let s;
      try {
        s = await http('GET', '/v1/status');
      } catch (err) {
        s = { status: 0, body: { error: String(err) } };
      }
      const info = ownershipDetail(s, workerId, c);
      if (info.state !== 'unknown') return info;
      last = s;
    }
    log(`${workerId}: ${c.taskId} ownership of launch ${c.launchId.slice(0, 8)} cannot be confirmed: GET /v1/status -> ${last.status} ${last.body?.error ?? last.body?.reason ?? ''}`.trimEnd());
    return { state: 'unknown' };
  }

  async function release(c, reason, keep, limit, unstarted, attempt) {
    let r;
    try {
      releasedKeep.set(c.launchId, keep);
      r = await http('POST', `/v1/launches/${c.launchId}/release`, { reason, keep, ...(limit ? { limit } : {}), ...(unstarted ? { unstarted } : {}), ...(attempt ? { attempt } : {}) });
    } catch (err) {
      r = { status: 0, body: { reason: String(err) } };
    }
    log(`${c.taskId}: released (${reason}; keep ${keep}) -> ${r.status} ${r.body?.outcome ?? r.body?.reason ?? r.body?.error ?? ''}`);
    return r;
  }

  async function work(workerId, c) {
    const named = c.binding?.target?.runner ?? c.runner;
    if (named !== undefined && named !== kind) {
      await release(c, `the claim is for runner ${named}; this loop runs ${kind}`, true, undefined, true);
      return 'startFailed';
    }
    const blk = adapter.block(c);
    if (!blk) {
      await release(c, `the daemon sent no ${kind} settings with the claim (an older daemon)`, false, undefined, true);
      return 'startFailed';
    }
    const warning = translationWarning(c.binding);
    if (warning && !warned.has(c.binding.warning.id)) {
      warned.add(c.binding.warning.id);
      log(`${workerId}: ${c.taskId} ${warning}`);
    }
    const orchDir = path.join(c.worktree, '.orchestrator');
    const launch = { worktree: c.worktree, launchId: c.launchId, taskId: c.taskId, token: c.token, model: c.model, effort: c.effort ?? undefined, checkCommand: c.brief?.checkCommand };
    let extraEnv;
    let cmd;
    const promptFile = path.join(orchDir, `${kind}-work-prompt.md`);
    try {
      extraEnv = await adapter.prepare(launch, blk);
      const brief = await readFile(c.briefPath ?? path.join(orchDir, 'brief.md'), 'utf8').catch(() => '');
      const fullPrompt = workerPreamble(c, workerId, kind, descriptor?.workPreamble) + brief;
      await writeFile(promptFile, fullPrompt, 'utf8');
      cmd = await adapter.compose(launch, blk, promptFile, fullPrompt);
    } catch (err) {
      await adapter.cleanup?.(launch);
      const why = err?.message ?? String(err);
      log(`${workerId}: ${c.taskId} refused before ${adapter.label} started: ${why}`);
      await release(c, `${kind} was not started: ${why}`, false, undefined, true);
      return 'refused';
    }
    // INVARIANT: the pool is rechecked here, after all setup and directly before the process exists; an older daemon that does not answer the receipt leaves the claim as the authorization.
    const attempt = randomUUID();
    const gate = startVerdict(await http('POST', `/v1/launches/${c.launchId}/dispatch-receipt`, { operation: 'begin', attempt }, { authorization: `Bearer ${c.token}` }).catch(() => undefined));
    if (gate !== 'start') {
      await adapter.cleanup?.(launch);
      if (gate === 'hold') {
        log(`${workerId}: ${c.taskId} held: its pool ran out after the claim; the launch went back uncharged`);
        return 'limited';
      }
      if (gate === 'bound') {
        log(`${workerId}: ${c.taskId} a start was already authorized for this launch; leaving it to its owner`);
        return 'repeated';
      }
      log(`${workerId}: ${c.taskId} the first-start check got no answer that allows a start; handing the launch back`);
      await release(c, `${kind} was not started: the daemon did not confirm that the launch may start`, false, undefined, true, attempt);
      return 'unconfirmed';
    }
    const logFile = path.join(orchDir, `${kind}-work.log`);
    const out = createWriteStream(logFile, { flags: 'a' });
    let text = '';
    let spawnError;
    let terminated;
    let renewal;
    let maxSilenceMs = silenceLimitMs(opts.maxSilenceMs, c);
    log(`${workerId}: ${c.taskId} (launch ${c.launchId.slice(0, 8)}) ${adapter.label} -m ${c.model ?? '(default)'}; log ${logFile}; silence limit ${maxSilenceMs ? `${maxSilenceMs}ms` : 'off'}`);
    const exit = await new Promise((resolve) => {
      let child;
      try {
        spawned.add(c.launchId);
        child = spawn('/bin/sh', ['-c', `${cmd}\n# orch-launch:${c.launchId}`], { cwd: c.worktree, env: launchProcessEnv(blk, extraEnv), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        spawnError = err;
        resolve({ code: null, signal: null });
        return;
      }
      active.set(workerId, { child, launchId: c.launchId });
      renewal = startRenewal(http, c, log);
      let closed = false;
      const gapAfterMs = opts.gapAfterMs ?? DEFAULT_GAP_AFTER_MS;
      const clock = silenceClock({ now: Date.now(), gapAfterMs });
      const note = (now) => {
        const left = clock.note(now);
        if (left > 0) log(`${workerId}: ${c.taskId} a clock gap (this machine was asleep): ${left}ms left out of the agent's silence`);
      };
      const noter = gapAfterMs > 0 ? setInterval(() => note(Date.now()), noteEveryMs(gapAfterMs)) : undefined;
      noter?.unref?.();
      let reportedAt;
      let sessionNamed = false;
      const take = (chunk) => {
        clock.output(Date.now());
        text += chunk.toString('utf8');
        if (!sessionNamed && adapter.session && text.length < 65536) {
          const line = adapter.session(text, blk);
          if (line) {
            sessionNamed = true;
            log(`${workerId}: ${c.taskId} ${line}`);
          }
        }
        if (text.length > 1024 * 1024) text = text.slice(text.length - 512 * 1024);
        out.write(chunk);
      };
      child.stdout.on('data', take);
      child.stderr.on('data', take);
      child.on('error', (err) => {
        spawnError = err;
      });
      child.on('exit', () => {
        if (!terminated) renewal?.stop();
      });
      child.on('close', (code, signal) => {
        closed = true;
        if (noter) clearInterval(noter);
        renewal?.stop();
        resolve({ code, signal });
      });
      void (async () => {
        while (!closed && !terminated && !stopping) {
          await sleep(opts.pollMs);
          if (closed || stopping) return;
          let state;
          try {
            const s = await http('GET', '/v1/status');
            state = s.status === 200 && usableStatus(s.body, workerId, c, false) ? launchState(s.body, workerId, c) : 'running';
            if (s.status === 200 && usableStatus(s.body, workerId, c, false)) {
              const limit = silenceLimitMs(opts.maxSilenceMs, c, s.body, maxSilenceMs);
              if (limit !== maxSilenceMs) log(`${workerId}: ${c.taskId} silence limit ${maxSilenceMs}ms -> ${limit}ms (the daemon's health.stuckFailAfterMs)`);
              maxSilenceMs = limit;
            }
          } catch {
            state = 'running';
          }
          const now = Date.now();
          note(now);
          if (state === 'waiting') clock.waiting(now);
          if (state === 'reported') reportedAt ??= now;
          const v = watchVerdict(state, { now, lastOutputAt: clock.lastOutputAt, reportedAt, maxSilenceMs });
          if (v && !closed) {
            terminated = v;
            log(`${workerId}: ${c.taskId} ending ${kind} (process group ${child.pid}): ${v.why}`);
            killGroup(child);
          }
        }
      })();
    });
    renewal?.stop();
    active.delete(workerId);
    await new Promise((r) => out.end(r));
    await adapter.cleanup?.(launch);

    const usage = adapter.parseUsage(text);
    if (usage?.tokens) {
      const cost = typeof usage.costUsd === 'number' && usage.costUsd > 0 ? { costUsd: usage.costUsd } : {};
      try {
        const r = await http('POST', `/v1/launches/${c.launchId}/usage`, { workerId, usage: { tokens: usage.tokens, ...(c.model ? { model: c.model } : {}), ...cost } });
        if (r.status !== 200) log(`${c.taskId}: usage post -> ${r.status} ${r.body.reason ?? r.body.error ?? ''}`);
      } catch (err) {
        log(`${c.taskId}: usage post failed: ${err}`);
      }
    }
    const rawFailure = spawnError ? { reason: 'exitBeforeTurn', detail: String(spawnError) } : adapter.classifyFailure(text, exit.code);
    const startFailed = Boolean(spawnError) || exit.code === 127 || !adapter.started(text, rawFailure);
    const ownInfo = await ownershipInfo(workerId, c);
    const own = ownInfo.state;
    const failure =
      own === 'held' && !terminated && !stopping
        ? resolveWorkShimFailure(rawFailure, {
            reported: false,
            native: ownInfo.native,
            shimAnnounces: adapter.shimAnnounces !== false,
            shimReady: ownInfo.shimReady,
            shimContacted: ownInfo.shimContacted,
            spawnFailed: Boolean(spawnError),
            exitCode: exit.code,
          })
        : rawFailure;
    log(`${workerId}: ${c.taskId} ${kind} exited (code ${exit.code}${exit.signal ? `, ${exit.signal}` : ''})${terminated ? ` terminated: ${terminated.why}` : failure ? ` ${failure.reason}${failure.detail ? `: ${failure.detail}` : ''}` : ''}${own === 'held' ? '; no report' : own === 'unknown' ? '; ownership unknown' : ''}`);
    const settle = async (reason, keep, heldResult, goneResult) => {
      const limit = failure?.reason === 'providerLimit' ? { detail: failure.detail, resetAt: failure.resetAt, resetAfterMs: failure.resetAfterMs } : undefined;
      const r = await release(c, reason, keep, limit);
      if (r.status === 200) return limit && r.body?.limit ? 'limited' : heldResult;
      if (own === 'held') return heldResult;
      if (ownInfo.open) return goneResult;
      if (r.status === 409 && RELEASE_GONE_REASON.test(String(r.body?.reason ?? ''))) return goneResult;
      log(`${workerId}: ${c.taskId} launch ${c.launchId.slice(0, 8)} is unconfirmed: neither status nor the release could confirm who holds it; counted as a failure`);
      return 'unconfirmed';
    };
    if (terminated && !stopping) {
      const result = terminated.hung ? 'hung' : 'started';
      if (own === 'gone') return result;
      return settle(`${kind} was terminated by the work loop: ${terminated.why}`, false, result, result);
    }
    if (own === 'gone' && !(ownInfo.open && failure?.reason === 'providerLimit')) return 'started';
    if (stopping) return settle(`the ${kind} work loop was stopped`, true, 'started', 'started');
    if (startFailed) {
      return settle(`${kind} failed to start${failure ? `: ${failure.reason}${failure.detail ? ` (${failure.detail})` : ''}` : ''}`, true, failure?.reason === 'startupContended' ? 'contended' : 'startFailed', 'started');
    }
    return settle(`${kind} exited without a report${failure ? `: ${failure.reason}` : ''}`, false, 'noReport', 'started');
  }

  async function loop(n) {
    const workerId = `${opts.runTag}-${n}`;
    if (n > 1) await sleep((n - 1) * 300);
    let errors = 0;
    while (!stopping) {
      try {
        if ((await cycle(workerId)) === 'stop') break;
        errors = 0;
      } catch (err) {
        if (++errors >= 10) {
          log(`${workerId}: the daemon has been unreachable for ${errors} retry windows; this loop stops: ${err}`);
          break;
        }
        log(`${workerId}: ${err}; retrying`);
        await sleep(2000);
      }
    }
  }

  const loopState = new Map();
  async function cycle(workerId) {
    const st = loopState.get(workerId) ?? { failures: 0, quietSince: undefined };
    loopState.set(workerId, st);
    if (profile && !previewMissing) return profileCycle(workerId, st);
    const c = await http('POST', '/v1/claims', { workerId, access: 'local', runner: kind });
    if (c.status === 200) return afterClaim(workerId, st, c.body);
    if (c.status === 400 || c.status === 401) {
      log(`${workerId}: claim -> ${c.status} ${c.body?.error ?? c.body?.reason ?? ''}; this loop stops`.trimEnd());
      return 'stop';
    }
    if (c.status !== 404 && c.status !== 409) log(`${workerId}: claim -> ${c.status} ${JSON.stringify(c.body).slice(0, 200)}`);
    const s = await http('GET', '/v1/status');
    if (s.status === 200) {
      const now = Date.now();
      const v = stopVerdict(s.body, st.quietSince, now, opts.idleExitMs, kind);
      if (v.stop) {
        log(`${workerId}: stops: ${v.why}`);
        return 'stop';
      }
      st.quietSince = v.quiet ? (st.quietSince ?? now) : undefined;
      await waitForWork(s.body.latestSeq);
    } else {
      statusUnreadable(workerId, s);
      await sleep(opts.pollMs);
    }
    await sleep(250);
    return 'continue';
  }

  const unreadableLogged = new Set();
  function statusUnreadable(workerId, s) {
    if (unreadableLogged.has(workerId)) return;
    unreadableLogged.add(workerId);
    log(`${workerId}: GET /v1/status -> ${s.status} ${s.body?.error ?? s.body?.reason ?? ''}; no stop rule while it is unreadable, claiming every ${opts.pollMs}ms`.replace(/ +;/, ';'));
  }

  let eventsUnavailable = false;
  async function waitForWork(latestSeq) {
    if (!eventsUnavailable) {
      const r = await http('GET', `/v1/events?after=${Number(latestSeq ?? 0)}&limit=1&kinds=${WAKE_KINDS}&wait=${opts.pollMs}`);
      if (r.status === 200) return;
      if (r.status === 401 || r.status === 403) {
        eventsUnavailable = true;
        log(`the event stream answered ${r.status} (an operator route; ORCH_OPERATOR_TOKEN is missing or not accepted); idle loops wait ${opts.pollMs}ms between claims instead`);
      }
    }
    await sleep(opts.pollMs);
  }

  async function afterClaim(workerId, st, body) {
    st.quietSince = undefined;
    let result;
    if (executed.has(body.launchId)) {
      log(`${workerId}: ${body.taskId} launch ${body.launchId.slice(0, 8)} was already run by this loop; not running it again`);
      await release(body, `the ${kind} work loop already ran launch ${body.launchId} and could not confirm its end`, releasedKeep.get(body.launchId) ?? true, undefined, !spawned.has(body.launchId));
      result = 'repeated';
    } else {
      executed.add(body.launchId);
      result = await work(workerId, body);
    }
    outcomes.push({ worker: workerId, taskId: body.taskId, launchId: body.launchId, result, ...(body.binding ? { bindingId: body.binding.bindingId, outcome: body.binding.outcome } : {}) });
    // INVARIANT: a release the daemon confirmed as a provider limit is the pool's cooldown, not this loop's failure: it neither counts toward the stop threshold nor resets it.
    if (result !== 'limited') st.failures = result === 'started' ? 0 : st.failures + 1;
    if (st.failures >= opts.maxFailures) {
      log(`${workerId}: ${st.failures} launches in a row ended without ${kind} running or reporting; this loop stops`);
      return 'stop';
    }
    if (result === 'contended') await sleep(500 + Math.floor(Math.random() * 1000));
    if (result === 'unconfirmed' || result === 'repeated') await sleep(opts.pollMs);
    return 'continue';
  }

  async function negotiate(workerId, pv) {
    const body = {
      workerId,
      access: 'local',
      runner: kind,
      executionProfile: profile,
      claimKey: claimKeyOf(workerId),
      ...(typeof pv.graphRev === 'string' ? { graphRev: pv.graphRev } : {}),
      ...(typeof pv.policyDigest === 'string' ? { policyDigest: pv.policyDigest } : {}),
    };
    let r = await http('POST', '/v1/claims', body);
    if (r.status !== 202) return r;
    const startedAt = Date.now();
    const deadline = bindDeadline(startedAt, r.body, opts.bindWaitMs);
    log(`${workerId}: ${r.body.taskId} binding ${r.body.bindingId} is being prepared; repeating the claim with backoff`);
    for (let n = 0; !stopping; n++) {
      const wait = bindBackoffMs(n, r.body.retryAfterMs);
      if (Date.now() + wait > deadline) {
        log(`${workerId}: ${r.body.taskId} binding ${r.body.bindingId} still pending after ${Date.now() - startedAt}ms; previewing again`);
        return { status: 0, body: r.body };
      }
      await sleep(wait);
      if (stopping) break;
      r = await http('POST', '/v1/claims', body);
      if (r.status !== 202) return r;
    }
    return { status: 0, body: r.body };
  }

  async function profileCycle(workerId, st) {
    const pv = await http('POST', '/v1/claims/preview', { workerId, access: 'local', runner: kind, executionProfile: profile });
    if (pv.status === 404) {
      previewMissing = true;
      log(`${workerId}: the daemon has no claims preview (an older daemon); claiming exactly without the execution profile`);
      return 'continue';
    }
    if (pv.status >= 400 && pv.status < 500) {
      log(`${workerId}: the daemon refused this loop's execution profile: ${pv.status} ${pv.body.code ?? ''} ${pv.body.error ?? pv.body.reason ?? ''}; this loop stops`);
      return 'stop';
    }
    if (pv.status === 200) {
      const plan = claimPlan(pv.body);
      let r;
      if (plan.claim === 'negotiated') {
        r = await negotiate(workerId, pv.body);
        if (r.status === 200) return afterClaim(workerId, st, r.body);
        const code = r.body?.code;
        const toExact = plan.thenExact && r.status === 409 && HELD_EXACT_CODES.has(code);
        if (!toExact && (r.status === 400 || code === 'disallowedTarget' || code === 'profileChanged')) {
          log(`${workerId}: negotiated claim -> ${r.status} ${code ?? ''} ${r.body?.error ?? ''}; this loop stops`);
          return 'stop';
        }
        if (r.status !== 0 && r.status !== 404) log(`${workerId}: negotiated claim -> ${r.status} ${code ?? ''} ${r.body?.error ?? ''}`.trimEnd());
        if (r.status === 0) return 'continue';
      }
      if (plan.claim === 'exact' || (plan.thenExact && r?.status === 409 && HELD_EXACT_CODES.has(r?.body?.code))) {
        r = await http('POST', '/v1/claims', { workerId, access: 'local', runner: kind, ...(plan.taskId ? { taskId: plan.taskId } : {}) });
        if (r.status === 200) return afterClaim(workerId, st, r.body);
        if (r.status !== 404 && r.status !== 409) log(`${workerId}: claim -> ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
      }
      const now = Date.now();
      const verdict = typeof pv.body.verdict === 'string' ? pv.body.verdict : undefined;
      const v = stopByWorkVerdict(verdict, st.quietSince, now, opts.idleExitMs, kind);
      if (v.stop) {
        log(`${workerId}: stops: ${v.why} (this worker's preview verdict)`);
        return 'stop';
      }
      st.quietSince = v.quiet ? (st.quietSince ?? now) : undefined;
    } else {
      log(`${workerId}: preview -> ${pv.status}; retrying`);
    }
    const s = await http('GET', '/v1/status');
    if (s.status === 200) await waitForWork(s.body.latestSeq);
    else {
      statusUnreadable(workerId, s);
      await sleep(opts.pollMs);
    }
    await sleep(250);
    return 'continue';
  }

  log(
    `${opts.workers} ${kind} loop(s) as ${opts.runTag}-1..${opts.workers} against ${base}${profile ? `; execution profile ${kind} with ${profile.inventory.length} inventory entr${profile.inventory.length === 1 ? 'y' : 'ies'} (${profile.inventory.map((e) => e.model).join(', ')}): stop rule from the claims preview` : ''}`,
  );
  await Promise.all(Array.from({ length: opts.workers }, (_, i) => loop(i + 1)));
  return { runTag: opts.runTag, runner: kind, workers: opts.workers, outcomes };
}

const USAGE = `usage: orchestrator-work [--runner <codex|opencode|agy>] [--workers N] [--run-tag T] [--capacity C]
                         [--url URL] [--repo DIR] [--idle-exit-ms MS] [--poll-ms MS] [--max-failures N]
                         [--max-silence-ms MS] [--gap-after-ms MS] [--execution-profile FILE]
                         [--bind-wait-ms MS] [--opencode-routes FILE]
Claims launches of one runner kind from the orchestrator daemon and runs the agent CLI for each:
codex exec for --runner codex (the default), opencode run for --runner opencode, agy for --runner agy. The daemon is
found by --url, ORCH_URL, or the run directory of --repo (default: the current directory).
The agent's process group is ended when the daemon ends its launch, or when the agent writes no
output for the silence limit. --max-silence-ms MS fixes it (0 is off). Without it the limit follows
the daemon's health.stuckFailAfterMs: the claim's value first, then budgets.stuckFailAfterMs from
status at every poll; 0 there, or a claim with no health field, means 45 minutes.
A step of the loop's own clock longer than --gap-after-ms (default 60000; 0 is off) is a sleep of
this machine, and is left out of the agent's silence.
--execution-profile FILE (or ORCH_EXECUTION_PROFILE) names a JSON execution profile (protocol 1, runner
equal to --runner, the models this worker environment runs) for profile negotiation in a pull run with
runner.profileEquivalence on. The loop then reads POST /v1/claims/preview each cycle, stops on that
worker-specific verdict, claims translated work with a claim key kept for the process lifetime, repeats
a pending (202) claim with backoff for at most --bind-wait-ms (default 120000), and prints one WARNING
line per translated binding before the agent starts. Without it the loop claims exactly, as before.
--opencode-routes FILE (or ORCH_OPENCODE_ROUTES; --runner opencode only) names this worker's OpenCode route
material: the endpoint policy bodies and per-model adapter inputs of the routes its execution profile lists.
A claim bound to an OpenCode route runs only when the route built from it matches the binding and OpenCode's
resolved configuration (opencode debug config --pure) equals it; otherwise it is released before opencode starts.\n`;

async function main() {
  let opts;
  try {
    opts = parseWorkArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`orchestrator-work: ${err?.message ?? err}\n${USAGE}`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (opts.executionProfileFile) {
    try {
      loadExecutionProfile(readFileSync(opts.executionProfileFile, 'utf8'), opts.runner);
    } catch (err) {
      process.stderr.write(`orchestrator-work: --execution-profile ${opts.executionProfileFile}: ${err?.message ?? err}\n`);
      process.exit(2);
    }
  }
  const mods = packageModules(opts.runner);
  if (!mods || mods.reexec) {
    const version = readJson(path.join(hostDir, 'package.json'))?.dependencies?.[PACKAGE_NAME] ?? 'latest';
    const [command, args] = mods?.reexec
      ? [process.execPath, [...mods.reexec, fileURLToPath(import.meta.url), ...process.argv.slice(2)]]
      : ['npx', ['--yes', `--package=${PACKAGE_NAME}@${version}`, 'orchestrator-work', ...process.argv.slice(2)]];
    const child = spawn(command, args, { stdio: 'inherit' });
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => child.kill(sig));
    child.on('exit', (code) => process.exit(code ?? 1));
    return;
  }
  const result = await runWork(opts, mods);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(path.resolve(process.argv[1])) === real(fileURLToPath(import.meta.url));
}

if (isEntrypoint()) {
  main().catch((err) => {
    log(`error: ${err?.stack ?? err}`);
    process.exit(1);
  });
}

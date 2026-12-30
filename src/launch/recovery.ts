/**
 * Startup recovery, run before the first tick. Idempotent. See specs/crash-recovery.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Orchestrator } from '../loop/orchestrator.js';
import { publishJob } from '../loop/schedule.js';
import { applyPendingCascade, recordTagPush, tagSafely } from '../loop/tick.js';
import { scrubCarry } from '../brief/lost.js';
import { readDestination } from '../runs/destination.js';
import { holdClaims } from '../loop/schedule.js';
import { remoteBrief, retireRecovered, startLaunch } from './launch.js';
import type { AttemptContext } from '../state/status.js';
import { accessOf, cachedContext, type Launch, type VerifierJob } from '../state/store.js';
import { NO_CLAIM, verifyJobEnded } from '../verify/job.js';
import { TRAILER_LAUNCH } from '../verify/verifier.js';
import { findTrailer, git, pathsOfCommit } from '../workspace/git.js';
import { GitWorkspace } from '../workspace/git-workspace.js';
import { OriginConfigError } from '../workspace/origin.js';

/** Jobs recovery decides against origin: every unapplied job that has not reached a verdict. */
const UNDECIDED: VerifierJob['status'][] = ['queued', 'checking', 'verified', 'publishing'];

/**
 * With `git.pushIntegration` on, fetch origin once and find each job's launch trailer on origin's integration branch.
 * `off` when pushing is off or origin is not configured (a setting, not an outage: the verifier reports it);
 * `unreachable` when the fetch failed, which decides nothing. See specs/crash-recovery "Origin lookup before commit lost".
 */
async function landedOnOrigin(o: Orchestrator, jobs: readonly VerifierJob[]): Promise<{ kind: 'off' } | { kind: 'unreachable'; error: string } | { kind: 'fetched'; landed: Map<string, string> }> {
  const origin = o.origin;
  if (!origin) return { kind: 'off' };
  const landed = new Map<string, string>();
  if (!jobs.length) return { kind: 'fetched', landed };
  try {
    await origin.fetch();
  } catch (err) {
    if (err instanceof OriginConfigError) return { kind: 'off' };
    return { kind: 'unreachable', error: String(err) };
  }
  if (!(await origin.head())) return { kind: 'fetched', landed };
  for (const job of jobs) {
    const sha = await findTrailer(origin.repo, origin.trackingRef, TRAILER_LAUNCH, job.launchId);
    if (sha) landed.set(job.jobId, sha);
  }
  return { kind: 'fetched', landed };
}

/** A job whose launch trailer is on origin is published at origin's commit, whatever its stored status. */
async function recordLanded(o: Orchestrator, job: VerifierJob, sha: string): Promise<void> {
  // The files the commit changed, for the baseMoved notice sent when the publication is applied.
  const changedFiles = await pathsOfCommit(o.config.repoPath, sha);
  publishJob(o, job, { publishedSha: sha, verifiedSha: job.verifiedSha ?? sha, changedFiles, ...NO_CLAIM, updatedAt: o.now() });
  o.log.info('recovery: launch trailer found on origin; job published there', { taskId: job.taskId, jobId: job.jobId, from: job.status, publishedSha: sha });
}

/** An unapplied offered `checking` job with a stored result or a verifier whose lease runs past `now`. */
function keptOffer(job: VerifierJob, now: number): boolean {
  if (job.applied || job.status !== 'checking' || job.offer === undefined) return false;
  return job.result !== undefined || (job.verifier !== undefined && job.verifier.expiresAt > now);
}

/**
 * A queued job whose sealed commit is not in the clone (a fresh clone; launch branches live only in the clone) and
 * whose trailer is not on origin can never be verified: drop it and retry the task, without spending an attempt.
 */
async function dropIfCommitLost(o: Orchestrator, job: VerifierJob): Promise<void> {
  if (!(await commitMissing(o.config.repoPath, job.sealedSha))) return;
  const { store } = o;
  const message = `sealed commit ${job.sealedSha} of launch ${job.launchId} is not in the clone (lost with the previous clone); retried without spending an attempt`;
  store.transaction(() => {
    store.dropJob(job.jobId);
    store.appendEvent({ kind: 'verify.commitLost', taskId: job.taskId, launchId: job.launchId, payload: { jobId: job.jobId, sealedSha: job.sealedSha } }, o.now());
    if (o.entry(job.taskId).status.kind === 'submitted') o.fail(job.taskId, { kind: 'commitLost', message, detail: { sealedSha: job.sealedSha, jobId: job.jobId } }, 'orchestrator', 'commitLost');
  });
  o.log.warn('recovery: sealed commit lost; task retried', { taskId: job.taskId, jobId: job.jobId, sealedSha: job.sealedSha });
}

/**
 * A later pass over jobs recovery deferred because origin could not be fetched. Still unreachable: they stay queued
 * and deferred. Otherwise a trailer on origin publishes the job, a missing sealed commit drops it as `commitLost`, and
 * anything else goes back to the verifier.
 */
export async function decideJobsOnOrigin(o: Orchestrator, jobIds: readonly string[]): Promise<void> {
  const jobs = jobIds.map((id) => o.store.getJob(id)).filter((j): j is VerifierJob => j !== undefined && !j.applied && j.status === 'queued');
  for (const id of jobIds) if (!jobs.some((j) => j.jobId === id)) o.deferredJobs.delete(id);
  const found = await landedOnOrigin(o, jobs);
  if (found.kind === 'unreachable') return;
  for (const job of jobs) {
    o.deferredJobs.delete(job.jobId);
    const sha = found.kind === 'fetched' ? found.landed.get(job.jobId) : undefined;
    if (sha) await recordLanded(o, job, sha);
    else await dropIfCommitLost(o, job);
  }
}

/**
 * True only when the clone definitely lacks the commit: `git cat-file -e` on a full sha exits 1 for a missing object.
 * Any other failure (no repository, a malformed sha) is not a lost commit.
 */
export async function commitMissing(repo: string, sha: string): Promise<boolean> {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) return false;
  // A missing directory surfaces as code 1 from the spawn too: confirm the repository first.
  if ((await git(repo, ['rev-parse', '--git-dir'], { allowFail: true })).code !== 0) return false;
  const r = await git(repo, ['cat-file', '-e', sha], { allowFail: true });
  return r.code === 1 && !r.stderr.trim();
}

/**
 * Claims open once the graph loads, before recovery has corrected a retry brief that names work the clone lost. `start`
 * holds claims from before the graph loads and `recover` settles them. Only a claim whose chosen launch has failed work
 * in its written brief waits, and every other claim is served at once, so no claim is served a brief naming a lost ref.
 * See specs/crash-recovery "No brief names a lost ref".
 */
export async function recover(o: Orchestrator): Promise<void> {
  const settle = holdClaims(o);
  try {
    await recoverNow(o);
  } catch (err) {
    settle(false);
    throw err;
  }
  settle(true);
}

async function settleHeldParked(o: Orchestrator, launch: Launch): Promise<boolean> {
  if (!o.releaseHeldLaunch(launch)) return false;
  if (!(await o.workspace.remove(launch).catch(() => false))) o.queueRemoval(launch.launchId);
  return true;
}

async function recoverNow(o: Orchestrator): Promise<void> {
  if (!o.hasGraph()) return;
  const { store, runner, workspace } = o;

  // A cascade recorded before the crash resumes first; nodes already reset are skipped.
  await applyPendingCascade(o);

  // With origin as the source of truth, a fresh clone (no volume) learns origin's integration head before anything is
  // prepared or checked. Without an origin this reads the clone's head. See specs/crash-recovery "Startup on a fresh clone".
  try {
    await workspace.integrationHead({ awaitFetch: true });
  } catch (err) {
    o.log.warn('recovery: could not read the integration head', { err: String(err) });
  }

  // Before any brief is composed (a relaunch below, a parked launch prepared again): context naming a branch or commit
  // the clone lacks is rewritten, and lost kept work recorded. See specs/crash-recovery "Context naming lost work".
  const judged = await scrubLostRefs(o);

  // INVARIANT: same-attempt relaunches wait until every live death below is recorded: one of them may exhaust the pool a relaunch needs.
  const relaunch: Launch[] = [];
  for (const launch of store.listLaunches({ status: ['preparing', 'launching'] })) {
    const entry = o.entry(launch.taskId);
    const owns = entry.lease?.launchId === launch.launchId && entry.status.kind === 'running';
    if (readDestination(store)) {
      // Keep the row recoverable until the uncertain process is positively gone. A second
      // startup can repeat both the process lookup and worktree preservation after a crash.
      await runner.killByLaunchId(launch.launchId);
      const saved = owns && launch.status === 'launching' && await workspace.exists(launch)
        ? await workspace.preserve(launch, { untracked: false }) : undefined;
      store.transaction(() => {
        if (owns) {
          const interruptions = (entry.interruptions ?? 0) + 1;
          const interrupted = saved && saved.headSha !== launch.baseSha
            ? { priorLaunchId: launch.launchId, priorBranch: launch.branch, ...saved, reason: 'recovered uncertain spawn', interruptions } : undefined;
          o.transition(launch.taskId, { kind: 'unstarted' }, 'orchestrator', 'released',
            interrupted ? { carry: { ...entry.carry, interrupted }, interruptions } : {});
        }
        store.updateLaunch(launch.launchId, { status: 'revoked', endedAt: o.now(), endReason: 'recovered uncertain launch' });
        store.appendEvent({ kind: 'launch.revoked', taskId: launch.taskId, launchId: launch.launchId, payload: { from: launch.status } }, o.now());
      });
      await store.durable();
      await workspace.remove(launch);
      continue;
    }
    // INVARIANT: an owned row stays recoverable until the relaunch pass revokes it next to its replacement or release, so a crash between leaves the same row for the next recovery to find.
    await runner.killByLaunchId(launch.launchId);
    await workspace.remove(launch);
    if (owns) {
      relaunch.push(launch);
      continue;
    }
    retireRecovered(o, launch);
  }

  // Negotiated bindings (provider-profile-equivalence 3.4) settle from their durable records before parked launches are
  // inspected or prepared again and before any claim is served: an expired reservation is rolled back, an unexpired
  // one is reset to reserved with its source brief restored, so the tick completes it afresh for the same worker.
  await o.recoverNegotiatedBindings();

  // INVARIANT: live deaths are recorded before parked rows are judged, so a limit one of them finds holds the pool before recovery rebuilds a parked row on it.
  for (const launch of store.listLaunches({ status: 'live' })) {
    const entry = o.entry(launch.taskId);
    const owns = entry.lease?.launchId === launch.launchId;
    if (!owns || (entry.status.kind !== 'running' && entry.status.kind !== 'waiting')) continue;
    if (launch.worker && launch.pid === undefined) {
      // A claimed launch whose worktree is gone (a fresh clone) cannot be worked: end it and retry now, not at lease expiry.
      if (!(await workspace.exists(launch))) {
        endLostClaim(o, launch);
        await workspace.remove(launch);
        continue;
      }
      // A claimed launch is judged by its lease, never as a dead process, and has no fallback file. One whose lease ran
      // out while the daemon was down is expired as the tick would: kept with progress, failed without.
      // See specs/crash-recovery "Claimed lease expired while the daemon was down".
      if (entry.status.kind === 'running' && entry.lease && entry.lease.expiresAt <= o.now()) {
        // Startup recovery awaits origin in full (a remote launch's branch tip). See specs/integration-pipeline "The tick never waits for origin".
        // A negotiated launch whose token never reached its worker spends no attempt (provider-profile-equivalence 3.4).
        if (await o.expireUndelivered(launch)) {
          o.log.info('recovery: negotiated launch lease expired before its token was handed over; released', { taskId: launch.taskId, launchId: launch.launchId });
          continue;
        }
        const outcome = await o.expireClaim(launch, { awaitOrigin: true });
        o.log.info('recovery: claimed launch lease expired while the daemon was down', { taskId: launch.taskId, launchId: launch.launchId, outcome });
      }
      continue;
    }
    const liveness = await runner.liveness(launch);
    if (liveness === 'alive') {
      // Adopt, and renew first: an outage longer than the TTL must not fail a surviving agent.
      o.renewLease(launch);
      continue;
    }
    if (liveness === 'unknown') continue; // adopt; the lease bounds its silence
    await o.recordUsage(launch);
    const fb = await workspace.readFallback(launch);
    let runnerFailure: unknown;
    if (fb && entry.status.kind === 'running') {
      await o.sealFallback(launch, fb);
      o.applyFallback(launch, fb);
    } else if (entry.status.kind === 'waiting') {
      o.transition(launch.taskId, { kind: 'blocked', reason: { ...entry.status.question, answer: entry.status.answer } }, 'orchestrator', 'maxWaitOrDead');
      if (entry.status.answer !== undefined) o.unblock(launch.taskId, { answer: entry.status.answer });
    } else {
      // Same path as a death seen by tick: recorded as launch.failed, contended deaths within the allowance uncharged.
      const reason = await o.exitedWithoutReport(launch, 'process gone at recovery');
      runnerFailure = reason.detail?.['runnerFailure'];
      o.failExited(launch, reason, 'deadOrExpired');
    }
    o.endLaunch(launch, 'recovered-dead', runnerFailure ? { runnerFailure } : {});
    if (o.entry(launch.taskId).status.kind !== 'submitted') await workspace.remove(launch);
  }

  // Parked launches stay parked; a worktree lost while the daemon was down is prepared again for the same launch.
  for (const launch of store.listLaunches({ status: 'claimable' })) {
    const entry = o.entry(launch.taskId);
    const owns = entry.lease?.launchId === launch.launchId && entry.status.kind === 'running';
    if (!owns) {
      o.endLaunch(launch, 'superseded');
      await workspace.remove(launch);
      continue;
    }
    // INVARIANT: a parked row on a held pool is settled before recovery rebuilds anything for it, so it returns through ordinary admission at the reset.
    if (await settleHeldParked(o, launch)) continue;
    await refreshParkedBrief(o, launch);
    // With a prepare command set, a parked launch it has not run for is ended and admission makes it again; one it ran
    // for stays parked as it is. See specs/crash-recovery "Prepare command at recovery".
    if (o.config.prepareCommand !== undefined) {
      const why = await unpreparedCause(o, launch, o.config.prepareCommand);
      if (why && endUnprepared(o, launch, why)) await workspace.remove(launch).catch(() => undefined);
      continue;
    }
    if (!(await workspace.exists(launch))) {
      await workspace.remove(launch);
      // A base the clone lacks (or any failure to prepare) fails the task at no cost instead of ending the daemon,
      // which would crash-loop on the same durable state. See specs/crash-recovery "Re-preparing a parked launch".
      let error: string | undefined;
      const baseLost = await commitMissing(o.config.repoPath, launch.baseSha);
      if (!baseLost) {
        try {
          await workspace.prepare(launch, o.briefInput(launch));
        } catch (err) {
          error = String(err);
        }
      }
      if (baseLost || error !== undefined) {
        failUnpreparable(o, launch, baseLost, error);
        await workspace.remove(launch).catch(() => undefined);
        continue;
      }
      store.appendEvent({ kind: 'launch.reprepared', taskId: launch.taskId, launchId: launch.launchId, payload: {} }, o.now());
    }
  }

  for (const launch of relaunch) {
    const entry = o.entry(launch.taskId);
    const owns = entry.lease?.launchId === launch.launchId && entry.status.kind === 'running';
    // A held pool returns the task to admission, which starts it after the reset. See specs/scheduling-policy "Exhausted pool holds new launches".
    if (owns && o.launchHold(launch)) {
      store.transaction(() => {
        o.transition(launch.taskId, { kind: 'unstarted' }, 'orchestrator', 'released');
        retireRecovered(o, launch);
      });
      continue;
    }
    if (owns) await startLaunch(o, launch.taskId, { sameAttempt: true, retire: launch });
    else retireRecovered(o, launch);
  }

  // Verifier jobs: in-flight states restart from queued; publishing is resolved by the backend's recovery hook.
  await (o.verifier as { sweepTemp?: () => Promise<void> }).sweepTemp?.();
  // With origin as the source of truth, a launch trailer on origin means published, whatever the job's stored status:
  // a push can land while its record is not yet durable. See specs/crash-recovery "Origin lookup before commit lost".
  const lookup = await landedOnOrigin(o, store.listJobs({ status: UNDECIDED, applied: false }));
  if (lookup.kind === 'fetched') {
    for (const [jobId, sha] of lookup.landed) await recordLanded(o, store.getJob(jobId) as VerifierJob, sha);
  } else if (lookup.kind === 'unreachable') {
    o.log.warn('recovery: origin could not be fetched; undecided verifier jobs stay queued until it answers', { err: lookup.error });
  }
  // Under verifier.mode remote an offered job that holds a result or a live verifier lease is kept as it is, and the
  // single slot resumes it first; every other job restarts from queued without its claim fields.
  // See specs/crash-recovery "Recovery of verifier jobs before publishing: offered job kept".
  const remoteVerifier = o.config.verifier?.mode === 'remote';
  for (const job of store.listJobs({ status: ['checking', 'verified'] })) {
    if (remoteVerifier && keptOffer(job, o.now())) continue;
    store.updateJob(job.jobId, { status: 'queued', ...NO_CLAIM, updatedAt: o.now() });
  }
  for (const job of store.listJobs({ status: 'publishing' })) {
    // With origin unreachable the backend decides nothing, but still undoes the job's local swap, so no later job
    // pushes the squash as a catch-up. See specs/crash-recovery "Publishing recovery while origin is unreachable".
    const resolved = await (o.verifier as { recoverPublishing?: (j: typeof job, opts?: { originUnreachable?: boolean }) => Promise<'published' | 'requeue'> }).recoverPublishing?.(job, {
      originUnreachable: lookup.kind === 'unreachable',
    });
    if (resolved === 'published') {
      const changedFiles = job.squashSha ? await pathsOfCommit(o.config.repoPath, job.squashSha) : job.changedFiles;
      publishJob(o, job, { publishedSha: job.squashSha, verifiedSha: job.verifiedSha, changedFiles, ...NO_CLAIM, updatedAt: o.now() });
    } else {
      store.updateJob(job.jobId, { status: 'queued', ...NO_CLAIM, updatedAt: o.now() });
    }
  }

  // A queued job whose sealed commit is not in the clone and whose trailer is not on origin is lost. An unreachable
  // origin is not an answer: the job stays queued and a later pass decides it. See specs/crash-recovery "Startup on a fresh clone".
  for (const job of store.listJobs({ status: 'queued', applied: false })) {
    if (lookup.kind === 'unreachable') o.deferredJobs.add(job.jobId);
    else await dropIfCommitLost(o, job);
  }

  // Under verifier.mode remote, every verify ref on origin whose job has ended (applied, published, failed or dropped)
  // is deleted: refs a job ended without deleting, or a deletion that failed. With origin unreachable the sweep waits
  // for the next start. See specs/verifier-pool "Verify ref: deletion: sweep".
  if (remoteVerifier && lookup.kind !== 'unreachable') {
    try {
      await o.verifier.sweepVerifyRefs?.((jobId) => verifyJobEnded(store.getJob(jobId)));
    } catch (err) {
      o.log.warn('recovery: the verify ref sweep did not run; tried again at the next start', { err: String(err) });
    }
  }

  // Milestone tags: re-create idempotently for submitted gated milestones lacking the marker.
  for (const [id, entry] of o.overlay()) {
    const node = o.graph().nodes.get(id);
    if (!node || node.kind !== 'milestone' || entry.status.kind !== 'submitted') continue;
    if (store.getKv(`tagged:${id}:${entry.reviewVersion}`)) continue;
    if (entry.integrationSha) {
      // Never throws: a tag held at another sha is recorded once as a conflict. See specs/integration-pipeline "Milestone tag conflicts never throw".
      const result = await tagSafely(o, id, entry.reviewVersion, entry.integrationSha);
      store.setKv(`tagged:${id}:${entry.reviewVersion}`, entry.integrationSha);
      if (result) recordTagPush(o, id, entry.reviewVersion, entry.integrationSha, result);
    }
  }

  // Sweep stray worktrees.
  const liveIds = new Set(store.listLaunches({ status: ['preparing', 'claimable', 'launching', 'live'] }).map((l) => l.launchId));
  const registered = new Set(await workspace.listWorktrees());
  for (const id of registered) {
    if (liveIds.has(id)) continue;
    const l = store.getLaunch(id);
    if (l && (await workspace.remove(l)) === false) o.pendingRemovals.add(l.launchId);
  }
  // An ended launch of a done task whose removal was cut short (a crash between publish and removal, a removal that
  // failed) may have left its directory with no registration the sweep above sees: remove it too.
  // See specs/crash-recovery "Worktrees of done tasks removed at startup".
  for (const l of store.listLaunches({ status: ['ended', 'revoked'] })) {
    if (registered.has(l.launchId) || o.entry(l.taskId).status.kind !== 'done') continue;
    if (!existsSync(l.worktree)) continue;
    if ((await workspace.remove(l)) === false) {
      o.pendingRemovals.add(l.launchId);
      o.log.warn('recovery: worktree of a done task left behind; retried on the next tick', { taskId: l.taskId, launchId: l.launchId, worktree: l.worktree });
    }
  }

  // Launches recovery ended above (a lost claim, a parked launch that could not be prepared) were in flight at the first
  // scan; their branches join the lost refs now, so a later revision does not name them.
  await scrubLostRefs(o, judged);
}

/**
 * End a claimed launch whose worktree is gone. A running task is retried at no cost. A waiting task whose answer has
 * arrived is retried with the answer in its brief; one still unanswered stays waiting, and its answer retries it then.
 * See specs/crash-recovery "Waiting claim with a lost worktree".
 */
function endLostClaim(o: Orchestrator, launch: Launch): void {
  const entry = o.entry(launch.taskId);
  const message = `the worktree of claimed launch ${launch.launchId} is gone (a fresh clone); retried without waiting for lease expiry`;
  let outcome = 'retried' as 'retried' | 'retriedWithAnswer' | 'waitingForAnswer';
  o.store.transaction(() => {
    o.endLaunch(launch, 'worktreeLost', { workerId: launch.worker?.id });
    if (entry.status.kind === 'running') {
      o.fail(launch.taskId, { kind: 'worktreeLost', message, detail: { launchId: launch.launchId, workerId: launch.worker?.id } }, 'orchestrator', 'worktreeLost');
    } else if (entry.status.kind === 'waiting' && entry.status.answer !== undefined) {
      const { question, answer } = entry.status;
      o.transition(launch.taskId, { kind: 'blocked', reason: { ...question, answer } }, 'orchestrator', 'maxWaitOrDead');
      o.unblock(launch.taskId, { answer });
      outcome = 'retriedWithAnswer';
    } else if (entry.status.kind === 'waiting') {
      outcome = 'waitingForAnswer';
    }
  });
  o.log.warn(
    outcome === 'waitingForAnswer'
      ? 'recovery: claimed launch lost its worktree; the task keeps waiting, and its answer retries it'
      : 'recovery: claimed launch lost its worktree; task retried',
    { taskId: launch.taskId, launchId: launch.launchId, outcome },
  );
}

/** Fail a parked launch's task at no cost when its worktree cannot be prepared again: its base is not in the clone, or preparing threw. */
function failUnpreparable(o: Orchestrator, launch: Launch, baseLost: boolean, error: string | undefined): void {
  const message = baseLost
    ? `base commit ${launch.baseSha} of parked launch ${launch.launchId} is not in the clone (lost with the previous clone); retried from the current integration head without spending an attempt`
    : `the worktree of parked launch ${launch.launchId} could not be prepared again (${error ?? 'unknown error'}); retried without spending an attempt`;
  const detail = { launchId: launch.launchId, baseSha: launch.baseSha, ...(baseLost ? { baseLost: true } : {}), ...(error !== undefined ? { error } : {}) };
  o.store.transaction(() => {
    o.endLaunch(launch, baseLost ? 'baseLost' : 'prepareFailed', detail);
    o.fail(launch.taskId, { kind: 'worktreeLost', message, detail }, 'orchestrator', 'worktreeLost');
  });
  o.log.warn('recovery: parked launch could not be prepared again; task retried', { taskId: launch.taskId, ...detail });
}

type UnpreparedCause = 'worktreeLost' | 'neverPrepared' | 'otherCommand';

const UNPREPARED_TEXT: Record<UnpreparedCause, string> = {
  worktreeLost: 'worktree lost',
  neverPrepared: 'parked before the command was set',
  otherCommand: 'parked under another command',
};

/** Why the configured prepare command has not run for a parked launch, or undefined when it has. */
async function unpreparedCause(o: Orchestrator, launch: Launch, command: string): Promise<UnpreparedCause | undefined> {
  if (!(await o.workspace.exists(launch))) return 'worktreeLost';
  const prepared = o.store.listEvents({ kind: 'launch.prepared', launchId: launch.launchId });
  if (!prepared.length) return 'neverPrepared';
  if (prepared.at(-1)!.payload?.['command'] !== command) return 'otherCommand';
  return undefined;
}

/**
 * End a parked launch the prepare command has not run for, with `notPrepared`, and fail its task at no cost, so
 * admission makes the launch again and the command runs for it. A claim may have landed during the awaits before: the
 * row and the task are read again, and nothing happens unless the row is still parked for a running task.
 */
function endUnprepared(o: Orchestrator, launch: Launch, cause: UnpreparedCause): boolean {
  const current = o.store.getLaunch(launch.launchId);
  const entry = o.entry(launch.taskId);
  if (current?.status !== 'claimable' || entry.status.kind !== 'running' || entry.lease?.launchId !== launch.launchId) return false;
  const message = `parked launch ${launch.launchId} is made again because the prepare command had not run for it (${UNPREPARED_TEXT[cause]}); nothing was wrong with the task and no attempt is spent`;
  const detail = { launchId: launch.launchId, notPrepared: cause };
  o.store.transaction(() => {
    o.endLaunch(current, 'notPrepared', detail);
    o.fail(launch.taskId, { kind: 'worktreeLost', message, detail }, 'orchestrator', 'worktreeLost');
  });
  o.log.warn('recovery: the prepare command had not run for a parked launch; it is made again', { taskId: launch.taskId, ...detail });
  return true;
}

/**
 * A failed or kept launch's work sits where its launch ran: in the clone for a local launch, on origin for a remote one, which
 * the daemon's clone never holds. A remote launch's branch is lost only when one origin read confirms it has none; an
 * unreadable origin keeps it. Covers carried contexts and failed verdicts the tick has not applied yet. See
 * specs/crash-recovery "Failed work survives a fresh clone while origin holds it".
 */
async function judgeRemoteFailedWork(o: Orchestrator, contexts: AttemptContext[]): Promise<Map<string, boolean>> {
  const ids = new Set<string>();
  for (const c of contexts) {
    if (c.failedWork) ids.add(c.failedWork.priorLaunchId);
    if (c.interrupted) ids.add(c.interrupted.priorLaunchId);
  }
  for (const j of unappliedFailedJobs(o)) ids.add(j.launchId);
  const branches = [...ids].map((id) => o.store.getLaunch(id)).filter((l): l is Launch => l !== undefined && accessOf(l) === 'remote').map((l) => l.branch);
  const lost = new Map<string, boolean>();
  if (!branches.length || !o.origin) return lost;
  const tips = await o.origin.branchTips(branches).catch(() => undefined);
  for (const b of branches) lost.set(b, tips !== undefined && !tips.has(b));
  return lost;
}

/** Failed check verdicts the tick has not applied yet: the retry they cause will name the launch's sealed work. */
function unappliedFailedJobs(o: Orchestrator): VerifierJob[] {
  return o.store.listJobs({ applied: false }).filter((j) => j.status === 'failed' && ['checkFailed', 'checkTimeout'].includes(j.failureKind ?? 'checkFailed'));
}

/**
 * Find the launch branches and context commits the clone lacks (a fresh clone: launch branches live only in the clone)
 * and rewrite every stored attempt context that names one, recording each rewrite as `recovery.workLost`. The refs found
 * stay in `o.lostRefs`, so a context composed later (a reopen's revision) does not name them either. Only a git
 * workspace is inspected. See specs/crash-recovery "Context naming lost work".
 */
async function scrubLostRefs(o: Orchestrator, judged?: Map<string, boolean>): Promise<Map<string, boolean>> {
  if (!(o.workspace instanceof GitWorkspace)) return judged ?? new Map();
  const repo = o.workspace.repo;
  const heads = await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads'], { allowFail: true });
  if (heads.code !== 0) return judged ?? new Map();
  const present = new Set(heads.stdout.split('\n').map((l) => l.trim()).filter(Boolean));
  // A launch still in flight gets its branch made again when it is prepared; only an ended launch's branch is lost.
  const inFlight = new Set(o.store.listLaunches({ status: ['preparing', 'claimable', 'launching', 'live'] }).map((l) => l.branch));
  for (const l of o.store.listLaunches({})) {
    if (!inFlight.has(l.branch) && !present.has(`refs/heads/${l.branch}`)) o.lostRefs.add(l.branch);
  }
  const carried = [...o.overlay()].filter(([, e]) => e.carry);
  const parked: AttemptContext[] = [];
  for (const l of o.store.listLaunches({ status: 'claimable' })) {
    const c = cachedContext(l);
    if (c) parked.push(c);
  }
  const contexts = [...carried.map(([, e]) => e.carry!), ...parked];
  const shas = new Set<string>();
  const remoteLaunch = (id: string | undefined): boolean => {
    const l = id ? o.store.getLaunch(id) : undefined;
    return l !== undefined && accessOf(l) === 'remote';
  };
  for (const c of contexts) {
    const kept = remoteLaunch(c.interrupted?.priorLaunchId) ? [] : [c.interrupted?.headSha, c.interrupted?.wipCommit];
    for (const sha of [...kept, c.revision?.priorPublishedSha]) if (sha) shas.add(sha);
  }
  for (const sha of shas) if (await commitMissing(repo, sha)) o.lostRefs.add(sha);
  for (const c of contexts) {
    const w = c.failedWork;
    const l = w && o.store.getLaunch(w.priorLaunchId);
    if (w && !(l && accessOf(l) === 'remote') && (await commitMissing(repo, w.sealedSha))) o.lostRefs.add(w.sealedSha);
  }
  for (const j of unappliedFailedJobs(o)) {
    const l = o.store.getLaunch(j.launchId);
    if (l && accessOf(l) !== 'remote' && (await commitMissing(repo, j.sealedSha))) o.lostRefs.add(j.sealedSha);
  }
  const remote = judged ?? (await judgeRemoteFailedWork(o, contexts));
  for (const [branch, lost] of remote) if (lost) o.lostRefs.add(branch); else o.lostRefs.delete(branch);
  if (!o.lostRefs.size) return remote;
  for (const [id, e] of carried) {
    const { carry, lost } = scrubCarry(e.carry, (ref) => o.lostRefs.has(ref));
    if (!lost) continue;
    o.store.transaction(() => {
      o.store.setEntry(id, { ...o.entry(id), carry, updatedAt: o.now() });
      for (const part of lost) o.store.appendEvent({ kind: 'recovery.workLost', taskId: id, payload: { ...part } }, o.now());
    });
    o.log.warn('recovery: context named work lost with the previous clone; rewritten', { taskId: id, lost });
  }
  return remote;
}

/**
 * A parked launch whose brief names a lost ref is briefed again from the scrubbed context; every other brief stays as it
 * was written, since a launch parked before a settings change keeps its text. Judged from the brief itself, so a stop
 * between the scrub and this refresh is repaired at the next start. A local brief that cannot be read is left to the
 * artifact check that follows.
 */
async function refreshParkedBrief(o: Orchestrator, launch: Launch): Promise<void> {
  if (!scrubCarry(cachedContext(launch), (ref) => o.lostRefs.has(ref)).lost) return;
  if (accessOf(launch) === 'remote') {
    const r = remoteBrief(o, launch, {});
    o.store.updateLaunch(launch.launchId, { briefJson: r.briefJson, briefMarkdown: r.briefMarkdown });
    return;
  }
  await o.restoreSourceBrief(launch.launchId);
}

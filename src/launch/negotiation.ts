/**
 * Negotiated pull claims (provider-profile-equivalence task 3.1): the request protocol (`executionProfile` and
 * `claimKey`, with the graph and policy revisions the worker last saw) and the durable pending-binding record a
 * reservation writes on the launch document. See openspec/changes/provider-profile-equivalence design §4–§6 and the
 * pull-runner delta "Negotiated claim execution profile", "Atomic negotiation reservation", and "Claim: request fields".
 *
 * Everything here is pure: parsing and checking take the request and the run's facts and return a refusal or a value.
 * The orchestrator calls them before it reads or writes any launch, so a refused request changes nothing. Exclusive
 * reservation races and idempotency (3.2), artifact rebuilding (3.3), completion, expiry rollback and recovery (3.4),
 * and mode-change guards (3.5) build on this record.
 */
import { timingSafeEqual } from 'node:crypto';
import { secretHash } from '../agent/auth.js';
import { CLAIM_KEY_MAX, CLAIM_KEY_MIN } from '../verify/claims.js';
import {
  canonicalJson,
  contentDigest,
  EXECUTION_PROFILE_PROTOCOL,
  parseExecutionProfile,
  type EffectiveProfile,
  type ExecutionProfile,
  type ProfileEquivalencePolicy,
  type ResolutionResult,
  type SourceProfile,
  type TranslationWarning,
} from '../runner/equivalence.js';
import { templateEffortConflict } from '../runner/command.js';
import type { CommitPolicy, Effort, RunnerKind } from '../runner/selection.js';

/** A refusal: the HTTP status and a body with a stable `code`. Nothing has been written when one is returned. */
export interface NegotiationRefusal {
  status: 400 | 404 | 409;
  body: { ok: false; code: NegotiationCode; error: string; field?: string; [k: string]: unknown };
}

/**
 * Stable refusal codes:
 * - `invalidNegotiation` (400): a malformed field, `executionProfile` without `claimKey` or the reverse, an invalid
 *   inventory identity, a digest that does not match the profile, or a profile runner outside the request's filter.
 * - `negotiationUnavailable` (409): the run is not in pull mode or `runner.profileEquivalence.mode` is off.
 * - `staleGraph` / `stalePolicy` (409): the revision the worker sent is not the one in force.
 * - `disallowedTarget` (409): an inventory entry names a route or author outside `allowedTargets`.
 * - `workerHoldsLaunch`, `claimNotOwned`, `profileChanged`, `reserved`, `ineligible`, `notClaimable` (409) and
 *   `nothingEligible` (404) are the orchestrator's answers once the request itself is valid.
 */
export type NegotiationCode =
  | 'invalidNegotiation'
  | 'negotiationUnavailable'
  | 'staleGraph'
  | 'stalePolicy'
  | 'disallowedTarget'
  | 'workerHoldsLaunch'
  | 'claimNotOwned'
  | 'profileChanged'
  | 'reserved'
  | 'ineligible'
  | 'notClaimable'
  | 'nothingEligible';

export const refusal = (status: NegotiationRefusal['status'], code: NegotiationCode, error: string, extra: Record<string, unknown> = {}): NegotiationRefusal => ({
  status,
  body: { ok: false, code, error, ...extra },
});

/** A validated negotiation request. The claim key itself is never kept: only its hash. */
export interface NegotiationRequest {
  executionProfile: ExecutionProfile;
  keyHash: string;
  /** The revisions the worker's preview saw; each, when sent, must equal the one in force. */
  expected: { graphRev?: string; policyDigest?: string };
}

/** The raw request fields, as the claims route passes them through. */
export interface NegotiationFields {
  executionProfile?: unknown;
  claimKey?: unknown;
  graphRev?: unknown;
  policyDigest?: unknown;
}

const REVISION = /^[A-Za-z0-9:._-]{1,128}$/;

/** True when the request asks for negotiation at all; a request with none of the fields keeps the exact claim path untouched. */
export function isNegotiating(f: NegotiationFields): boolean {
  return f.executionProfile !== undefined || f.claimKey !== undefined;
}

/**
 * Validate the negotiation fields together. `executionProfile` and `claimKey` are both required once either is sent;
 * `graphRev` and `policyDigest` are optional and cannot be sent without them. A refusal names the field.
 */
export function parseNegotiation(f: NegotiationFields): { ok: true; value: NegotiationRequest | undefined } | { ok: false; refusal: NegotiationRefusal } {
  if (!isNegotiating(f)) {
    for (const k of ['graphRev', 'policyDigest'] as const) {
      if (f[k] !== undefined) return { ok: false, refusal: refusal(400, 'invalidNegotiation', `${k} is only meaningful with executionProfile and claimKey`, { field: k }) };
    }
    return { ok: true, value: undefined };
  }
  if (f.executionProfile === undefined) return { ok: false, refusal: refusal(400, 'invalidNegotiation', 'a negotiated claim sends executionProfile with its claimKey', { field: 'executionProfile' }) };
  if (f.claimKey === undefined) return { ok: false, refusal: refusal(400, 'invalidNegotiation', 'a negotiated claim sends claimKey with its executionProfile', { field: 'claimKey' }) };
  const key = f.claimKey;
  if (typeof key !== 'string' || key.length < CLAIM_KEY_MIN || key.length > CLAIM_KEY_MAX || key.trim() !== key) {
    return { ok: false, refusal: refusal(400, 'invalidNegotiation', `claimKey must be a string of ${CLAIM_KEY_MIN} to ${CLAIM_KEY_MAX} characters without surrounding whitespace`, { field: 'claimKey' }) };
  }
  const parsed = parseProfileField(f.executionProfile);
  if (!parsed.ok) return parsed;
  const expected: NegotiationRequest['expected'] = {};
  for (const k of ['graphRev', 'policyDigest'] as const) {
    const v = f[k];
    if (v === undefined) continue;
    if (typeof v !== 'string' || !REVISION.test(v)) return { ok: false, refusal: refusal(400, 'invalidNegotiation', `${k} must be a revision string`, { field: k }) };
    expected[k] = v;
  }
  return { ok: true, value: { executionProfile: parsed.value, keyHash: secretHash(key), expected } };
}

/**
 * Validate an `executionProfile` field on its own: the protocol this daemon speaks, then the profile schema and its
 * digest. Shared by the negotiated claim and the read-only claims preview, which takes no claim key. A refusal names
 * the field.
 */
export function parseProfileField(p: unknown): { ok: true; value: ExecutionProfile } | { ok: false; refusal: NegotiationRefusal } {
  if (p === null || typeof p !== 'object' || Array.isArray(p)) return { ok: false, refusal: refusal(400, 'invalidNegotiation', 'executionProfile must be an object', { field: 'executionProfile' }) };
  const protocol = (p as Record<string, unknown>)['protocol'];
  if (protocol !== EXECUTION_PROFILE_PROTOCOL) {
    return {
      ok: false,
      refusal: refusal(400, 'invalidNegotiation', `executionProfile.protocol ${JSON.stringify(protocol)} is not supported; this daemon speaks protocol ${EXECUTION_PROFILE_PROTOCOL}`, {
        field: 'executionProfile.protocol',
        protocols: [EXECUTION_PROFILE_PROTOCOL],
      }),
    };
  }
  const parsed = parseExecutionProfile(p);
  if (!parsed.ok) {
    const first = parsed.issues[0]!;
    return {
      ok: false,
      refusal: refusal(400, 'invalidNegotiation', `executionProfile is invalid: ${parsed.issues.map((i) => `${i.path || '(root)'}: ${i.message}`).join('; ')}`, {
        field: `executionProfile${first.path ? `.${first.path}` : ''}`,
        issues: parsed.issues,
      }),
    };
  }
  return { ok: true, value: parsed.value };
}

/** The run's facts a negotiated request is checked against. */
export interface NegotiationContext {
  /** The request's runner filter; undefined means any kind. */
  kinds: readonly RunnerKind[] | undefined;
  mode: 'spawn' | 'pull' | 'mixed';
  policy: ProfileEquivalencePolicy;
  policyDigest: string;
  graphRev: string;
}

const routeKey = (t: { runner: string; servingProvider?: string; endpointPolicy?: string }): string => `${t.runner}|${t.servingProvider ?? ''}|${t.endpointPolicy ?? ''}`;

/**
 * Check a validated request against the run, in order: the runner filter, the mode gate, the revisions, then the
 * allowed-target policy for every inventory entry. Each entry is authorized on its own: one allowed author behind a
 * gateway never authorizes another, and an inventory can narrow the run's targets but never widen them.
 */
export function checkNegotiation(req: Pick<NegotiationRequest, 'executionProfile' | 'expected'>, ctx: NegotiationContext): NegotiationRefusal | undefined {
  const p = req.executionProfile;
  const filter = checkRunnerFilter(req, ctx.kinds);
  if (filter) return filter;
  if (ctx.mode !== 'pull') {
    return refusal(409, 'negotiationUnavailable', `negotiated claims require pull mode; this run is in ${ctx.mode} mode, so claim without executionProfile for exact work`, { mode: ctx.mode });
  }
  if (ctx.policy.mode !== 'pull-equivalent') {
    return refusal(409, 'negotiationUnavailable', 'runner.profileEquivalence is off; claim without executionProfile for exact work', { mode: ctx.mode, policyMode: ctx.policy.mode });
  }
  if (req.expected.graphRev !== undefined && req.expected.graphRev !== ctx.graphRev) {
    return refusal(409, 'staleGraph', `graph revision ${req.expected.graphRev} is not the one in force; preview again`, { field: 'graphRev', graphRev: ctx.graphRev });
  }
  if (req.expected.policyDigest !== undefined && req.expected.policyDigest !== ctx.policyDigest) {
    return refusal(409, 'stalePolicy', `policy ${req.expected.policyDigest} is not the one in force; preview again`, { field: 'policyDigest', policyDigest: ctx.policyDigest });
  }
  const allowed = new Set(ctx.policy.allowedTargets.map((t) => `${routeKey(t)}|${t.provider}`));
  for (const [i, e] of p.inventory.entries()) {
    if (!allowed.has(`${routeKey(e)}|${e.author}`)) {
      const route = e.runner === 'opencode' ? `opencode via ${e.servingProvider ?? '?'}/${e.endpointPolicy ?? '?'}` : e.runner;
      return refusal(409, 'disallowedTarget', `executionProfile.inventory.${i}: ${e.author} on ${route} is not an allowed target of this run`, { field: `executionProfile.inventory.${i}` });
    }
  }
  return undefined;
}

/** The first check of `checkNegotiation`, on its own: the profile's runner must be inside the request's runner filter. */
export function checkRunnerFilter(req: Pick<NegotiationRequest, 'executionProfile'>, kinds: readonly RunnerKind[] | undefined): NegotiationRefusal | undefined {
  const p = req.executionProfile;
  if (kinds !== undefined && !kinds.includes(p.runner)) {
    return refusal(400, 'invalidNegotiation', `executionProfile.runner ${p.runner} is outside this request's runner filter ${kinds.join(', ')}`, { field: 'executionProfile.runner' });
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// The pending-binding record

/** The bound target as it will execute: the effective profile plus the target runner's commit policy. */
export interface BindingTarget extends Omit<EffectiveProfile, 'effort'> {
  effort: Effort | null;
  commitPolicy: CommitPolicy;
}

/**
 * The durable reservation a negotiated claim writes on its launch document before any artifact is rebuilt. While it is
 * `pending` and unexpired, no other claim and no spawn pass takes the launch. `keyHash` is the SHA-256 hex of the
 * claim key and is never served or written to an event; `publicBinding` drops it.
 */
export interface PendingBinding {
  state: 'pending';
  /** The retry receipt: stable for this reservation. */
  bindingId: string;
  workerId: string;
  attachment?: string;
  /** Session identity pinned to a native Codex reservation. */
  nativeCoordinator?: string;
  access: 'local' | 'remote';
  keyHash: string;
  /**
   * The SHA-256 hex of the bearer credential the reserving request presented (task 3.2); absent when it presented none,
   * as in laptop mode. A repeat must present the same credential. Never served or written to an event.
   */
  credentialHash?: string;
  protocol: number;
  executionProfileDigest: string;
  /** `exact`: a matching worker gets the source selection; `translated`: the matrix chose another profile. */
  outcome: 'exact' | 'translated';
  /** The captured source profile; absent only for an exact binding of an unregistered model. */
  source?: SourceProfile;
  target: BindingTarget;
  ruleId?: string;
  effortRuleId?: string;
  warning?: TranslationWarning;
  matrix: string;
  matrixDigest: string;
  policyDigest: string;
  graphRev: string;
  reservedAt: number;
  /** After this the reservation no longer excludes others (3.4 rolls it back). */
  expiresAt: number;
  /**
   * Task 3.3: the target artifacts staged for this reservation, recorded durably before they are promoted into place.
   * Digests only, never content: this record is served (`publicBinding`) and logged. Absent until staging succeeded.
   */
  artifacts?: BindingArtifacts;
  /**
   * Task 3.4: the durable promotion intent, written in its own transaction before the completion step touches the
   * worktree (removing stale runner files, renaming the staged brief over the source brief). While it is set the launch
   * is reserved whatever `expiresAt` says (`activeBinding`), so no exact claim or spawn pass can take it with a
   * half-promoted brief; the bind transaction clears it, and a rollback clears it only after the source brief is back.
   */
  promotion?: { revision: string; at: number };
  /**
   * Task 3.4: counted preparation failures of this reservation (a staging error, a missing worktree, a digest mismatch,
   * a gate refusal, an interrupted promotion). At `prepareFailureLimit` the reservation is rolled back.
   */
  failures?: { count: number; last: BindingFailureCode; at: number };
}

/**
 * Task 3.4: why a preparation try failed, as a stable code. The record is served with the receipt (`publicBinding`), so it
 * holds only the code: the detail (paths, error text) goes to the log and the operator-side event, never to a worker.
 */
export type BindingFailureCode = 'worktreeMissing' | 'stageFailed' | 'stagedUnreadable' | 'digestMismatch' | 'gateRefused' | 'promotionFailed' | 'promotionInterrupted' | 'settleFailed';

/**
 * Task 3.4: a target a launch's binding preparation failed for, kept on the launch row after the reservation was rolled
 * back for repeated failures. Until `until` no negotiated claim (nor the preview) binds that launch to that target, so a
 * worker's poll does not reserve, fail and roll back in a tight loop; other targets stay eligible. No secret.
 */
export interface BindingBackoff {
  target: string;
  reason: string;
  at: number;
  until: number;
}

/** The identity a backoff is kept for: the target runner, model and serving route. */
export const targetKeyOf = (t: Pick<BindingTarget, 'runner' | 'model' | 'servingProvider' | 'endpointPolicy'>): string => `${t.runner}|${t.model}|${t.servingProvider ?? ''}|${t.endpointPolicy ?? ''}`;

/** The backoff in force at `now` for a target on a launch, if any. */
export function backoffFor(launch: { bindingBackoff?: BindingBackoff[] }, target: BindingTarget, now: number): BindingBackoff | undefined {
  const key = targetKeyOf(target);
  return launch.bindingBackoff?.find((x) => x.target === key && x.until > now);
}

/**
 * Why a pending binding was rolled back (task 3.4), as `launch.bindingRolledBack` records it:
 * - `expired`: its reservation lifetime ran out before completion (the worker or the daemon went away);
 * - `preparationFailed`: its artifacts failed `prepareFailureLimit` times;
 * - `exactClaim`: an exact claim took the launch after the reservation had lapsed;
 * - `modeChanged` (task 3.5): the run is not in pull mode (a restart under another configured mode), so the binding
 *   can never complete and must not reach the spawn pass.
 * - `constraintsChanged` (task 3.6): the target no longer satisfies the launch's execution constraints
 *   (`executionConstraintRefusal`), for instance its runner's commit policy changed while the binding was pending.
 * Rollback never ends the launch or changes its task: launch id, token, attempts and lease owner stay.
 */
export type BindingRollbackReason = 'expired' | 'preparationFailed' | 'exactClaim' | 'modeChanged' | 'constraintsChanged';

/**
 * Task 3.5: a pending binding as a refused mode change names it. Public fields only: no claim-key or credential hash,
 * no token. `state` is the lifecycle state of docs/negotiated-binding-lifecycle.md.
 */
export interface ModeChangeBlocker {
  launchId: string;
  taskId: string;
  bindingId: string;
  workerId: string;
  state: 'reserved' | 'staged' | 'promoting';
  expiresAt: number;
}

/**
 * Task 3.5 (pull-runner delta "Binding and mode changes"): the pending bindings that refuse a change to a mode with a
 * spawn path (spawn or mixed). Every reservation still on a parked row counts, expired or not: the tick rolls an
 * expired one back within one pass, and until then refusing is the only answer that cannot hand a translated launch,
 * or a launch whose brief on disk is mid-promotion, to the spawn pass. A change to pull is never blocked.
 */
export function modeChangeBlockers(launches: ReadonlyArray<{ launchId: string; taskId: string; status: string; pendingBinding?: PendingBinding }>): ModeChangeBlocker[] {
  return launches
    .filter((l) => l.status === 'claimable' && l.pendingBinding?.state === 'pending')
    .map((l) => {
      const b = l.pendingBinding!;
      return { launchId: l.launchId, taskId: l.taskId, bindingId: b.bindingId, workerId: b.workerId, state: b.promotion ? 'promoting' : b.artifacts ? 'staged' : 'reserved', expiresAt: b.expiresAt };
    });
}

/**
 * Task 3.5 (pull-runner delta "Bound profile immutability"; model-selection delta "Launch selection fixed after
 * preparation"): why a launch may not be bound to a negotiated target, or undefined when it may. Only a new, portable,
 * never-claimed parked launch may finalize its execution profile:
 * - `previouslyClaimed`: the row was ever claimed, spawned, bound, reported or ended. Live, waiting, submitted and
 *   historical launches are never retargeted in place; a retry is a new launch that resolves again.
 * - `legacyLaunch`: the row was not parked as portable (`Launch.portable`): parked by a daemon before this version,
 *   while the policy was off, or in spawn or mixed mode. It stays exact-only until released and prepared again.
 */
export function retargetRefusal(launch: {
  status: string;
  portable?: true;
  worker?: unknown;
  binding?: unknown;
  pid?: number;
  spawnedAt?: number;
  reportedAt?: number;
  endedAt?: number;
}): { reason: 'previouslyClaimed' | 'legacyLaunch'; detail: string } | undefined {
  if (launch.status !== 'claimable' || launch.worker !== undefined || launch.binding !== undefined || launch.pid !== undefined || launch.spawnedAt !== undefined || launch.reportedAt !== undefined || launch.endedAt !== undefined) {
    return { reason: 'previouslyClaimed', detail: 'this launch was already claimed, spawned or bound; a launch is never retargeted in place, and only a new launch resolves again' };
  }
  if (launch.portable !== true) {
    return { reason: 'legacyLaunch', detail: 'this launch was parked before provider profile equivalence applied to it (an older daemon, the policy off, or a spawn or mixed run); it stays exact-only until it is released and prepared again' };
  }
  return undefined;
}

/**
 * Task 3.6 (pull-runner delta "Translation preserves execution constraints"): why a launch's execution constraints rule
 * a negotiated target out, or undefined when the target satisfies them. Negotiation never weakens a constraint to fit a
 * target: the launch keeps its access, and the target runs only under the commit policy its own runner is authorized
 * for now.
 * - `accessMismatch`: the claiming worker's access is not the launch's. A local launch is never handed to a remote
 *   worker or the reverse.
 * - `commitPolicyChanged`: the target's recorded commit policy is no longer the one its runner is authorized for (an
 *   operator changed the `commit` key or the Codex sandbox after the reservation). It is never re-derived in place.
 * - `remoteNeedsAgentCommit`: a remote launch is sealed through origin from the tip its worker pushed, so the agent
 *   must commit its own work. A target whose runner commits as the daemon cannot satisfy that push/seal contract (the
 *   same rule admission applies with the same reason), and is never turned into a local daemon commit.
 */
export type ConstraintReason = 'accessMismatch' | 'commitPolicyChanged' | 'remoteNeedsAgentCommit' | 'effortReintroduced' | 'coordinatorEnded';

export const commitKeyOf = (kind: RunnerKind): string => `runner.${kind === 'claude-code' ? 'claude' : kind}.commit`;

/**
 * Task 3.7 also adds `effortReintroduced`: the target omits effort (`effortAction: omit`) but the run's authorized
 * OpenCode command template (`opencodeCommand`) would still send one (`templateEffortConflict`). The route is refused
 * before execution rather than run with an effort the binding says it does not have. Checked only for omission
 * targets, so no other binding, and no exact, spawn or mixed launch, is affected.
 */
export function executionConstraintRefusal(c: {
  launchAccess: 'local' | 'remote';
  workerAccess?: 'local' | 'remote';
  target: Pick<BindingTarget, 'runner' | 'commitPolicy'> & Partial<Pick<BindingTarget, 'effortAction'>>;
  /** The commit policy the target's runner is authorized for now; the target's own when omitted. */
  authorizedCommitPolicy?: CommitPolicy;
  /** Task 3.7: the run's `runner.opencode.command` in force (unset: the built-in template). */
  opencodeCommand?: string;
}): { reason: ConstraintReason; detail: string } | undefined {
  const { target } = c;
  if (c.workerAccess !== undefined && c.workerAccess !== c.launchAccess) {
    return { reason: 'accessMismatch', detail: `this launch has ${c.launchAccess} access; a ${c.workerAccess} worker cannot be bound to it` };
  }
  if (c.authorizedCommitPolicy !== undefined && c.authorizedCommitPolicy !== target.commitPolicy) {
    return { reason: 'commitPolicyChanged', detail: `runner kind ${target.runner} is now authorized for commit policy ${c.authorizedCommitPolicy}, not the ${target.commitPolicy} this binding recorded (${commitKeyOf(target.runner)})` };
  }
  if (c.launchAccess === 'remote' && target.commitPolicy === 'daemon') {
    return {
      reason: 'remoteNeedsAgentCommit',
      detail: `runner kind ${target.runner} has commit policy daemon, and a remote worker must commit and push its own work for the seal through origin: this target cannot run a remote launch unless ${commitKeyOf(target.runner)} is agent`,
    };
  }
  if (target.effortAction === 'omit' && target.runner === 'opencode') {
    const conflict = templateEffortConflict(c.opencodeCommand);
    if (conflict) return { reason: 'effortReintroduced', detail: `this target has no adjustable effort and its binding omits it, but ${conflict} (runner.opencode.command); the route is refused rather than run with an effort` };
  }
  return undefined;
}

/**
 * Task 3.4: the boundaries between a binding's durable records and its effects on disk or on the wire, in order. The
 * orchestrator calls its fault hook at each one, so a test can stop the binding there (a crash) and restart; with
 * `ORCH_CRASH_AT` naming one the daemon exits there with code 137, as `src/crash.ts` does for its points.
 */
export const BINDING_FAULT_POINTS = [
  'binding.afterReserve',
  'binding.afterStageWrite',
  'binding.afterStageRecord',
  'binding.afterIntent',
  'binding.afterRemove',
  'binding.afterPromoteJson',
  'binding.afterPromote',
  'binding.afterBind',
  'binding.afterDeliver',
] as const;
export type BindingFaultPoint = (typeof BINDING_FAULT_POINTS)[number];

/** What the fault hook throws to stop a binding at a point, as a crash would; the binding code never catches it. */
export class BindingCrash extends Error {
  constructor(readonly point: BindingFaultPoint) {
    super(`binding crash at ${point}`);
    this.name = 'BindingCrash';
  }
}

/** Files a binding's staging or a rollback's restore can leave in `.orchestrator/`: staged briefs and atomic-write temporaries. */
export const isBindingScratch = (name: string): boolean => /^brief\.(json|md)\.(.+\.staged|.+\.tmp)$/.test(name);

/**
 * The record of a binding's rebuilt target artifacts (task 3.3). `digest` covers the target brief (JSON without its
 * token, and Markdown) and the target settings the claim response carries; `files` names the local files staged and
 * removed. Nothing here is a secret.
 */
export interface BindingArtifacts {
  /** The artifact revision: the binding id, so a repeat of the same reservation names the same revision. */
  revision: string;
  digest: string;
  stagedAt: number;
  access: 'local' | 'remote';
  /** Local only: the staged files, relative to the worktree's `.orchestrator/`, and the stale runner files removed. */
  staged?: string[];
  removed?: string[];
}

/** What a reservation records besides the resolver's answer. */
export interface BindingFacts {
  bindingId: string;
  workerId: string;
  attachment?: string;
  /** Session identity pinned to a native Codex reservation. */
  nativeCoordinator?: string;
  access: 'local' | 'remote';
  request: NegotiationRequest;
  /** The hash of the presented bearer credential (`credentialHashOf`), when one was presented. */
  credentialHash?: string;
  policy: ProfileEquivalencePolicy;
  policyDigest: string;
  matrixDigest: string;
  graphRev: string;
  now: number;
  ttlMs: number;
  commitPolicyFor: (kind: RunnerKind) => CommitPolicy;
}

/**
 * What a resolution binds for a negotiating worker: the outcome, the target as it will execute, and the provenance;
 * undefined when the resolution grants this worker nothing. The one eligibility rule shared by the claim's
 * reservation (`pendingBindingFor`) and the read-only preview (task 2.3): a translated profile, or an exact one for a
 * negotiating worker that matches the source. The gates' other exact answers belong to the exact claim path.
 */
export function bindingOf(
  r: ResolutionResult,
  profile: ExecutionProfile,
  commitPolicyFor: (kind: RunnerKind) => CommitPolicy,
): Pick<PendingBinding, 'outcome' | 'source' | 'target' | 'ruleId' | 'effortRuleId' | 'warning'> | undefined {
  if (r.outcome === 'translated') {
    return {
      outcome: 'translated',
      source: r.source,
      target: { ...r.effective, commitPolicy: commitPolicyFor(r.effective.runner) },
      ruleId: r.ruleId,
      ...(r.effortRuleId ? { effortRuleId: r.effortRuleId } : {}),
      warning: r.warning,
    };
  }
  if (r.outcome === 'exact' && r.basis === 'matching-worker') {
    const s = r.selection;
    const entry = profile.inventory.find((e) => e.model === s.model) ?? profile.inventory[0]!;
    return {
      outcome: 'exact',
      ...(r.source ? { source: r.source } : {}),
      target: {
        runner: s.runner,
        author: r.source?.author ?? entry.author,
        model: s.model,
        ...(entry.servingProvider !== undefined ? { servingProvider: entry.servingProvider } : {}),
        ...(entry.endpointPolicy !== undefined ? { endpointPolicy: entry.endpointPolicy } : {}),
        ...(entry.endpointPolicyDigest !== undefined ? { endpointPolicyDigest: entry.endpointPolicyDigest } : {}),
        ...(entry.deployment !== undefined ? { deployment: entry.deployment } : {}),
        effort: s.effort,
        effortControl: 'controlled',
        effortAction: 'preserve',
        ...(entry.adapterDigest !== undefined ? { adapterDigest: entry.adapterDigest } : {}),
        commitPolicy: commitPolicyFor(s.runner),
      },
    };
  }
  return undefined;
}

/** The record for a binding resolution, or undefined when the resolution grants this worker nothing. */
export function pendingBindingFor(r: ResolutionResult, f: BindingFacts): PendingBinding | undefined {
  const bound = bindingOf(r, f.request.executionProfile, f.commitPolicyFor);
  if (!bound) return undefined;
  return {
    state: 'pending',
    bindingId: f.bindingId,
    workerId: f.workerId,
    ...(f.attachment ? { attachment: f.attachment } : {}),
    ...(f.nativeCoordinator ? { nativeCoordinator: f.nativeCoordinator } : {}),
    access: f.access,
    keyHash: f.request.keyHash,
    ...(f.credentialHash ? { credentialHash: f.credentialHash } : {}),
    protocol: f.request.executionProfile.protocol,
    executionProfileDigest: f.request.executionProfile.digest,
    ...bound,
    matrix: f.policy.matrix,
    matrixDigest: f.matrixDigest,
    policyDigest: f.policyDigest,
    graphRev: f.graphRev,
    reservedAt: f.now,
    expiresAt: f.now + f.ttlMs,
  };
}

/**
 * A pending binding that still excludes other claims and the spawn pass at `now`: unexpired, or (task 3.4) mid-promotion
 * whatever its expiry, since its brief may already be the target's until completion or rollback settles it.
 */
export function activeBinding(launch: { pendingBinding?: PendingBinding }, now: number): PendingBinding | undefined {
  const b = launch.pendingBinding;
  return b && b.state === 'pending' && (b.expiresAt > now || b.promotion !== undefined) ? b : undefined;
}

/** A pending binding inside its reservation lifetime: the only kind that may be staged or completed (task 3.4). */
export function unexpiredBinding(launch: { pendingBinding?: PendingBinding }, now: number): PendingBinding | undefined {
  const b = launch.pendingBinding;
  return b && b.state === 'pending' && b.expiresAt > now ? b : undefined;
}

/** The record as it may be served or logged: everything but the claim-key and credential hashes. */
export function publicBinding<B extends PendingBinding | BoundBinding>(b: B): Omit<B, 'keyHash' | 'credentialHash'> {
  const { keyHash: _keyHash, credentialHash: _credentialHash, ...rest } = b;
  return rest;
}

/** Whether a validated request presents the reservation's claim key: its hash, compared in constant time. */
export function sameKey(b: Pick<PendingBinding, 'keyHash'>, req: Pick<NegotiationRequest, 'keyHash'>): boolean {
  return sameHash(b.keyHash, req.keyHash);
}

const sameHash = (x: string, y: string): boolean => {
  const a = Buffer.from(x, 'hex');
  const c = Buffer.from(y, 'hex');
  return a.length === 32 && c.length === 32 && timingSafeEqual(a, c);
};

// ---------------------------------------------------------------------------------------------------------------
// Ownership of a negotiated binding (task 3.2)

/**
 * A negotiated binding after its first successful claim: the reservation's record, frozen. Task 3.4 writes it as
 * `Launch.binding` (with `completeBinding`) in the same transaction that clears `pendingBinding` and makes the launch
 * live; from then on the runner, model, effort action and commit policy it names are immutable. It keeps the claim-key
 * and credential hashes, so only the reserving worker retrieves the launch again; `publicBinding` drops both.
 */
export interface BoundBinding extends Omit<PendingBinding, 'state' | 'expiresAt' | 'promotion'> {
  state: 'bound';
  boundAt: number;
  /**
   * Task 3.4: when the owner was first answered 200 with the launch token. Until then the token has not been handed
   * over, so a lease that lapses with no agent call releases the launch without spending an attempt.
   */
  deliveredAt?: number;
}

/** The bound record for a completed reservation; everything the reservation chose is carried over unchanged. */
export function completeBinding(p: PendingBinding, now: number): BoundBinding {
  const { state: _state, expiresAt: _expiresAt, promotion: _promotion, ...rest } = p;
  return { ...rest, state: 'bound', boundAt: now };
}

/**
 * Task 3.4: a bound launch whose token never reached its worker: no 200 was served for it and no agent call has used
 * it. A lease lapse of such a launch spends no attempt.
 */
export function undelivered(launch: { binding?: BoundBinding; lastSignal?: string }): boolean {
  return launch.binding !== undefined && launch.binding.deliveredAt === undefined && (launch.lastSignal === undefined || launch.lastSignal === 'claimed');
}

/** The hash a binding records for a presented bearer credential; none for an empty one (laptop mode), never a hash of ''. */
export function credentialHashOf(bearer: string | undefined): string | undefined {
  return typeof bearer === 'string' && bearer !== '' ? secretHash(bearer) : undefined;
}

/** Both absent (no credential at reservation and none now) match; one absent refuses; else compared in constant time. */
export function sameCredential(b: Pick<PendingBinding, 'credentialHash'>, credentialHash: string | undefined): boolean {
  if (b.credentialHash === undefined && credentialHash === undefined) return true;
  if (b.credentialHash === undefined || credentialHash === undefined) return false;
  return sameHash(b.credentialHash, credentialHash);
}

/**
 * The negotiated record that owns a launch, whatever its state: a completed `binding`, or a `pendingBinding` (expired
 * or not). A live launch carrying either is negotiated-owned, so an exact (legacy-shaped) re-claim never returns its
 * token: this fails closed even if a live row kept its reservation record.
 */
export function negotiatedRecord(launch: { binding?: BoundBinding; pendingBinding?: PendingBinding }): BoundBinding | PendingBinding | undefined {
  return launch.binding ?? launch.pendingBinding;
}

/**
 * Whether a repeated negotiated request owns a binding: the same credential and claim key (one answer for either
 * mismatch, so a caller cannot tell which one it got wrong), then the same execution-profile digest. Undefined when it
 * owns it; nothing is written either way. See the pull-runner delta "Negotiated claim idempotency".
 */
export function ownershipRefusal(
  b: PendingBinding | BoundBinding,
  req: NegotiationRequest,
  credentialHash: string | undefined,
  launch: { launchId: string; taskId: string },
  caller?: { attachment?: string; nativeCoordinator?: string },
): NegotiationRefusal | undefined {
  const credentialOk = sameCredential(b, credentialHash);
  const keyOk = sameKey(b, req);
  const sameCoordinator = b.nativeCoordinator === caller?.nativeCoordinator
    && (!b.nativeCoordinator || b.attachment === caller?.attachment);
  if (!credentialOk || !keyOk || !sameCoordinator) {
    return refusal(409, 'claimNotOwned', `worker ${b.workerId} has a negotiated binding for ${launch.taskId}; a repeated claim must present the credential and claimKey of the first`, {
      launchId: launch.launchId,
    });
  }
  if (b.executionProfileDigest !== req.executionProfile.digest) {
    return refusal(409, 'profileChanged', `the negotiated binding for ${launch.taskId} was made for execution profile ${b.executionProfileDigest}; it is not replaced`, {
      launchId: launch.launchId,
      executionProfileDigest: b.executionProfileDigest,
    });
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Target artifacts (task 3.3)

/**
 * The runner-specific files a launch's `.orchestrator/` directory can hold besides the brief: the Claude Code MCP
 * config, the Codex shim environment and the OpenCode per-launch config. Each carries a runner's settings and the
 * launch token, so a negotiated binding removes every one that is not its target's before handover; the target's own
 * file is written by the worker loop from the claim response.
 */
export const RUNNER_ARTIFACT_FILES: Readonly<Record<RunnerKind, readonly string[]>> = {
  'claude-code': ['mcp.json'],
  codex: ['shim.env'],
  opencode: ['opencode.json'],
};

/** The staged name of a brief file for one artifact revision: renamed into place only at completion. */
export const stagedName = (file: 'brief.json' | 'brief.md', revision: string): string => `${file}.${revision}.staged`;

/** The launch fields a binding fixes: the target's runner, model, controlled effort (absent for an omission) and commit policy. */
export function boundFields(target: BindingTarget): { runner: RunnerKind; model: string; effort: Effort | undefined; commitPolicy: CommitPolicy } {
  return { runner: target.runner, model: target.model, effort: target.effort ?? undefined, commitPolicy: target.commitPolicy };
}

/** A launch as its binding executes it: the source row with the target's runner, model, effort and commit policy. */
export function boundView<L extends { runner?: RunnerKind; model?: string; effort?: Effort; commitPolicy?: CommitPolicy }>(launch: L, target: BindingTarget): L {
  const f = boundFields(target);
  const out: L = { ...launch, runner: f.runner, model: f.model, commitPolicy: f.commitPolicy };
  if (f.effort === undefined) delete out.effort;
  else out.effort = f.effort;
  return out;
}

/**
 * Task 3.7 (model-selection delta "Explicit effort omission"): whether a binding record is an omission binding, the
 * only kind whose final effort is absent. Keyed on the recorded action, never on a missing effort: a legacy row without
 * an effort keeps its historical meaning.
 */
export function isOmissionBinding(b: { target: Pick<BindingTarget, 'effortAction'> } | undefined): boolean {
  return b?.target.effortAction === 'omit';
}

/**
 * Task 3.7: every way a binding record breaks the omission contract. A null effective effort is allowed exactly when
 * the target is an OpenCode target whose control is unadjustable, the action is `omit`, the record names the exact rule
 * that authorized it, the captured source keeps the requested level, and the warning records the loss as omitted.
 * Conversely an `omit` action or an unadjustable control never carries a level. Empty when the record is consistent.
 */
export function omissionRecordProblems(b: Pick<PendingBinding, 'target' | 'source' | 'ruleId' | 'effortRuleId' | 'warning'>): string[] {
  const t = b.target;
  const omit = t.effortAction === 'omit';
  const out: string[] = [];
  if ((t.effort === null) !== omit) out.push(`effective effort ${String(t.effort)} with effort action ${t.effortAction}`);
  if (omit !== (t.effortControl === 'unadjustable')) out.push(`effort control ${t.effortControl} with effort action ${t.effortAction}`);
  if (!omit) return out;
  if (t.runner !== 'opencode') out.push(`an omission binding targets ${t.runner}; only an OpenCode target may omit effort`);
  if (b.source?.effort === undefined) out.push('an omission binding does not keep the requested source effort');
  if ((b.effortRuleId ?? b.ruleId) === undefined) out.push('an omission binding names no exact rule');
  if (b.warning && (b.warning.effortLoss?.direction !== 'omitted' || b.warning.effortLoss.effective !== null)) out.push('the warning does not record the effort as omitted');
  return out;
}

/**
 * Task 3.7: the runner settings block a claim response of an omission binding carries. The run's `runner.opencode`
 * keys include a default `effort` for exact launches; an omission launch has none, so the block drops it and a worker
 * loop cannot read a default back in. Any other launch gets the settings unchanged.
 */
export function omissionSafeSettings<S extends { effort?: unknown }>(settings: S, b: { target: Pick<BindingTarget, 'effortAction'> } | undefined): S {
  if (!isOmissionBinding(b) || !('effort' in settings)) return settings;
  const out = { ...settings };
  delete out.effort;
  return out;
}

/**
 * What a rebuilt brief states about its binding: the source and effective profiles, the rule, the policy and the
 * warning, never a hash or a credential. The brief JSON carries it as `binding`, and its Markdown as an
 * "Execution profile" section, so the worker reads the same warning as the claim response.
 */
export interface BriefBinding {
  bindingId: string;
  outcome: 'exact' | 'translated';
  source?: SourceProfile;
  effective: BindingTarget;
  ruleId?: string;
  effortRuleId?: string;
  matrix: string;
  matrixDigest: string;
  policyDigest: string;
  /** Task 5.1: the effort provenance, so the brief says remapped or unadjustable rather than only a level. */
  effort?: EffortProvenance;
  /** Task 5.1: the worker identity and execution-profile digest the binding was made for; no secret. */
  worker?: { id: string; executionProfileDigest: string };
  warning?: { id: string; message: string; effort?: EffortOutcome };
}

export function briefBindingOf(b: PendingBinding | BoundBinding): BriefBinding {
  const effort = effortProvenanceOf(b);
  return {
    bindingId: b.bindingId,
    outcome: b.outcome,
    ...(b.source ? { source: b.source } : {}),
    effective: b.target,
    ...(b.ruleId ? { ruleId: b.ruleId } : {}),
    ...(b.effortRuleId ? { effortRuleId: b.effortRuleId } : {}),
    matrix: b.matrix,
    matrixDigest: b.matrixDigest,
    policyDigest: b.policyDigest,
    effort,
    worker: { id: b.workerId, executionProfileDigest: b.executionProfileDigest },
    ...(b.warning ? { warning: { id: b.warning.id, message: b.warning.message, effort: effort.outcome } } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Binding provenance (task 5.1)

/**
 * How the bound effort relates to the requested one (design §3, §8):
 * - `preserved`: the requested level runs unchanged;
 * - `remapped`: an explicit rule changed the level (up or down) under `allowLossyEffort`;
 * - `unadjustable`: the target has no adjustable effort and its binding omits it (`effortAction: omit`). Never shown
 *   as "running at" the requested level.
 */
export type EffortOutcome = 'preserved' | 'remapped' | 'unadjustable';

/** The effort part of a binding's provenance: requested and effective levels, control, action and any allowed loss. */
export interface EffortProvenance {
  outcome: EffortOutcome;
  /** The level the task requested (or its confirmed source default); absent only for an exact binding with no captured source. */
  requested?: Effort;
  /** The level the launch runs at; null for an omission binding. */
  effective: Effort | null;
  control: BindingTarget['effortControl'];
  action: BindingTarget['effortAction'];
  /** True when the effective level is not the requested one: a remap, an omission, or a kind fallback. */
  lossy: boolean;
  /**
   * An exact binding (action `preserve`) whose runner kind's existing fallback changed the level, for instance a Claude
   * `ultra` request running at `max`, as `effortRequested` records on an exact launch. This is not a matrix remap.
   */
  kindFallback?: true;
  direction?: 'up' | 'down' | 'omitted';
  /** The rule that changed or dropped the level, when it is not the profile rule. */
  ruleId?: string;
}

/**
 * The provenance a launch document and its `launch.profileBound` event carry for a negotiated binding (design §8;
 * model-selection delta "Translation warnings and provenance", "Catalog evidence and route accounting"). A pure
 * projection of the frozen binding record: it is computed once in the bind transaction and never re-resolved, so a
 * retry, a matrix update or a configuration change reads the same value. No claim-key hash, credential hash or token.
 * `stage` is `final` for a completed binding; a pending reservation's projection (`provisional`) is only ever served
 * with a 202 and never persisted.
 */
export interface ProfileResolution {
  version: 1;
  stage: 'provisional' | 'final';
  bindingId: string;
  outcome: 'exact' | 'translated';
  /** The selectors as the task carried them; absent keys came from confirmed source defaults. */
  requested: { runner?: RunnerKind; model?: string; effort?: Effort };
  /** The confirmed source profile the matrix resolved from; absent only for an exact binding of an unregistered model. */
  source?: SourceProfile;
  /** The bound target as it executes: runner, author, model, serving route, deployment, effort control/action, adapter digest, commit policy. */
  effective: BindingTarget;
  /** Where the bound model is served: the runner, and for OpenCode its serving provider and endpoint policy with its digest. */
  servingRoute: { runner: RunnerKind; author: string; servingProvider?: string; endpointPolicy?: string; endpointPolicyDigest?: string };
  /** The known deployment identity (checkpoint revision, quantization, runtime) of a self-hosted or pinned route, when recorded. */
  deployment?: BindingTarget['deployment'];
  /** The installed adapter/options digest of the bound inventory entry, when recorded. */
  adapterDigest?: string;
  effort: EffortProvenance;
  /** The worker identity the binding belongs to; never its credential or claim key. */
  worker: { id: string; attachment?: string; access: 'local' | 'remote'; protocol: number; executionProfileDigest: string };
  matrix: string;
  matrixDigest: string;
  policyDigest: string;
  graphRev: string;
  ruleId?: string;
  effortRuleId?: string;
  /** The one durable warning of a translated binding; repeats carry the same id. */
  warning?: { id: string; message: string; effort: EffortOutcome };
  reservedAt: number;
  boundAt?: number;
}

/** The effort outcome of a binding record: keyed on the recorded action, never on a missing effort. */
export function effortOutcomeOf(b: { target: Pick<BindingTarget, 'effortAction'> }): EffortOutcome {
  if (b.target.effortAction === 'omit') return 'unadjustable';
  if (b.target.effortAction === 'remap') return 'remapped';
  return 'preserved';
}

function effortProvenanceOf(b: PendingBinding | BoundBinding): EffortProvenance {
  const t = b.target;
  const outcome = effortOutcomeOf(b);
  const loss = b.warning?.effortLoss ?? undefined;
  const requested = loss?.requested ?? b.source?.effort;
  const changed = requested !== undefined && t.effort !== null && t.effort !== requested;
  const kindFallback = outcome === 'preserved' && changed;
  const direction: EffortProvenance['direction'] =
    outcome === 'preserved' && !kindFallback
      ? undefined
      : (loss?.direction ?? (outcome === 'unadjustable' ? 'omitted' : changed ? (EFFORT_RANK[t.effort!] > EFFORT_RANK[requested!] ? 'up' : 'down') : undefined));
  const rule = outcome === 'preserved' ? undefined : (b.effortRuleId ?? (outcome === 'unadjustable' ? b.ruleId : undefined));
  return {
    outcome,
    ...(requested !== undefined ? { requested } : {}),
    effective: t.effort,
    control: t.effortControl,
    action: t.effortAction,
    lossy: outcome !== 'preserved' || kindFallback,
    ...(kindFallback ? { kindFallback: true as const } : {}),
    ...(direction ? { direction } : {}),
    ...(rule ? { ruleId: rule } : {}),
  };
}

const EFFORT_RANK: Readonly<Record<Effort, number>> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4, ultra: 5 };

/** The provenance of a binding record: `final` for a completed binding, `provisional` for a pending reservation. */
export function profileResolutionOf(b: PendingBinding | BoundBinding): ProfileResolution {
  const t = b.target;
  const effort = effortProvenanceOf(b);
  return {
    version: 1,
    stage: b.state === 'bound' ? 'final' : 'provisional',
    bindingId: b.bindingId,
    outcome: b.outcome,
    requested: { ...(b.source?.requested ?? {}) },
    ...(b.source ? { source: b.source } : {}),
    effective: t,
    servingRoute: {
      runner: t.runner,
      author: t.author,
      ...(t.servingProvider !== undefined ? { servingProvider: t.servingProvider } : {}),
      ...(t.endpointPolicy !== undefined ? { endpointPolicy: t.endpointPolicy } : {}),
      ...(t.endpointPolicyDigest !== undefined ? { endpointPolicyDigest: t.endpointPolicyDigest } : {}),
    },
    ...(t.deployment !== undefined ? { deployment: t.deployment } : {}),
    ...(t.adapterDigest !== undefined ? { adapterDigest: t.adapterDigest } : {}),
    effort,
    worker: { id: b.workerId, ...(b.attachment ? { attachment: b.attachment } : {}), access: b.access, protocol: b.protocol, executionProfileDigest: b.executionProfileDigest },
    matrix: b.matrix,
    matrixDigest: b.matrixDigest,
    policyDigest: b.policyDigest,
    graphRev: b.graphRev,
    ...(b.ruleId ? { ruleId: b.ruleId } : {}),
    ...(b.effortRuleId ? { effortRuleId: b.effortRuleId } : {}),
    ...(b.warning ? { warning: { id: b.warning.id, message: b.warning.message, effort: effort.outcome } } : {}),
    reservedAt: b.reservedAt,
    ...(b.state === 'bound' ? { boundAt: b.boundAt } : {}),
  };
}

/**
 * The final provenance of a launch row: the persisted `profileResolution`, or for a row bound before task 5.1 (a
 * `binding` without one) its projection from that frozen record. Undefined for an exact, legacy or spawned launch:
 * a row without binding metadata keeps its historical meaning. Never re-resolves the matrix.
 */
export function launchProfileResolution(l: { profileResolution?: ProfileResolution; binding?: BoundBinding }): ProfileResolution | undefined {
  return l.profileResolution ?? (l.binding ? profileResolutionOf(l.binding) : undefined);
}

/** The short form status and the review index list for a translated binding's warning. */
export interface SubstitutionWarning {
  taskId: string;
  launchId: string;
  bindingId: string;
  warningId: string;
  effort: EffortOutcome;
  requested: string;
  effective: string;
  message: string;
}

/** The substitution warning of a launch, or undefined when it has no translated binding. */
export function substitutionWarningOf(l: { taskId: string; launchId: string; profileResolution?: ProfileResolution; binding?: BoundBinding }): SubstitutionWarning | undefined {
  const r = launchProfileResolution(l);
  if (!r?.warning) return undefined;
  const s = r.source;
  const e = r.effective;
  return {
    taskId: l.taskId,
    launchId: l.launchId,
    bindingId: r.bindingId,
    warningId: r.warning.id,
    effort: r.warning.effort,
    requested: s ? `${s.runner}/${s.model}/${s.effort}` : '',
    effective: `${e.runner}/${e.model}/${e.effort === null ? 'none' : e.effort}`,
    message: r.warning.message,
  };
}

/**
 * Why a launch update would rewrite a completed binding, or undefined when it does not (task 5.1; pull-runner delta
 * "Bound profile immutability"). Once a launch has a `binding`, the only change its record accepts is the first
 * handover time (`deliveredAt`); its `profileResolution`, once written, never changes. The store refuses such a patch,
 * so no configuration change, retry or recovery path can retarget a bound launch in place.
 */
export function bindingRewriteProblem(cur: { binding?: BoundBinding; profileResolution?: ProfileResolution }, patch: { binding?: BoundBinding; profileResolution?: ProfileResolution }): string | undefined {
  if (cur.binding && 'binding' in patch) {
    const next = patch.binding;
    if (next === undefined) return `binding ${cur.binding.bindingId} cannot be removed from its launch`;
    const { deliveredAt: d1, ...a } = cur.binding;
    const { deliveredAt: d2, ...c } = next;
    if (canonicalJson(a) !== canonicalJson(c)) return `binding ${cur.binding.bindingId} is immutable after its first successful claim`;
    if (d1 !== undefined && d2 !== d1) return `binding ${cur.binding.bindingId} was already handed over`;
  }
  if (cur.profileResolution && 'profileResolution' in patch && canonicalJson(patch.profileResolution) !== canonicalJson(cur.profileResolution)) {
    return `the profile resolution of binding ${cur.profileResolution.bindingId} is immutable`;
  }
  return undefined;
}

/** The digest of a rebuilt artifact set: the brief JSON without its token, the Markdown, and the target settings. */
export function artifactDigest(set: { briefJson: Record<string, unknown>; briefMarkdown: string; settings: unknown }): string {
  const { token: _token, ...brief } = set.briefJson;
  return contentDigest({ brief, markdown: set.briefMarkdown, settings: set.settings ?? null });
}

/** Model-provider and operator credential names: never in a negotiated launch's environment (the worker brings its own). */
export const SOURCE_CREDENTIAL_ENV: readonly string[] = ['ANTHROPIC_*', 'CLAUDE_CODE_*', 'OPENAI_*', 'OPENROUTER_*', 'CODEX_*', 'OPENCODE_*', 'GEMINI_*', 'GOOGLE_API_KEY', 'AWS_*', 'AZURE_*', '*_API_KEY', '*_SECRET', 'ORCH_WORKER_TOKEN', 'ORCH_OPERATOR_TOKEN', 'ORCH_METRICS_TOKEN'];

const escapeRe = (s: string): string => s.replace(/[.+?^$|()[\]\\{}]/g, (c) => `\\${c}`);
const envNameMatches = (name: string, patterns: readonly string[]): boolean =>
  patterns.some((p) => (p.includes('*') ? new RegExp(`^${p.split('*').map(escapeRe).join('.*')}$`).test(name) : p === name));

/**
 * The runner-specific bullets the brief composer writes, by kind, as line starts: a translated brief keeps only its
 * target's. Matched only at the start of a line in the generated sections (`generatedText`), so a task description,
 * a dependency summary or carried context that mentions another runner never blocks a binding.
 */
const KIND_MARKERS: Readonly<Record<RunnerKind, readonly string[]>> = {
  'claude-code': ['- If the orchestrator spawned you, these Bash rules are in force'],
  codex: ['- You run under the Codex sandbox', '- Your commands have no network access in this sandbox', "- Call these operations through the `orchestrator` MCP server's tools (`heartbeat`"],
  opencode: ['- You run with OpenCode permission rules in force', "- Call these operations through the `orchestrator` MCP server's tools, which you see as `orchestrator_heartbeat`"],
};

/** The brief sections the composer writes itself; the others carry task, dependency or carried text. */
const GENERATED_SECTIONS = ['Execution profile', 'Definition of done', 'Workspace', 'Reporting'];

/** The lines of a brief's generated sections only. */
function generatedLines(markdown: string): string[] {
  const out: string[] = [];
  let keep = false;
  for (const line of markdown.split('\n')) {
    if (line.startsWith('## ')) keep = GENERATED_SECTIONS.includes(line.slice(3).trim());
    else if (line.startsWith('# ')) keep = false;
    else if (keep) out.push(line);
  }
  return out;
}

/**
 * The artifact set a negotiated claim is about to hand over, as the completion gate checks it (task 3.3): the rebuilt
 * brief JSON and Markdown, the claim response's runner fields and blocks, and the agent environment it carries.
 */
export interface HandoverArtifacts {
  briefJson: Record<string, unknown>;
  briefMarkdown: string;
  response: Record<string, unknown>;
  env: Record<string, string>;
  /** Local only: the file names left in `.orchestrator/`. */
  files?: readonly string[];
}

/**
 * Every way a handover set contradicts its binding: a field naming another runner, model, effort or commit policy, a
 * runner block or sentence of another kind (a stale provider block), a source-provider credential in the environment,
 * a stale runner file, or a claim-key or credential hash anywhere. Empty when the set is consistent. The completion
 * step refuses to make a launch live while this is not empty.
 */
export function staleArtifactProblems(set: HandoverArtifacts, b: PendingBinding | BoundBinding): string[] {
  const out: string[] = [];
  const t = b.target;
  const f = boundFields(t);
  const kinds = Object.keys(RUNNER_ARTIFACT_FILES) as RunnerKind[];
  const runner = set.briefJson['runner'] as Record<string, unknown> | undefined;
  if (runner?.['kind'] !== t.runner) out.push(`brief.json runner.kind is ${String(runner?.['kind'])}, not ${t.runner}`);
  if (runner?.['commitPolicy'] !== t.commitPolicy) out.push(`brief.json runner.commitPolicy is ${String(runner?.['commitPolicy'])}, not ${t.commitPolicy}`);
  if (t.runner !== 'codex' && runner && ('sandbox' in runner || 'networkAccess' in runner)) out.push('brief.json runner carries a Codex sandbox block');
  if (t.runner !== 'opencode' && runner && 'permission' in runner) out.push('brief.json runner carries an OpenCode permission block');
  if (t.runner !== 'claude-code' && set.briefJson['allowedTools'] !== undefined) out.push('brief.json carries Claude Code allowedTools');
  const bb = set.briefJson['binding'] as Record<string, unknown> | undefined;
  if (bb?.['bindingId'] !== b.bindingId) out.push('brief.json binding does not name this binding');
  else if (canonicalJson(bb['effective']) !== canonicalJson(t)) out.push('brief.json binding.effective is not the bound target');
  const lines = generatedLines(set.briefMarkdown);
  for (const k of kinds) {
    if (k === t.runner) continue;
    for (const m of KIND_MARKERS[k]) if (lines.some((l) => l.startsWith(m))) out.push(`brief.md carries the ${k} sentence "${m}"`);
  }
  const daemonText = lines.some((l) => l.startsWith('- Leave your changes in this worktree on branch'));
  const agentText = lines.some((l) => l.startsWith('- Commit all work on branch'));
  if (t.commitPolicy === 'daemon' && (!daemonText || agentText)) out.push('brief.md lacks the daemon commit sentences or carries the agent ones');
  if (t.commitPolicy === 'agent' && daemonText) out.push('brief.md carries the daemon commit sentences under the agent policy');
  if (!lines.some((l) => l.startsWith(`- Run this task with runner \`${t.runner}\`, model \`${t.model}\``))) out.push(`brief.md does not name the bound runner ${t.runner} and model ${t.model}`);
  const r = set.response;
  if (r['runner'] !== f.runner) out.push(`response runner is ${String(r['runner'])}, not ${f.runner}`);
  if (r['model'] !== f.model) out.push(`response model is ${String(r['model'])}, not ${f.model}`);
  if (r['effort'] !== f.effort) out.push(`response effort is ${String(r['effort'])}, not ${String(f.effort)}`);
  if (r['commitPolicy'] !== f.commitPolicy) out.push(`response commitPolicy is ${String(r['commitPolicy'])}, not ${f.commitPolicy}`);
  for (const k of ['codex', 'opencode'] as const) {
    if (k === t.runner && r[k] === undefined) out.push(`response lacks the ${k} block`);
    if (k !== t.runner && r[k] !== undefined) out.push(`response carries a stale ${k} block`);
  }
  // Task 3.7: an omission binding hands over no effort anywhere a worker composes its command from.
  out.push(...omissionRecordProblems(b));
  if (isOmissionBinding(b)) {
    const block = r['opencode'] as { settings?: Record<string, unknown>; profile?: Record<string, unknown> } | undefined;
    if (block?.settings && 'effort' in block.settings) out.push('response opencode.settings carries a default effort for an omission binding');
    if (block?.profile && (block.profile['effort'] !== null || block.profile['effortAction'] !== 'omit')) out.push('response opencode.profile does not state the omitted effort');
    const conflict = templateEffortConflict(typeof block?.settings?.['command'] === 'string' ? block.settings['command'] : undefined);
    if (conflict) out.push(`${conflict} for an omission binding`);
  }
  if ((t.commitPolicy === 'daemon') !== (set.env['ORCH_COMMIT_POLICY'] === 'daemon')) out.push(`environment ORCH_COMMIT_POLICY does not match ${t.commitPolicy}`);
  // An empty value is the isolation environment's deletion marker (the runner removes it), not a credential.
  for (const [k, v] of Object.entries(set.env)) if (v !== '' && envNameMatches(k, SOURCE_CREDENTIAL_ENV)) out.push(`environment carries the credential ${k}`);
  for (const k of kinds) {
    if (k === t.runner) continue;
    for (const file of RUNNER_ARTIFACT_FILES[k]) if (set.files?.includes(file)) out.push(`.orchestrator/${file} of ${k} remains`);
  }
  const all = JSON.stringify([set.briefJson, set.briefMarkdown, set.response, set.env]);
  for (const h of [b.keyHash, b.credentialHash]) if (h && all.includes(h)) out.push('a claim-key or credential hash is in the handover');
  return out;
}

/**
 * Every executable secret a pending (202) negotiated answer must not carry: the launch token, a brief, an
 * environment, a runner block, a worktree path to read a token from, or a hash. Empty when the answer is safe.
 */
export function pendingResponseProblems(body: Record<string, unknown>, secrets: { token: string; keyHash?: string; credentialHash?: string }): string[] {
  const out: string[] = [];
  for (const k of ['token', 'brief', 'briefMarkdown', 'briefPath', 'worktree', 'env', 'codex', 'opencode', 'lease']) if (body[k] !== undefined) out.push(`pending answer carries ${k}`);
  const text = JSON.stringify(body);
  if (secrets.token && text.includes(secrets.token)) out.push('pending answer carries the launch token');
  for (const h of [secrets.keyHash, secrets.credentialHash]) if (h && text.includes(h)) out.push('pending answer carries a hash');
  if (text.includes('"ORCH_TOKEN"')) out.push('pending answer carries ORCH_TOKEN');
  return out;
}

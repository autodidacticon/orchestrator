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
import { descriptorOf } from '../runner/registry.js';
import type { CommitPolicy, Effort, RunnerKind } from '../runner/selection.js';
export { canonicalJson, contentDigest, type SourceProfile, type TranslationWarning };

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
  /** The launch's pool is cooling after a provider limit; see specs/scheduling-policy "Exhausted pool holds new launches". */
  | 'poolExhausted' | 'slotOccupied'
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

export const commitKeyOf = (kind: RunnerKind): string => `runner.${descriptorOf(kind).namespace}.commit`;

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

import type { BindingArtifacts } from './negotiation-artifacts.js';
export type { BindingArtifacts } from './negotiation-artifacts.js';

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

export {
  activeBinding,
  artifactDigest,
  bindingRewriteProblem,
  type BoundBinding,
  boundFields,
  boundView,
  type BriefBinding,
  briefBindingOf,
  completeBinding,
  credentialHashOf,
  type EffortOutcome,
  effortOutcomeOf,
  type EffortProvenance,
  type HandoverArtifacts,
  isOmissionBinding,
  launchProfileResolution,
  negotiatedRecord,
  omissionRecordProblems,
  omissionSafeSettings,
  ownershipRefusal,
  pendingResponseProblems,
  type ProfileResolution,
  profileResolutionOf,
  publicBinding,
  RUNNER_ARTIFACT_FILES,
  sameCredential,
  sameKey,
  SOURCE_CREDENTIAL_ENV,
  stagedName,
  staleArtifactProblems,
  type SubstitutionWarning,
  substitutionWarningOf,
  undelivered,
  unexpiredBinding,
} from './negotiation-artifacts.js';

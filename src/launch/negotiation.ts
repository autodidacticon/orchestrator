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
  EXECUTION_PROFILE_PROTOCOL,
  parseExecutionProfile,
  type EffectiveProfile,
  type ExecutionProfile,
  type ProfileEquivalencePolicy,
  type ResolutionResult,
  type SourceProfile,
  type TranslationWarning,
} from '../runner/equivalence.js';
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
}

/** What a reservation records besides the resolver's answer. */
export interface BindingFacts {
  bindingId: string;
  workerId: string;
  attachment?: string;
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

/** A pending binding that still excludes other claims and the spawn pass at `now`. */
export function activeBinding(launch: { pendingBinding?: PendingBinding }, now: number): PendingBinding | undefined {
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
export interface BoundBinding extends Omit<PendingBinding, 'state' | 'expiresAt'> {
  state: 'bound';
  boundAt: number;
}

/** The bound record for a completed reservation; everything the reservation chose is carried over unchanged. */
export function completeBinding(p: PendingBinding, now: number): BoundBinding {
  const { state: _state, expiresAt: _expiresAt, ...rest } = p;
  return { ...rest, state: 'bound', boundAt: now };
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
): NegotiationRefusal | undefined {
  const credentialOk = sameCredential(b, credentialHash);
  const keyOk = sameKey(b, req);
  if (!credentialOk || !keyOk) {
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

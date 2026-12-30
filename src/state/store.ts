/**
 * Store interface. Synchronous on purpose: node:sqlite is synchronous, which
 * makes a claim, a dedup write, or a transition one transaction.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { RunnerAccess } from '../config.js';
import type { BindingBackoff, BoundBinding, PendingBinding, ProfileResolution } from '../launch/negotiation.js';
import type { Id } from '../graph/model.js';
import type { RouteAccounting } from '../health/budgets.js';
import type { TokenUsage, UsageSource } from '../runner/runner.js';
import type { CommitPolicy, Effort, RunnerKind } from '../runner/selection.js';
import type { AttemptContext, Entry, PrerequisiteRef } from './status.js';

export type LaunchStatus = 'preparing' | 'claimable' | 'launching' | 'live' | 'ended' | 'revoked';

export type RunnerMode = 'spawn' | 'pull' | 'mixed';

/** The access a launch was created for; a row from before `access` existed is local. See specs/pull-runner "Access modes". */
export function accessOf(launch: Pick<Launch, 'access'>): RunnerAccess {
  return launch.access ?? 'local';
}

/**
 * The attempt context a parked launch's written brief carries, read from the brief itself, synchronously so a claim choosing its launch never yields: a stop between the scrub of
 * a task's carry and the refresh of that brief leaves the lost ref only here.
 */
export function cachedContext(launch: Launch): AttemptContext | undefined {
  if (accessOf(launch) === 'remote') return launch.briefJson?.['context'] as AttemptContext | undefined;
  try {
    return (JSON.parse(readFileSync(path.join(launch.worktree, '.orchestrator', 'brief.json'), 'utf8')) as { context?: AttemptContext }).context;
  } catch {
    return undefined;
  }
}

/** A session's operator MCP server registered with the daemon: its pid chain and, once ended, why. */
export interface CodexSession { host: 'codex'; id: string }
export type NativeSession = CodexSession | { host: 'claude-code' | 'opencode'; id: string };

export interface Attachment {
  id: string;
  /** The registering process's pid followed by its ancestors. */
  pids: number[];
  since: number;
  session?: NativeSession;
  ended?: { at: number; reason: string };
}

export interface Launch {
  launchId: string;
  taskId: Id;
  /** Failure-budget attempt number this launch belongs to (1-based). */
  attempt: number;
  /** Monotone per-task launch number (names branch and worktree). */
  launchNo: number;
  status: LaunchStatus;
  token: string;
  branch: string;
  worktree: string;
  baseSha: string;
  graphRev: string;
  pid?: number;
  spawnedAt?: number;
  /** Pull and mixed modes: when the launch was parked for a worker. See specs/pull-runner. */
  claimableAt?: number;
  /** Set when a worker claimed the launch; such a launch has no pid and is governed by its lease. */
  worker?: { id: string; claimedAt: number; attachment?: string; native?: { coordinator: string; child?: string } };
  /** The task's kept releases when this launch was created. See specs/pull-runner "Release". */
  interruptions?: number;
  endedAt?: number;
  endReason?: string;
  /** When a submit was accepted; the report grace runs from here. See specs/health-monitoring "Usage accounting". */
  reportedAt?: number;
  /** When the per-launch MCP shim announced readiness after `initialize`, and when an agent/shim call arrived. See specs/agent-protocol "Shim readiness announcement". */
  shimReadyAt?: number;
  shimContactedAt?: number;
  /** Whether the launch's configured MCP shim announces readiness after `initialize`. See specs/worker-runners "Unannounced shim startup classification". */
  shimAnnounces?: boolean;
  createdAt: number;
  /** Last answered block, for replay after disconnect. */
  pendingAnswer?: { seq: number; answer: string };
  /** Notices for the agent's inbox (pull). */
  notices?: Array<{ kind: string; [k: string]: unknown }>;
  /** Health: when progress was last observed and what it was. See specs/health-monitoring. */
  progressAt?: number;
  lastSignal?: string;
  progressText?: string;
  fingerprint?: string;
  stuckSince?: number;
  /** Time spent waiting on questions, excluded from the launch time budget. */
  waitedMs?: number;
  waitingSince?: number;
  /** The runner kind, worker model, and effort fixed when the launch was prepared; a row without a kind is claude-code (see `runnerOf`). See specs/model-selection. */
  runner?: RunnerKind;
  model?: string;
  effort?: Effort;
  /** Who commits the work, from the kind's `commit` key at preparation; a row without one is `agent` (see `commitPolicyOf`). See specs/worker-runners "Sandbox and commit policy". */
  commitPolicy?: CommitPolicy;
  /**
   * Where the launch's worker runs, from `runner.access` when the row is created; never changes. A row without one is
   * `local` (see `accessOf`). A remote launch has no worktree (`worktree` is empty). See specs/pull-runner "Access modes".
   */
  access?: RunnerAccess;
  /** The composed brief of a remote launch, kept on the row since no worktree holds it. See specs/remote-workspace. */
  briefMarkdown?: string;
  briefJson?: Record<string, unknown>;
  /**
   * A negotiated claim's reservation of this parked launch: worker identity, claim-key hash, execution-profile digest,
   * source and target profiles, and the graph and policy revisions it was resolved under. Kept on the document, so the
   * SQLite store, the journal and Postgres carry it unchanged; a row without one is not reserved. While it is pending and
   * unexpired, no other claim or spawn pass takes the launch. See src/launch/negotiation.ts and the pull-runner delta of
   * provider-profile-equivalence "Atomic negotiation reservation".
   */
  pendingBinding?: PendingBinding;
  /**
   * Set when the launch was parked in pull mode under an enabled `runner.profileEquivalence` policy
   * (provider-profile-equivalence 3.5). Only such a launch may be bound by a negotiated claim; a row without it (an
   * older daemon's, parked with the policy off, or in spawn or mixed mode) stays exact-only until it is released and
   * prepared again. On the document, so every store carries it with no schema change.
   */
  portable?: true;
  /**
   * The completed negotiated binding (provider-profile-equivalence 3.2; written by 3.4's completion): the reservation's
   * record frozen at the first successful claim, with its claim-key and credential hashes. A live launch carrying it is
   * returned again only to a negotiated request presenting the same credential, claim key and execution-profile digest;
   * an exact re-claim naming its worker id gets 409 `claimNotOwned`. On the document like `pendingBinding`, so every
   * store carries it with no schema change.
   */
  binding?: BoundBinding;
  /**
   * The final provenance of a negotiated binding (provider-profile-equivalence 5.1): requested selectors, source and
   * effective profiles, serving route, endpoint-policy and adapter digests, known deployment identity, effort action and
   * outcome, worker identity, policy digests, rule and warning. Written once, in the transaction that writes `binding`;
   * never rewritten (`bindingRewriteProblem`). No secret. A row without one is exact, or was bound before 5.1 (its
   * provenance is then projected from `binding`: `launchProfileResolution`).
   */
  profileResolution?: ProfileResolution;
  /**
   * Targets whose binding preparation failed `prepareFailureLimit` times for this launch, each until a time (task 3.4):
   * a negotiated claim and the preview do not bind the launch to them until then. Names and times only.
   */
  bindingBackoff?: BindingBackoff[];
  /** Usage read from the runner when the launch ended. */
  costUsd?: number;
  turns?: number;
  durationMs?: number;
  tokens?: TokenUsage;
  usageSource?: UsageSource;
  /** `reported` when the runner gave the cost, `priced` when it was computed from `tokens` and `budgets.prices`. */
  usageUnavailableReason?: string;
  costSource?: 'reported' | 'priced';
  /**
   * The route accounting of a negotiated launch's usage (provider-profile-equivalence 5.2), written with its first
   * usage: the bound model and serving route it was priced at, the reported model and backend and how each matched,
   * the cost basis, and any discrepancy. Absent on rows without a final binding, whose accounting is unchanged.
   */
  accounting?: RouteAccounting;
}

export type JobStatus =
  | 'queued'
  | 'checking'
  | 'verified'
  /** A green job whose diff modifies or deletes a protected file, kept for the operator. See specs/integration-pipeline "Protected paths hold a green job". */
  | 'held'
  | 'publishing'
  | 'published'
  | 'failed'
  | 'conflict'
  | 'dropped';

export interface VerifierJob {
  jobId: string;
  taskId: Id;
  launchId: string;
  sealedSha: string;
  baseSha: string;
  status: JobStatus;
  /** Integration head observed when the job started (CAS expected value). */
  expectedHead?: string;
  rebasedSha?: string;
  verifiedSha?: string;
  squashSha?: string;
  publishedSha?: string;
  /** Files the published commit touched; the base-moved notice lists them. */
  changedFiles?: string[];
  /** The files of `changedFiles` that match no glob of the task's declared scope; absent when none or the task has no scope. See specs/integration-pipeline "Out-of-scope files". */
  outOfScopeFiles?: string[];
  /**
   * Set while a green job waits for the operator, and kept after an accept so the re-run knows what was accepted:
   * the protected files its diff modifies or deletes, the head it was checked on, the verified rebased commit and the
   * fingerprint of the protected changes the operator was shown, which an accept covers and no other change.
   */
  held?: { holdId: string; files: string[]; head: string; rebasedSha: string; fingerprint: string; accepted?: true };
  output?: string;
  /** Conflict details. */
  conflictFiles?: string[];
  conflictSince?: Id[];
  failureKind?: string;
  /**
   * Times a failed check whose run overlapped a gap in the daemon's clock was put back to `queued` without spending
   * an attempt (at most 1). Never cleared. See specs/integration-pipeline "Failed check across a gap".
   */
  gapRequeues?: number;
  /**
   * The offer of a `checking` job to a remote verifier: when it was made and the check command kept for it. Set only
   * by the remote backend; a job the in-process backend checks has none and is never claimable. See specs/verifier-pool
   * "Verify job offer".
   */
  offer?: { at: number; checkCommand: string };
  /**
   * Times the job lost its verifier: lease expiries and releases with reason `verifierError`. Never cleared; the third
   * ends the job `failed` with `failureKind` `verifierLost`. See specs/verifier-pool "Verify lease: cycle cap".
   */
  leaseLosses?: number;
  /** The per-job bearer token of the verifier that holds the claim. See specs/verifier-pool "Verify job token". */
  token?: string;
  /** The verifier that holds the claim and its lease. See specs/verifier-pool "Verify claim" and "Verify lease". */
  /** `keyHash`: the SHA-256 hex of the first claim's `claimKey`, when it sent one; a repeated claim must match it. Never served. */
  verifier?: { id: string; claimedAt: number; expiresAt: number; keyHash?: string };
  /**
   * The result a verifier posted, stored once; separate from the job's own `rebasedSha`, `output` and `conflictFiles`.
   * See specs/verifier-pool "Verify result".
   */
  result?: {
    outcome: 'verified' | 'checkFailed' | 'checkTimeout' | 'conflict' | 'rebaseFailed' | 'originFailed';
    rebasedSha?: string;
    output: string;
    conflictFiles: string[];
    verifierId: string;
    at: number;
  };
  /** Terminal result applied to the overlay by the tick. */
  applied: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface StoredReport {
  launchId: string;
  taskId: Id;
  kind: 'submit' | 'fail' | 'block';
  body: Record<string, unknown>;
  sealedSha?: string;
  createdAt: number;
}

export type EffectKind = 'setState' | 'comment' | 'assign';
export type EffectStatus = 'pending' | 'applied' | 'failed';

/** A tracker-bound effect derived from a transition or assignment request. See specs/tracker-sync. */
export interface OutboxEffect {
  id: number;
  /** Sequence of the transition event that produced it. */
  sourceSeq: number;
  /** The issue: the node id the effect targets (a task or its parent milestone). */
  taskId: Id;
  kind: EffectKind;
  payload: Record<string, unknown>;
  status: EffectStatus;
  attempts: number;
  result?: unknown;
  error?: string;
  createdAt: number;
  appliedAt?: number;
}

export type NewOutboxEffect = Pick<OutboxEffect, 'sourceSeq' | 'taskId' | 'kind' | 'payload' | 'createdAt'>;

export interface TrackerRecord {
  kind: 'linear' | 'atlassian' | 'github';
  /** Linear workspace key, Jira site, or GitHub `owner/repo`. */
  workspace?: string;
  /** GitHub only: the label that stands for the in-progress state. See specs/graph-import "Tracker record". */
  inProgressLabel?: string;
  /** Concrete vendor identity responsible for task issues. Enables ownership admission. */
  assignee?: string;
  importRoot?: string;
  importOptions?: Record<string, unknown>;
  /** Tracker identity to the signature of what was read of the issue at the last complete read of the tracker. */
  observed?: Record<string, string>;
  recordedAt: number;
}

export type ProposalStatus = 'pending' | 'accepted' | 'rejected';

/** A follow-up task an agent proposed in its report. See specs/agent-protocol "Proposals in the report". */
export interface ProposalPayload {
  title: string;
  description: string;
  acceptanceCriteria: string[];
  deps?: Id[];
  scope?: string[];
  labels?: string[];
}

/** A dependency a worker found its task needs: accepting it adds `prerequisite` to the task's deps and unblocks the task. */
export interface DependencyEdge {
  task: Id;
  prerequisite: PrerequisiteRef;
  /** Why the worker needs it, as the worker said it. */
  reason: string;
}

export interface Proposal {
  /** `<taskId>-p<n>`. */
  id: string;
  /** Absent for a follow-up task. */
  kind?: 'dependency';
  edge?: DependencyEdge;
  taskId: Id;
  launchId: string;
  status: ProposalStatus;
  payload: ProposalPayload;
  /** The graph node the proposal became, once accepted. */
  nodeId?: Id;
  note?: string;
  createdAt: number;
  decidedAt?: number;
}

export interface EventInput {
  kind: string;
  taskId?: Id;
  launchId?: string;
  payload?: Record<string, unknown>;
}

export interface StoredEvent extends EventInput {
  seq: number;
  ts: number;
}

/**
 * How far the durable copy of the state trails the image. `eventSeq` and `outboxId` are the highest
 * event sequence number and outbox id known durable. See specs/state-backend "Durability".
 */
export interface Durability {
  /** Age of the oldest committed batch not yet in the sink; 0 when nothing is pending. */
  lagMs: number;
  pendingBatches: number;
  eventSeq: number;
  outboxId: number;
}

export interface Store {
  transaction<T>(fn: () => T): T;

  /** Resolves when everything committed so far is durable. A plain SQLite store is always durable. */
  durable(): Promise<void>;
  durability(): Durability;

  getEntry(id: Id): Entry | undefined;
  setEntry(id: Id, entry: Entry): void;
  allEntries(): Map<Id, Entry>;

  appendEvent(ev: EventInput, ts: number): number;
  listEvents(filter?: { kind?: string; kinds?: string[]; taskId?: Id; launchId?: string; afterSeq?: number; limit?: number }): StoredEvent[];
  latestEventSeq(): number;

  getDedup(launchId: string, seq: number): unknown | undefined;
  putDedup(launchId: string, seq: number, response: unknown): void;

  createLaunch(l: Launch): void;
  updateLaunch(launchId: string, patch: Partial<Launch>): void;
  getLaunch(launchId: string): Launch | undefined;
  getLaunchByToken(token: string): Launch | undefined;
  listLaunches(filter?: { status?: LaunchStatus | LaunchStatus[]; taskId?: Id }): Launch[];

  createJob(j: VerifierJob): void;
  updateJob(jobId: string, patch: Partial<VerifierJob>): void;
  getJob(jobId: string): VerifierJob | undefined;
  listJobs(filter?: { status?: JobStatus | JobStatus[]; taskId?: Id; applied?: boolean }): VerifierJob[];
  /** Mark a job dropped and applied; a dropped job's in-flight result is discarded. */
  dropJob(jobId: string): void;

  createProposal(p: Proposal): void;
  updateProposal(id: string, patch: Partial<Proposal>): void;
  getProposal(id: string): Proposal | undefined;
  listProposals(filter?: { status?: ProposalStatus; taskId?: Id }): Proposal[];

  putReport(r: StoredReport): void;
  getReport(launchId: string): StoredReport | undefined;
  /** Latest submit report for a task (the completion report dependents receive). */
  getCompletionReport(taskId: Id): StoredReport | undefined;

  getPayloadOverlay(taskId: Id, graphRev: string): Record<string, unknown> | undefined;
  setPayloadOverlay(taskId: Id, graphRev: string, payload: Record<string, unknown>): void;

  /** The accepted graph: written only after a reload passed classification; trusted without classification at startup. */
  getSnapshot(): { rev: string; content: string } | undefined;
  setSnapshot(rev: string, content: string): void;

  /**
   * The proposed graph: what `PUT /v1/graph` wrote under a Postgres store, accepted or not. `stamp` changes on every write,
   * so a re-sent document is evaluated again. A kv row. See specs/graph-import "Proposed graph slot".
   */
  getProposedGraph(): ProposedGraph | undefined;
  setProposedGraph(rev: string, content: string): ProposedGraph;

  getKv(key: string): string | undefined;
  setKv(key: string, value: string): void;

  /** Session attachments, kept under kv `attachment:<id>`. See specs/operator-control "Session attachments". */
  listAttachments(): Attachment[];
  putAttachment(a: Attachment): void;
  deleteAttachment(id: string): void;

  /** Insert an effect; returns the new id, or undefined when (sourceSeq, taskId, kind) already exists. */
  insertOutbox(e: NewOutboxEffect): number | undefined;
  listOutbox(filter?: { status?: EffectStatus; afterId?: number; limit?: number }): OutboxEffect[];
  getOutbox(id: number): OutboxEffect | undefined;
  /** Mark applied with the drainer's result; an applied effect is returned unchanged. */
  ackOutbox(id: number, result: unknown, now: number): OutboxEffect | undefined;
  /** Record a rejection: attempts + 1, pending below maxAttempts, failed at it. */
  nackOutbox(id: number, error: string, maxAttempts: number): OutboxEffect | undefined;
  countOutbox(status: EffectStatus): number;
  /** Highest outbox id in use, 0 when empty. */
  latestOutboxId(): number;
  /** State of the latest setState effect recorded for an issue, whatever its status. */
  lastSetState(taskId: Id): string | undefined;

  /** Why the store cannot take work (lag, a lost run lock, a fatal flush); empty or absent when it can. */
  readiness?(): string[];

  close(): void;
}

export interface ProposedGraph {
  rev: string;
  content: string;
  /** Increases on every write. */
  stamp: number;
  at: number;
}

export const PROPOSED_GRAPH_KEY = 'graph.proposed';
/** INVARIANT: the newest stamp ever written. Putting an earlier slot back never lowers it, so a later write is never mistaken for one the reload already judged. */
export const PROPOSED_STAMP_HIGH_KEY = 'graph.proposedStampHigh';

/** The proposed slot on top of any kv: read and write it through `getKv`/`setKv`. */
export function readProposedGraph(store: Pick<Store, 'getKv'>): ProposedGraph | undefined {
  const raw = store.getKv(PROPOSED_GRAPH_KEY);
  if (!raw) return undefined;
  try {
    const p = JSON.parse(raw) as ProposedGraph;
    return typeof p.content === 'string' && typeof p.rev === 'string' ? p : undefined;
  } catch {
    return undefined;
  }
}

export function writeProposedGraph(store: Pick<Store, 'getKv' | 'setKv'>, rev: string, content: string, now = Date.now()): ProposedGraph {
  const prev = readProposedGraph(store);
  const stamp = Math.max(prev?.stamp ?? 0, Number(store.getKv(PROPOSED_STAMP_HIGH_KEY) ?? 0)) + 1;
  const p: ProposedGraph = { rev, content, stamp, at: now };
  store.setKv(PROPOSED_STAMP_HIGH_KEY, String(stamp));
  store.setKv(PROPOSED_GRAPH_KEY, JSON.stringify(p));
  return p;
}

/** The runner kind a launch was prepared for; a row written before the kind was recorded is claude-code. See specs/worker-runners. */
export function runnerOf(launch: Pick<Launch, 'runner'>): RunnerKind {
  return launch.runner ?? 'claude-code';
}

/** The commit policy a launch was prepared with; a row written before the policy was recorded is `agent`. See specs/worker-runners. */
export function commitPolicyOf(launch: Pick<Launch, 'commitPolicy'>): CommitPolicy {
  return launch.commitPolicy ?? 'agent';
}

/** Typed kv helpers shared by the daemon and its routes. */
export function trackerOf(store: Store): TrackerRecord | undefined {
  const raw = store.getKv('tracker');
  return raw ? (JSON.parse(raw) as TrackerRecord) : undefined;
}

export function setTracker(store: Store, rec: TrackerRecord): void {
  store.setKv('tracker', JSON.stringify(rec));
}

export function runIdOf(store: Store): string | undefined {
  return store.getKv('runId');
}

export function setRunId(store: Store, id: string): void {
  store.setKv('runId', id);
}

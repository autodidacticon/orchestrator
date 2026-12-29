/**
 * What the tick phases and the launch sequence need from the orchestrator.
 */
import type { Config } from '../config.js';
import type { Graph, GraphNode, Id } from '../graph/model.js';
import type { AgentRunner } from '../runner/runner.js';
import type { CommitPolicy, RunnerKind, Selection } from '../runner/selection.js';
import type { Entry, StatusKind } from '../state/status.js';
import type { Launch, RunnerMode, Store } from '../state/store.js';
import type { Actor } from '../state/transitions.js';
import type { VerifierBackend } from '../verify/job.js';
import type { BriefInput, Workspace } from '../workspace/workspace.js';
import type { BriefValidator, Remediator } from '../brief/validate.js';
import type { Policy } from './schedule.js';

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface OrchestratorCore {
  readonly store: Store;
  readonly config: Config;
  readonly runner: AgentRunner;
  readonly workspace: Workspace;
  readonly verifier: VerifierBackend;
  readonly policy: Policy;
  readonly briefValidator: BriefValidator;
  readonly remediator: Remediator;
  readonly log: Logger;
  now(): number;
  /** The runner mode in force: the durable override, else the configured mode. */
  effectiveMode(): RunnerMode;
  dispatchHeld(): boolean;
  effective(): { config: Config };
  graph(): Graph;
  graphRev(): string;
  requireNode(id: Id): GraphNode;
  entry(id: Id): Entry;
  /** Append the transition event and derive tracker effects in the caller's transaction; returns the event seq. */
  recordTransition(id: Id, from: StatusKind, to: StatusKind, actor: Actor, trigger: string, extra?: Record<string, unknown>): number;
  briefInput(launch: Launch): BriefInput;
  agentEnv(launch: Launch): Record<string, string>;
  /** The runner kind, worker model, and effort for a task: the kind in force now and its payload selectors over that kind's defaults. See specs/model-selection. */
  selectionFor(taskId: Id): Selection;
  /** The commit policy in force now for a kind: its `runner.<kind>.commit`. See specs/worker-runners "Sandbox and commit policy". */
  commitPolicyFor(kind: RunnerKind): CommitPolicy;
  /**
   * Start the configured prepare command for a launch whose worktree was just prepared, off the tick. False when no
   * prepare command is set: the caller parks or spawns the launch itself. See specs/pull-runner "Prepare command".
   */
  startPrepareCommand(launch: Launch): boolean;
  /**
   * The final start boundary of a pool hold: when the launch's pool is exhausted, end the launch and return its task to
   * `unstarted` in one transaction, spending no attempt, and answer true. See specs/scheduling-policy "Exhausted pool holds new launches".
   */
  releaseHeldLaunch(launch: Launch, atFirstStart?: boolean): boolean;
  /** Have the tick retry removing this launch's worktree. */
  queueRemoval(launchId: string): void;
  /** Whether the launch's pool is exhausted now; the start rule `releaseHeldLaunch` and a runner's `admit` share. */
  launchHeld(launch: Launch): boolean;
  /** `releaseHeldLaunch` without re-deciding the hold: for a start the runner already refused, whose hold may have expired since. */
  withholdLaunch(launch: Launch, atFirstStart?: boolean): boolean;
}

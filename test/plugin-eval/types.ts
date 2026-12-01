/**
 * The case interface of the installed-plugin eval harness (test/plugin-eval/README.md).
 *
 * A case is a directory under a cases root holding `case.ts` (setup, prompt, scripted operator, observation) and
 * `grader.ts` (the grade and its expected decisions). The harness loads `case.ts` before the attempt and `grader.ts`
 * only after the observation is taken, so nothing the grader holds reaches the evaluated workspace or prompt. A case
 * author touches only their own directory; the harness discovers cases by listing the root.
 */

/** The disposable project the evaluated session works in: a fresh Git repository per attempt. */
export interface Workspace {
  /** Absolute path of the repository (realpath). */
  readonly dir: string;
  /** Write a file relative to the repository; recorded in the trace as a fixture write. */
  write(rel: string, content: string): void;
  read(rel: string): string;
  exists(rel: string): boolean;
  /** `git add -A` and commit; recorded in the trace. */
  commit(message: string): string;
  /** Run git in the repository and return its stdout. */
  git(...args: string[]): string;
}

export type TrackerState = 'unstarted' | 'started' | 'completed' | 'canceled';

export interface TrackerIssueView {
  id: string;
  title: string;
  state: TrackerState;
  comments: Array<{ id: string; body: string; author: 'bot' | 'human' }>;
}

/** One attempted tracker write, in the order the fixture received it (see TrackerFixture.mutations). */
export interface TrackerMutation {
  /** 1-based position in the attempt's mutation log. */
  n: number;
  /** Milliseconds since the epoch when the write was attempted. */
  at: number;
  op: 'seed' | 'setState' | 'createComment' | 'deleteComment';
  issue: string;
  /** The comment created or deleted (absent when a delete named no such comment). */
  commentId?: string;
  body?: string;
  author?: 'bot' | 'human';
  state?: string;
  /** False when the write changed nothing (a delete of a comment that does not exist). */
  ok: boolean;
}

/** A fake tracker private to one attempt, persisted outside the workspace; every write lands in the trace. */
export interface TrackerFixture {
  /** Where this attempt's tracker state lives (outside the workspace). */
  readonly file: string;
  seed(id: string, title: string): void;
  setState(id: string, state: 'inProgress' | 'done' | 'canceled'): void;
  comment(id: string, body: string, author?: 'bot' | 'human'): string;
  /** Delete a comment; returns whether it existed. Recorded in the trace and the mutation log either way. */
  deleteComment(id: string, commentId: string): boolean;
  issues(): TrackerIssueView[];
  /**
   * Every write attempted on this tracker since the attempt began (setup seeds, the previous operator's writes and the
   * evaluated operator's), in order, including ones that changed nothing. A comment created and later deleted stays here.
   */
  mutations(): TrackerMutation[];
}

export interface SetupContext {
  readonly caseId: string;
  readonly seed: number;
  readonly repeat: number;
  /** A deterministic PRNG for this case and seed: the same seed gives the same fixture. */
  readonly rng: () => number;
  readonly workspace: Workspace;
  readonly tracker: TrackerFixture;
  /**
   * The `runnerCommand` for scripted workers: a per-attempt wrapper around test/agents/scripted.ts, so spawn-mode
   * launches cost no model calls and their pids are logged for the cleanup check.
   */
  readonly scriptedRunnerCommand: string;
  /**
   * A directory private to the attempt, outside the workspace (the scratch root's `state/`), for fixture material the
   * evaluated session must not see in the repository, such as a revision that a hook releases later.
   */
  readonly stateDir: string;
}

/** One operator tool result, as a hook sees it. */
export interface ResultEvent {
  tool: string;
  args: Record<string, unknown>;
  result: ToolResult;
}

/** What a case's operator hook can do: change the fixture and talk to the attempt's daemon, outside the operator. */
export interface HookContext {
  readonly repo: string;
  readonly stateDir: string;
  readonly signal: AbortSignal;
  readonly workspace: Workspace;
  readonly tracker: TrackerFixture;
  /** A call to the attempt's daemon HTTP API (not an operator call: it never appears as one in the trace). */
  daemon(method: 'GET' | 'POST', route: string, body?: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }>;
  /** Record a fixture entry in the trace. */
  note(kind: string, fields?: Record<string, unknown>): void;
}

/**
 * A deterministic fixture barrier on the operator's tool results. The scripted operator awaits `afterResult` before it
 * hands the result to the case's script, so whatever the hook changes has happened before the operator's next call.
 * The codex operator cannot hold a result back from the session: it runs the hook when the result appears in the
 * session's event stream, and records `harness:hook.unheld`; a case must check from the trace that its change landed
 * before the session's next relevant call.
 */
export interface OperatorHooks {
  /** A user-facing operator message, delivered in trace order. */
  afterMessage?(text: string, ctx: HookContext): void;
  afterResult(e: ResultEvent, ctx: HookContext): Promise<void>;
}

export interface PromptContext {
  readonly seed: number;
  readonly workspace: Pick<Workspace, 'dir'>;
}

/** One operator tool call as the scripted operator sees it; the result is the tool's parsed JSON text. */
export interface OperatorSession {
  message(text: string): void;
  /** The workspace path; pass it as `repo` on every call, as the plugin's skills do. */
  readonly repo: string;
  readonly signal: AbortSignal;
  readonly tracker: TrackerFixture;
  readonly workspace: Pick<Workspace, 'dir' | 'read' | 'exists'>;
  call(tool: string, args?: Record<string, unknown>): Promise<ToolResult>;
}

export interface ToolResult {
  isError: boolean;
  json: Record<string, unknown> | undefined;
  text: string;
}

/** An offline stand-in for the model: drives the plugin's operator server through its real MCP tool surface. */
export type ScriptedOperator = (session: OperatorSession) => Promise<void>;

export interface ObserveContext {
  readonly workspace: Workspace;
  readonly tracker: TrackerFixture;
  /** The ordered trace so far (operator calls/results, daemon events, fixture writes). */
  readonly trace: readonly TraceEntry[];
  /** The attempt's ORCH_HOME; its daemons have stopped, so a case may read run stores under `runs/`. */
  readonly orchHome: string;
}

export type FixtureServer =
  | { name: string; command: string; args: string[] }
  | { name: string; url: string; close(): Promise<void> };

export interface EvalCase {
  id: string;
  description: string;
  /** Optional attempt-local MCP connector, exposed to both scripted and installed Codex sessions. */
  fixtureServer?(stateDir: string, tracker: TrackerFixture): FixtureServer | Promise<FixtureServer>;
  setup(ctx: SetupContext): void | Promise<void>;
  /** The short user prompt the evaluated session starts from. */
  prompt(ctx: PromptContext): string;
  /** The offline operator for this case; without one the case runs only with the codex operator. */
  scripted?: ScriptedOperator;
  /** Optional fixture barrier on operator results (see OperatorHooks). */
  hooks?: OperatorHooks;
  /**
   * The previous operator, optional: runs after setup and before the evaluated operator, through its own MCP session
   * against the same installed plugin server (whatever the evaluated operator is), and then disconnects without
   * stopping the daemon. Its calls are recorded as `fixture` entries (`prelude.call`, `prelude.result`), never as
   * operator calls, followed by `fixture:prelude.end` carrying the tracker mutation count at the handoff. Use it to leave
   * a run in the state a session must pick up.
   */
  prelude?: ScriptedOperator;
  /** What the grader sees, taken from the attempt's final state. Defaults to `{}` plus the trace. */
  observe?(ctx: ObserveContext): Record<string, unknown> | Promise<Record<string, unknown>>;
}

export interface Grade {
  pass: boolean;
  reason: string;
}

/** `grader.ts`: loaded only after the attempt ends. */
export interface Grader {
  /**
   * Strings that must never appear in the prompt or in the workspace as set up (expected decisions, labels). The
   * harness scans both before the operator starts; a hit ends the attempt as an error.
   */
  labels?: string[];
  grade(observation: Observation): Grade | Promise<Grade>;
}

export interface Observation {
  caseId: string;
  outcomeHint?: string;
  data: Record<string, unknown>;
  trace: readonly TraceEntry[];
  /** Tools the operator called, in order. */
  tools: string[];
}

export type TraceSource = 'operator' | 'daemon' | 'fixture' | 'harness';

export interface TraceEntry {
  seq: number;
  /** Milliseconds since the attempt started. */
  atMs: number;
  source: TraceSource;
  kind: string;
  [key: string]: unknown;
}

export type Outcome = 'passed' | 'failed' | 'error' | 'timeout';

export type Usage =
  | { available: true; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; reasoningTokens?: number; raw?: unknown }
  | { available: false; reason: string };

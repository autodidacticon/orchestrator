/**
 * Operator MCP server. See specs/operator-mcp. A stdio server a host session
 * runs; every tool forwards to the daemon's HTTP routes. Never opens the store.
 */
import { secretHash } from '../agent/auth.js';
import { prerequisiteShape } from '../agent/contract.js';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { mapIssues, ImportError, importOptionsSchema, issueRecordSchema, trackerSchema } from '../import/mapping.js';
import { createHmac, randomUUID } from 'node:crypto';
import { createRunWorkflow, importGraph, graphInput, runInput, savedRunRepo } from './run.js';
export { importGraph } from './run.js';
import { readCodexUsage, threadIdSchema } from './codex-usage.js';
import { listRuns, startDaemon, stopDaemon } from '../runs/lifecycle.js';
import { CODEX_SANDBOXES, COMMIT_POLICIES, EFFORT_LEVELS_ALL, EFFORT_LEVELS_BY_KIND, OPENCODE_DATA_DIRS, OPENCODE_PERMISSIONS, RUNNER_KINDS, type RunnerKind } from '../runner/selection.js';
import { foldRunnerArgs, type Overrides } from '../runs/resolve.js';
import {
  clampWait, defaultModeFor, digestSatisfies, kindOfRun, modeNoteFor,
  OperatorClient, type OperatorContext, type RepoClient, type Until, WAIT_CAP_MS, WAIT_DEFAULT_MS,
} from './mcp-client.js';
export {
  clampWait, defaultModeFor, digestSatisfies, kindOfRun, modeNoteFor,
  OperatorClient, type OperatorContext, type RepoClient, type Until, WAIT_CAP_MS, WAIT_DEFAULT_MS,
};

export const TOOL_NAMES = [
  'run', 'start', 'stop', 'status', 'runs', 'import_issues', 'import_graph', 'wait', 'review',
  'answer', 'cancel', 'reopen', 'unblock', 'accept', 'reject', 'pause', 'resume', 'logs',
  'outbox', 'ack', 'tracker_refreshed', 'nudge', 'proposals', 'accept_proposal', 'reject_proposal', 'accept_held', 'reject_held',
  'claim', 'claims_preview', 'release', 'launch_heartbeat', 'launch_report', 'launch_block', 'launch_prerequisite', 'launch_inbox', 'launch_log',
  'configure', 'dispatch_ready', 'dispatch_receipt', 'native_child_status', 'native_child_usage', 'attach_session', 'codex_ready_batch', 'codex_bootstrap', 'launch_bind_child', 'launch_usage',
] as const;

/** The worker tools: a `repo` they are passed binds that call only and never moves the session repository. See specs/operator-mcp "Operator MCP server". */
export const WORKER_TOOL_NAMES: ReadonlySet<string> = new Set(['dispatch_ready', 'dispatch_receipt', 'native_child_status', 'native_child_usage', 'codex_bootstrap', 'launch_bind_child', 'launch_usage', 'claim', 'claims_preview', 'release', 'launch_heartbeat', 'launch_report', 'launch_block', 'launch_prerequisite', 'launch_inbox', 'launch_log']);

/** The limit keys: durable overrides that every reader follows on the next tick. See specs/operator-mcp "Configure and start tools: limit keys". */
const limitMs = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const LIMIT_ARG_TEXT = {
  budgets: 'budgets.maxLaunchMs: the launch time budget in milliseconds (default 7200000); 0 disables it. A change applies on the next tick to every live launch and to status.',
  health:
    'health.stuckAfterMs (default 900000) flags a silent launch stuck; health.stuckFailAfterMs (default 2700000) fails it; milliseconds, and 0 disables a limit. With both above 0, stuckFailAfterMs must be above stuckAfterMs. A change applies on the next tick to every live launch, to claims made afterwards, and to status.',
};
const startLimitArgs = {
  budgets: z.object({ maxLaunchMs: limitMs.optional() }).strict().optional().describe(LIMIT_ARG_TEXT.budgets),
  health: z.object({ stuckAfterMs: limitMs.optional(), stuckFailAfterMs: limitMs.optional() }).strict().optional().describe(LIMIT_ARG_TEXT.health),
};
const configureLimitArgs = {
  budgets: z.object({ maxLaunchMs: limitMs.nullable().optional() }).strict().nullable().optional().describe(`${LIMIT_ARG_TEXT.budgets} A null leaf or a null budgets clears the override, so the value falls back to the file or the default.`),
  health: z
    .object({ stuckAfterMs: limitMs.nullable().optional(), stuckFailAfterMs: limitMs.nullable().optional() })
    .strict()
    .nullable()
    .optional()
    .describe(`${LIMIT_ARG_TEXT.health} A null leaf clears that override and a null health clears both, so the value falls back to the file or the default.`),
};

/**
 * The provider profile equivalence policy: one object, checked whole by the daemon's validator (so a refusal names the
 * field path inside it). See openspec/changes/provider-profile-equivalence design §4.
 */
const PROFILE_EQUIVALENCE_ARG_TEXT =
  'runner.profileEquivalence, the complete provider profile equivalence policy: { mode: off (the default) or pull-equivalent, matrix (a bundled revision, coding-v1), allowLossyEffort (default false), allowedTargets, endpointPolicies, aliases, targets, rules }. It replaces the policy in force as a whole, never field by field; an invalid, ambiguous, or missing-reference policy is refused naming its field, and nothing of the call is applied. config.profileEquivalence reports the policy in force with its source, revision (the matrix), digest, and matrixDigest. Leave it unset unless the user asks for it.';
const profileEquivalenceArg = z.record(z.unknown());

/** The runner arguments `start` and `configure` share. See specs/operator-mcp "Start tool" and "Configure tool". */
const RUNNER_ARG_TEXT = {
  runnerKind: 'The runner kind for launches prepared from now on: claude-code (the default), codex, opencode, or agy. A task payload runner or a runner:<kind> label overrides it per task.',
  model: 'The worker model of the kind in force, or of runnerKind in the same call, for launches prepared from now on (defaults: claude-code claude-opus-5-5, codex gpt-6-astra, opencode anthropic/claude-opus-5-5, agy gemini-4-neon); a task payload or a model:<name> label overrides it per task.',
  effort: 'The worker effort of the kind in force, or of runnerKind in the same call (default medium); low, medium, high, or xhigh for agy, plus max for claude-code and opencode (opencode passes it as --variant), and ultra for codex only. A task payload or an effort:<level> label overrides it per task.',
  claude: 'The claude-code model and effort, whichever kind is in force.',
  codex: 'The codex model and effort (default gpt-6-astra at medium), whichever kind is in force.',
  opencode: 'The opencode model (provider/model) and effort (default anthropic/claude-opus-5-5 at medium), whichever kind is in force.',
  agy: 'The agy (Google Antigravity) model and effort (default gemini-4-neon at medium), whichever kind is in force.',
  sandbox: 'The codex sandbox (codex.sandbox): read-only, workspace-write (the default), or danger-full-access.',
  networkAccess: 'Sets codex.networkAccess. true asks Codex to give a worker\'s commands network access under workspace-write. It widens what a worker can reach: set it only when the user says so. It applies to launches spawned or claimed after the change; false turns it off, null clears the override.',
  permission: 'The opencode permission (opencode.permission): derived (the default; commands outside the derived allow list are rejected and the agent asks with needsAccess) or allow (every command runs).',
  dataDir: 'The opencode data directory (opencode.dataDir): shared (the default; the user\'s opencode data directory) or launch (a fresh one per launch).',
  commit: 'The commit policy of runnerKind in the same call, else of the kind in force: agent (the agent commits) or daemon (the orchestrator commits at submit). Defaults: claude-code agent; codex daemon, or agent under danger-full-access; opencode agent.',
};

/** The repo argument every tool takes. See specs/operator-mcp "Operator MCP server". */
export const REPO_ARG_TEXT =
  "The absolute path of the session's project (any directory inside its git repository). A path inside a linked worktree, such as a launch worktree, names its repository's main working tree. Optional: without it the call uses the repo this session last passed to a tool other than claim, release and the launch_* tools (whose repo applies to that call only), else the server's --repo, ORCH_REPO, or the git top level of the server's working directory. A server whose working directory is not inside a git repository (a Codex or OpenCode plugin install runs it in the plugin root) refuses a call naming this argument until a repo is passed; pass it on every call.";

const text = (r: { status: number; body: unknown }) => ({
  content: [{ type: 'text' as const, text: JSON.stringify({ status: r.status, ...(typeof r.body === 'object' && r.body ? (r.body as object) : { body: r.body }) }) }],
  isError: r.status >= 400,
});

const failure = (err: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ status: 500, error: err instanceof Error ? err.message : String(err) }) }], isError: true });

async function guarded(fn: () => Promise<{ status: number; body: unknown }>) {
  try {
    return text(await fn());
  } catch (err) {
    return failure(err);
  }
}

export async function startOperatorServer(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { repo: { type: 'string' } }, allowPositionals: true });
  const client = new OperatorClient({ repo: values.repo, env });
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const server = new McpServer({ name: 'orchestrator-operator', version: '0.8.0' });
  // Every tool takes the optional repo; it is recorded for the session and never forwarded. The call is bound to its repository once, here, so concurrent calls naming different repos each reach their own daemon. See specs/operator-mcp "Operator MCP server".
  const tool = <S extends z.ZodRawShape>(name: string, config: { description: string; inputSchema: S }, cb: (a: z.objectOutputType<S, z.ZodTypeAny>, c: RepoClient, hostThread: unknown) => Promise<ReturnType<typeof text>>) =>
    server.registerTool(name, { ...config, inputSchema: { ...config.inputSchema, repo: z.string().optional().describe(REPO_ARG_TEXT) } }, (async (args: Record<string, unknown>, extra: { _meta?: Record<string, unknown> }) => {
      const { repo, ...rest } = args;
      let bound: string | undefined;
      try {
        const saved = name === 'run' && repo === undefined && typeof rest['runId'] === 'string' ? savedRunRepo(rest['runId'], env) : undefined;
        bound = await client.useRepo((repo as string | undefined) ?? saved, { remember: !WORKER_TOOL_NAMES.has(name) });
      } catch (err) {
        return failure(err);
      }
      return cb(rest as z.objectOutputType<S, z.ZodTypeAny>, client.at(bound), extra._meta?.['threadId'] ?? env['CODEX_THREAD_ID']);
    }) as never);
  const task = { task: z.string().describe('Task id as it appears in the graph, e.g. ENG-123') };
  const milestone = { milestone: z.string().describe('Milestone id') };

  const run = createRunWorkflow(env, true);
  tool('run', {
    description: 'Start or resume a graph by repository or run ID. Select this-session, headless or remote-pool. A supported native host passes its own verified session identity as threadId. Other sessions may observe an existing owner.',
    inputSchema: runInput,
  }, async (args, c) => guarded(() => run(args, c)));
  tool(
    'start',
    {
      description:
        'Legacy daemon control. Use run for destination selection. Start the daemon for this repository (idempotent): the repository named by repo, else the one this session last passed, else the server\'s --repo, ORCH_REPO, or working directory. Returns url, pid, run directory, graph path, the runner mode in force, and the resolved configuration: config (every key as { value, source }: argument, file, pinned, detected, default, or unresolved; runnerKind and the claude, codex, and opencode leaves included), toolchain (what detection found in the repository root), needsConfig (keys no layer supplied; checkCommand there means submitted work is held until it is set), and applied / rejected for the configuration arguments. mode: spawn (the daemon runs headless agents), pull (workers claim launches; this session works them through the run skill), or mixed; applied to a daemon already running too. Without mode, a run started from this plugin defaults to pull, or to spawn when the runner kind is codex or opencode (runnerKind here, or already in force for the run), Codex native workers use the orchestrator-work skill with attach_session; shell workers use orchestrator-work --runner <kind>; orchestrator.yaml runner.mode, or a mode the run chose before, wins, and a running daemon keeps its mode. modeNote in the result says when the spawn default applied, or warns that a codex or opencode run is in pull mode, naming the kind. budgets { maxLaunchMs } and health { stuckAfterMs, stuckFailAfterMs } set the limits in milliseconds (0 disables one). Configuration arguments become durable overrides for the run: passed to a daemon this call spawns, applied through the configuration route to one already running; integrationBranch is start-only and lands under rejected on a running daemon. A run started from this plugin holds every task whose model or effort comes from a built-in default until the value is set (configure, or the claude, codex, or opencode object): the profile hold, runner.confirmProfile, which a daemon this tool spawns turns on when neither orchestrator.yaml nor the run chose; orchestrator.yaml wins, and confirmProfile in the result says whether the hold is on. After an idle exit or a crash every other tool revives the daemon by itself.',
      inputSchema: {
        destination: z.never({ invalid_type_error: 'Pass destination to run.' }).optional(),
        mode: z.enum(['spawn', 'pull', 'mixed']).optional(),
        checkCommand: z.string().optional().describe('The command the verifier runs on every rebased submission, e.g. "npm test".'),
        integrationBranch: z.string().optional().describe('Start-only: the branch work is published to; pinned for the run once chosen.'),
        capacity: z.number().int().optional().describe('Agents in parallel.'),
        allowedTools: z.array(z.string()).optional().describe('Rules appended to the derived allow list for spawned Claude Code agents, e.g. "Bash(docker:*)".'),
        runnerCommand: z.string().optional().describe('The Claude Code runner command template; {allowedTools}, {model}, and {effort} are filled at spawn.'),
        runnerKind: z.enum(RUNNER_KINDS).optional().describe(RUNNER_ARG_TEXT.runnerKind),
        model: z.string().optional().describe(RUNNER_ARG_TEXT.model),
        effort: z.enum(EFFORT_LEVELS_ALL).optional().describe(RUNNER_ARG_TEXT.effort),
        claude: z.object({ model: z.string().optional(), effort: z.enum(EFFORT_LEVELS_BY_KIND['claude-code']).optional() }).optional().describe(RUNNER_ARG_TEXT.claude),
        codex: z.object({ model: z.string().optional(), effort: z.enum(EFFORT_LEVELS_BY_KIND.codex).optional() }).optional().describe(RUNNER_ARG_TEXT.codex),
        opencode: z.object({ model: z.string().optional(), effort: z.enum(EFFORT_LEVELS_BY_KIND.opencode).optional() }).optional().describe(RUNNER_ARG_TEXT.opencode),
        agy: z.object({ model: z.string().optional(), effort: z.enum(EFFORT_LEVELS_BY_KIND.agy).optional() }).optional().describe(RUNNER_ARG_TEXT.agy),
        sandbox: z.enum(CODEX_SANDBOXES).optional().describe(RUNNER_ARG_TEXT.sandbox),
        networkAccess: z.boolean().optional().describe(RUNNER_ARG_TEXT.networkAccess),
        permission: z.enum(OPENCODE_PERMISSIONS).optional().describe(RUNNER_ARG_TEXT.permission),
        dataDir: z.enum(OPENCODE_DATA_DIRS).optional().describe(RUNNER_ARG_TEXT.dataDir),
        commit: z.enum(COMMIT_POLICIES).optional().describe(RUNNER_ARG_TEXT.commit),
        ...startLimitArgs,
        profileEquivalence: profileEquivalenceArg.optional().describe(PROFILE_EQUIVALENCE_ARG_TEXT),
      },
    },
    async (a, c) =>
      guarded(async () => {
        const { mode, destination: _unsupported, ...rest } = a;
        const repo = await c.repo();
        // The kind in force decides the plugin's mode default: the argument, else the run's stored override, else orchestrator.yaml. See specs/operator-mcp "Start tool".
        const kind = rest.runnerKind ?? kindOfRun(repo, env);
        const defaultMode = defaultModeFor(kind);
        const overrides = foldRunnerArgs(Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)), kind) as Overrides;
        // A daemon this tool spawns holds default worker profiles unless the file or the run chose. See specs/operator-mcp "Start tool turns the profile hold on".
        const r = await startDaemon({ repo, env, mode, ...(mode ? {} : { defaultMode }), defaultConfirmProfile: true, ...(Object.keys(overrides).length ? { overrides } : {}) });
        const kindNow = r.config?.runnerKind.value ?? kind;
        // A pull run is judged by the kind the daemon resolved; the spawn default by the kind that chose it.
        const modeNote = modeNoteFor(r.mode === 'pull' ? kindNow : kind, r, mode !== undefined);
        return { status: 200, body: { ...r, ...(modeNote ? { modeNote } : {}) } };
      }),
  );
  tool(
    'configure',
    {
      description:
        'Set or clear configuration overrides on the running daemon through the configuration route: checkCommand (applies to every verifier job that starts checking afterwards), capacity (the next admission pass), allowedTools and runnerCommand (every Claude Code launch spawned afterwards), runnerKind (claude-code, codex, or opencode), model and effort (the worker defaults of the kind in force, or of runnerKind in the same call), codex { model, effort } and opencode { model, effort } (that kind\'s defaults whichever kind is in force), sandbox (codex.sandbox), permission and dataDir (opencode.permission, opencode.dataDir), and commit (the commit policy of the kind in force), all for every launch prepared afterwards. networkAccess (codex.networkAccess, true or false) applies to Codex launches spawned or claimed after the change. And the limits budgets { maxLaunchMs } and health { stuckAfterMs, stuckFailAfterMs }, in milliseconds, where 0 disables a limit and a change applies on the next tick to every live launch, to claims made afterwards, and to status (with both stuck limits above 0, stuckFailAfterMs must be above stuckAfterMs, else 400 naming the key). Defaults: claude-code runs claude-opus-5-5 at medium, codex runs gpt-6-astra at medium with sandbox workspace-write, opencode runs anthropic/claude-opus-5-5 (a provider/model id) at medium with permission derived and dataDir shared; effort is low, medium, high, xhigh, or max, and ultra is codex-only (refused with 400 naming the kind for a claude-code or opencode effort); a task payload or a runner:/model:/effort: label overrides them per task. A value sets the key; null clears it so the value falls back to the file, detection, or the default. Returns the new config block with applied; a 400 names an invalid key and value, a 409 names a start-only key (integrationBranch belongs to start). A change that would end a live launch (a lowered, cleared, or switched-on budgets.maxLaunchMs or health.stuckFailAfterMs that a running task\'s live launch is already past) is refused without endLive: a 409 with wouldEnd listing each launch, its taskId, limit, the new value and its elapsedMs or idleMs, and nothing of the call is applied. Show wouldEnd to the user and send endLive true only when the user says so.',
      inputSchema: {
        checkCommand: z.string().nullable().optional(),
        capacity: z.number().int().nullable().optional(),
        allowedTools: z.array(z.string()).nullable().optional(),
        runnerCommand: z.string().nullable().optional(),
        runnerKind: z.enum(RUNNER_KINDS).nullable().optional().describe(RUNNER_ARG_TEXT.runnerKind),
        model: z.string().nullable().optional().describe(RUNNER_ARG_TEXT.model),
        effort: z.enum(EFFORT_LEVELS_ALL).nullable().optional().describe(RUNNER_ARG_TEXT.effort),
        claude: z.object({ model: z.string().nullable().optional(), effort: z.enum(EFFORT_LEVELS_BY_KIND['claude-code']).nullable().optional() }).nullable().optional().describe(RUNNER_ARG_TEXT.claude),
        codex: z.object({ model: z.string().nullable().optional(), effort: z.enum(EFFORT_LEVELS_BY_KIND.codex).nullable().optional() }).nullable().optional().describe(RUNNER_ARG_TEXT.codex),
        opencode: z.object({ model: z.string().nullable().optional(), effort: z.enum(EFFORT_LEVELS_BY_KIND.opencode).nullable().optional() }).nullable().optional().describe(RUNNER_ARG_TEXT.opencode),
        agy: z.object({ model: z.string().nullable().optional(), effort: z.enum(EFFORT_LEVELS_BY_KIND.agy).nullable().optional() }).nullable().optional().describe(RUNNER_ARG_TEXT.agy),
        sandbox: z.enum(CODEX_SANDBOXES).nullable().optional().describe(RUNNER_ARG_TEXT.sandbox),
        networkAccess: z.boolean().nullable().optional().describe(RUNNER_ARG_TEXT.networkAccess),
        permission: z.enum(OPENCODE_PERMISSIONS).nullable().optional().describe(RUNNER_ARG_TEXT.permission),
        dataDir: z.enum(OPENCODE_DATA_DIRS).nullable().optional().describe(RUNNER_ARG_TEXT.dataDir),
        commit: z.enum(COMMIT_POLICIES).nullable().optional().describe(RUNNER_ARG_TEXT.commit),
        ...configureLimitArgs,
        profileEquivalence: profileEquivalenceArg.nullable().optional().describe(`${PROFILE_EQUIVALENCE_ARG_TEXT} null clears the override, so the policy falls back to orchestrator.yaml runner.profileEquivalence or the default (off).`),
        endLive: z
          .boolean()
          .optional()
          .describe('Confirm a change that would end live launches (the 409 wouldEnd list): the change is applied and the next tick ends them, each with an attempt spent. Not a configuration key and never stored. Send it only when the user says so, after showing wouldEnd.'),
      },
    },
    async ({ endLive, ...a }, c) =>
      guarded(async () => {
        const patch = Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined));
        // The commit policy binds to runnerKind in the same call, else to the kind in force on the daemon.
        const kind = a.commit === undefined || a.runnerKind ? (a.runnerKind ?? 'claude-code') : (((await c.call('GET', '/v1/config')).body['config'] as { runnerKind?: { value?: RunnerKind } } | undefined)?.runnerKind?.value ?? 'claude-code');
        return c.call('PUT', '/v1/config', { ...foldRunnerArgs(patch, kind), ...(endLive ? { endLive: true } : {}) });
      }),
  );
  tool('stop', { description: 'Stop the daemon. Agents keep running for adoption unless reap is true.', inputSchema: { reap: z.boolean().optional() } }, async (a, c) =>
    guarded(async () => {
      const r = await stopDaemon({ repo: await c.repo(), env, reap: a.reap });
      return { status: r.stopped ? 200 : 409, body: r };
    }),
  );
  tool('status', { description: 'Current run status: sets by state, stall roots, open questions, milestones awaiting review, run facts, stuck tasks, pause reason, cost and budgets, per-launch health (with interruptions, the kept releases a task absorbed), deferred: ready tasks held back because their scope overlaps a running, waiting, submitted, or claimable task (each with the ids it overlaps), limitPools: pools held by a provider rate or usage limit until their reset time, each { name, resetAt (epoch ms), reason, held }, idle: whether the daemon is quiescent and how long it has been idle against its exit window, attachments: the sessions attached and the launches each holds, config: every configuration key as { value, source } (runnerKind, the kind in force; allowedTools with its parts and whether the runner command applies it, claude-code only; model and effort of the kind in force likewise; the claude, codex, and opencode leaves such as codex.sandbox, codex.commit, and opencode.permission; each live launch also listing its own runner, model, and effort, and for a negotiated binding its profileResolution: requested selectors, source and effective profiles, serving route, endpoint-policy and adapter digests, deployment identity, effort action and outcome, worker id, rule, policy digests and warning), substitutionWarnings: one per translated binding (warning id, effort preserved, remapped or unadjustable, requested and effective profiles, message), claimableByKind: parked launches per runner kind, preparing: tasks whose launch is being prepared, prepareRetry: tasks that wait to be prepared again, ownershipPending: tasks waiting for tracker assignment, preparingByKind: preparation and ownership holds per runner kind, workByKind: per runner kind { verdict, claimable, preparing, working }, the verdict being finished, stalled, paused, claim, standby, human, or idle (whether a worker loop of that kind has work in sight), toolchain: the detection record for the repository root, and needsConfig: keys no layer supplied (checkCommand there holds submitted work until configure sets it), runner.confirmProfile: whether the profile hold is on, and profiles: what each group of tasks that have not started will run with (runner, model, effort), the source of each value (modelSource, effortSource: task, argument, file, or default), held (not launched until the values are set) and missing (the keys to set), with tasks and a sample of task ids, runnerAvailability: per runner kind a bounded, non-executing check (available: the CLI exists, login unknown; missing: no adapter or the executable is absent, so a spawn task is held before launch without an attempt and a parked launch is not spawned; unknown: a custom command or unverifiable state, never held) and unavailable: the requested profiles it holds with concrete alternatives from the matrix, none applied. refreshRunners: check runners again now, after installing one. Present even before a graph is loaded.', inputSchema: { refreshRunners: z.boolean().optional() } }, async (a, c) =>
    guarded(async () => {
      if (a.refreshRunners === true) await c.call('POST', '/v1/runners/availability/refresh');
      return c.call('GET', '/v1/status');
    }),
  );
  tool('runs', { description: 'List every run under ORCH_HOME with its repository, daemon liveness, and, for a daemon that is gone, its exit record (idle, stop, or signal with the last digest) or none after a crash.', inputSchema: {} }, async () =>
    guarded(async () => ({ status: 200, body: { runs: await listRuns(env) } })),
  );
  tool(
    'import_issues',
    {
      description:
        'Map normalized tracker issues to the run graph and import it. Children of root become tasks; blockedBy becomes deps; blockers outside the set, done, cancelled and in-progress issues become external nodes (done and cancelled ones already satisfied); root becomes a gated milestone. Acceptance criteria are parsed from the description under the configured heading. Records come from any tracker the session can read: Linear, Jira, or GitHub Issues (ids GH-<number>, urls on every record).',
      inputSchema: {
        root: z.string(),
        issues: z.array(issueRecordSchema),
        options: importOptionsSchema.partial().optional(),
        tracker: trackerSchema.optional().describe('The tracker these issues came from; recorded by the daemon so the run skill can mirror states and comments back. kind linear | atlassian | github; workspace is the Linear workspace, the Jira site, or the GitHub owner/repo; inProgressLabel (github only) names the label that stands for in progress.'),
      },
    },
    async (a, c) =>
      guarded(async () => {
        let mapped;
        const accepted = await c.call('GET', '/v1/proposals?status=accepted');
        const carried = ((accepted.body['proposals'] as Array<{ kind?: string; nodeId?: string; edge?: { task: string; prerequisite: { kind: string; id?: string; ref?: string } } }> | undefined) ?? [])
          .filter((p) => p.kind === 'dependency' && p.edge)
          .flatMap((p) => {
            const need = p.edge!.prerequisite;
            const blocker = need.kind === 'task' ? need.id : need.ref;
            return blocker ? [{ task: p.edge!.task, blocker, ...(need.kind === 'issue' && p.nodeId && p.nodeId !== need.ref ? { as: p.nodeId } : {}) }] : [];
          });
        try {
          mapped = mapIssues(a, carried);
        } catch (err) {
          if (err instanceof ImportError) return { status: 400, body: { error: err.message, details: err.details } };
          throw err;
        }
        const r = await c.call('PUT', '/v1/graph', { content: mapped.content, ...(a.tracker ? { tracker: { ...a.tracker, importRoot: a.root, ...(a.options ? { importOptions: a.options } : {}) } } : {}) });
        return { status: r.status, body: { ...r.body, summary: mapped.summary } };
      }),
  );
  tool('import_graph', {
    description: 'Import a supplied YAML or JSON graph. For a repository file pass path alone, relative to the bound repository root. The operator reads it once and sends it through normal graph validation. Alternatively supply content or nodes.',
    inputSchema: graphInput,
  }, async (args, c) => guarded(() => importGraph(args, c)));
  tool(
    'wait',
    {
      description: `Block until something happens. Returns events after afterSeq (default: now), the latest seq, and a digest (openQuestions, awaitingReview, finished, stalled, stuck, pausedReason, deferred: the count of ready tasks held back by scope overlap, limitPools: pools held by a provider limit, each { name, resetAt, held }, needsConfig: configuration keys still unresolved, with checkCommand meaning submitted work is held until configure sets it, outboxPending, outboxReady: an enabled tracker has a listable effect, trackerRefreshDue: tracker.refreshMs has passed since the last tracker read (with trackerReadAt, trackerImport and trackerAcceptedBlockers: the outside issues an operator accepted as a task's prerequisite, each { task, ref, node }, to read with the rest of the refresh), trackerEnabled, trackerAnswersFromComments, trackerErrors, profileHeld: per runner kind the tasks held by the profile hold, with the keys missing and the count of tasks, outOfScope: per task whose published diff left its declared scope, the files outside it (a report, never a hold), heldForAccept: present only while a green job is held because its diff modifies or deletes a verifier.protectedPaths file, per task its jobId, holdId and files (answer with accept_held or reject_held, passing the holdId), runnerUnavailable: requested spawn profiles whose runner is confirmed missing, with held and parked counts and proposed alternative selectors (none applied), workByKind: per runner kind { verdict, claimable, preparing, working } as in status). until: question | review | finished | stalled | actionable | any; actionable monitors spawn runs for operator decisions, pending tracker work or termination, omits routine events and advances seq over them. Read outbox only when outboxReady. Use any for detailed progress; any also returns on launch.stuck, launch.unstuck, and budget.exceeded. timeoutMs default ${WAIT_DEFAULT_MS}, cap ${WAIT_CAP_MS}. A milestone's submitted transition event comes cut like the review index (diffStat cut to review.statLines file lines, each closure summary cut to review.summaryChars with summaryLength, and an omitted list); the review tool holds the rest. Loop on this instead of polling status.`,
      inputSchema: { compact: z.boolean().optional().describe('For actionable waits, return only active decisions and the IDs completed at finish.'), afterSeq: z.number().int().nonnegative().optional(), timeoutMs: z.number().int().nonnegative().optional(), until: z.enum(['question', 'review', 'finished', 'stalled', 'actionable', 'any']).optional() },
    },
    async (a, c) => guarded(() => c.wait(a)),
  );
  tool(
    'review',
    {
      description:
        'Review a submitted gated milestone. By default an index (view "index"): pinned integrationSha, reviewVersion, tag, a cut diff stat, ' +
        'per task its title, status, publishedSha, a cut summary with summaryLength, acceptanceCount, changedFileCount and outOfScopeFiles (the published files outside the declared scope of the task, when any), and the milestone\'s ' +
        'acceptance criteria; `omitted` lists what the cuts left out and how to fetch it. task: one closure task\'s whole report and its own ' +
        'acceptance criteria (view "task"). full: true for the whole bundle (view "full"), which can be too large for a client at a big ' +
        'milestone. statLines and summaryChars override the index cuts for this call. Every answer repeats integrationSha and reviewVersion for accept. ' +
        'A task whose published work ran under a negotiated profile binding also carries profileWarning in the index (warning id, effort: preserved, remapped or unadjustable, requested and effective profiles) ' +
        'and profileResolution in the task and full views (requested selectors, source and effective profiles, serving route, endpoint-policy and adapter digests, deployment identity, effort action, worker id, rule and policy digests).',
      inputSchema: {
        ...milestone,
        task: z.string().optional().describe('A task in the milestone\'s closure: return its whole report'),
        full: z.boolean().optional().describe('true: the whole bundle, which can be too large for a client'),
        statLines: z.number().int().nonnegative().optional().describe('Diff stat file lines the index keeps (default: review.statLines)'),
        summaryChars: z.number().int().nonnegative().optional().describe('Summary characters the index keeps per task (default: review.summaryChars)'),
      },
    },
    async (a, c) => {
      const qs = new URLSearchParams();
      if (a.task !== undefined) qs.set('task', a.task);
      if (a.full === true) qs.set('full', 'true');
      if (a.statLines !== undefined) qs.set('statLines', String(a.statLines));
      if (a.summaryChars !== undefined) qs.set('summaryChars', String(a.summaryChars));
      const query = qs.toString();
      return guarded(() => c.call('GET', `/v1/milestones/${encodeURIComponent(a.milestone)}/review${query ? `?${query}` : ''}`));
    },
  );
  tool('answer', { description: 'Answer a waiting or blocked task\'s question. When relaying a tracker comment, pass its author and the comment id, both or neither (the daemon answers 400 to one alone): the daemon refuses with 403 an author not in the policy\'s answerAuthors. Leave both out for an answer typed in the session.', inputSchema: { ...task, text: z.string(), author: z.string().optional(), commentId: z.string().optional() } }, async (a, c) =>
    guarded(() => c.call('POST', `/v1/tasks/${encodeURIComponent(a.task)}/answer`, { text: a.text, author: a.author, commentId: a.commentId })),
  );
  tool('cancel', { description: 'Cancel a task. release: let dependents proceed as if it were done.', inputSchema: { ...task, reason: z.string().optional(), release: z.boolean().optional() } }, async (a, c) =>
    guarded(() => c.call('POST', `/v1/tasks/${encodeURIComponent(a.task)}/cancel`, { reason: a.reason ?? 'cancelled by operator', release: a.release ?? false })),
  );
  tool(
    'reopen',
    {
      description:
        'Reopen a done or cancelled task. Without cascade it is refused with blockers when a started task depends on it (milestones are transparent and reset). With cascade it records a plan that resets every started dependent and returns it as reset: [{ id, from }].',
      inputSchema: { ...task, cascade: z.boolean().optional() },
    },
    async (a, c) => guarded(() => c.call('POST', `/v1/tasks/${encodeURIComponent(a.task)}/reopen`, { cascade: a.cascade ?? false })),
  );
  tool('proposals', { description: 'Agent proposals: follow-up tasks, and kind dependency (a blocked task waiting on an existing task or outside issue, with its edge): pending by default, or accepted, rejected, all.', inputSchema: { status: z.enum(['pending', 'accepted', 'rejected', 'all']).optional() } }, async (a, c) =>
    guarded(() => c.call('GET', `/v1/proposals${a.status ? `?status=${a.status}` : ''}`)),
  );
  tool(
    'accept_proposal',
    {
      description: 'Accept a proposal into the graph: a follow-up appends a task depending on the proposer (and joins its gated milestone); nodeId is the tracker issue key when the session created one, payload extra fields for the node. A kind dependency proposal adds its edge to the blocked task, which then waits for the prerequisite and resumes: create no tracker issue for it.',
      inputSchema: { id: z.string(), nodeId: z.string().optional(), payload: z.record(z.unknown()).optional() },
    },
    async (a, c) => guarded(() => c.call('POST', `/v1/proposals/${encodeURIComponent(a.id)}/accept`, { nodeId: a.nodeId, payload: a.payload })),
  );
  tool('reject_proposal', { description: 'Reject a proposal with a note.', inputSchema: { id: z.string(), note: z.string() } }, async (a, c) =>
    guarded(() => c.call('POST', `/v1/proposals/${encodeURIComponent(a.id)}/reject`, { note: a.note })),
  );
  tool('unblock', { description: 'Return a blocked task to unstarted, optionally with an answer or accepting a remediation candidate.', inputSchema: { ...task, answer: z.string().optional(), acceptCandidate: z.boolean().optional() } }, async (a, c) =>
    guarded(() => c.call('POST', `/v1/tasks/${encodeURIComponent(a.task)}/unblock`, { answer: a.answer, acceptCandidate: a.acceptCandidate ?? false })),
  );
  tool('accept_held', { description: 'Accept a submitted task whose green job is held because its diff modifies or deletes a file matching verifier.protectedPaths (digest.heldForAccept names the task, its holdId and the files). Pass the holdId you were shown: a different or newer hold is refused. The job publishes; when the integration head moved while it was held it is rebased and checked again first, and a recheck that gives a different protected change holds it again for another decision.', inputSchema: { ...task, hold: z.string() } }, async (a, c) =>
    guarded(() => c.call('POST', `/v1/tasks/${encodeURIComponent(a.task)}/accept-held`, { hold: a.hold })),
  );
  tool('reject_held', { description: 'Reject a held job with a reason: the task fails and its next brief carries the reason. Pass the holdId you were shown: a different or newer hold is refused.', inputSchema: { ...task, hold: z.string(), reason: z.string() } }, async (a, c) =>
    guarded(() => c.call('POST', `/v1/tasks/${encodeURIComponent(a.task)}/reject-held`, { hold: a.hold, reason: a.reason })),
  );
  tool('accept', { description: 'Accept a submitted milestone at the given pinned sha and review version (from review).', inputSchema: { ...milestone, sha: z.string(), version: z.number().int() } }, async (a, c) =>
    guarded(() => c.call('POST', `/v1/milestones/${encodeURIComponent(a.milestone)}/accept`, { sha: a.sha, version: a.version })),
  );
  tool('reject', { description: 'Reject a submitted milestone with a note; it becomes blocked until repaired and unblocked.', inputSchema: { ...milestone, note: z.string() } }, async (a, c) =>
    guarded(() => c.call('POST', `/v1/milestones/${encodeURIComponent(a.milestone)}/reject`, { note: a.note })),
  );
  tool('pause', { description: 'Stop admitting new launches; running work continues and is verified.', inputSchema: {} }, async (_a, c) => guarded(() => c.call('POST', '/v1/pause')));
  tool('resume', { description: 'Resume admission after a pause. Refused with 409 while the run cost is at or above the ceiling unless overrideBudget is true, which raises the ceiling by one budget.', inputSchema: { overrideBudget: z.boolean().optional() } }, async (a, c) =>
    guarded(() => c.call('POST', '/v1/resume', { overrideBudget: a.overrideBudget ?? false })),
  );
  tool('nudge', { description: 'Queue a message for a running task\'s agent (delivered on its next inbox call). 409 when the task has no live launch.', inputSchema: { ...task, message: z.string() } }, async (a, c) =>
    guarded(() => c.call('POST', `/v1/tasks/${encodeURIComponent(a.task)}/nudge`, { message: a.message })),
  );
  tool('logs', { description: 'Captured output of a task\'s launch (latest by default).', inputSchema: { ...task, launch: z.number().int().optional() } }, async (a, c) =>
    guarded(() => c.call('GET', `/v1/tasks/${encodeURIComponent(a.task)}/logs${a.launch ? `?launch=${a.launch}` : ''}`)),
  );

  tool(
    'outbox',
    {
      description: 'Pending tracker effects (assign, setState, comment) in id order with the tracker policy. Assignment gates launch: read current owners, assign only when unassigned, verify, then ack with { assigned, assignees, reason? }. Apply each with the session\'s tracker tools, then ack.',
      inputSchema: { after: z.number().int().nonnegative().optional(), limit: z.number().int().positive().optional() },
    },
    async (a, c) => guarded(() => c.call('GET', `/v1/outbox?after=${a.after ?? 0}&limit=${a.limit ?? 50}`)),
  );
  tool(
    'ack',
    {
      description: 'Acknowledge an outbox effect with the vendor result (e.g. { commentId }), or reject it with error text; exactly one of result or error. The answer carries the effect\'s id and state (id, taskId, kind, status, attempts, result, error), not its payload.',
      inputSchema: { id: z.number().int(), result: z.record(z.unknown()).optional(), error: z.string().optional() },
    },
    async (a, c) =>
      guarded(async () => {
        const hasResult = a.result !== undefined;
        const hasError = a.error !== undefined;
        if (hasResult === hasError) return { status: 400, body: { error: 'exactly one of result or error is required' } };
        return hasError
          ? c.call('POST', `/v1/outbox/${a.id}/nack`, { error: a.error })
          : c.call('POST', `/v1/outbox/${a.id}/ack`, { result: a.result });
      }),
  );

  tool(
    'tracker_refreshed',
    {
      description: 'Report a due tracker refresh. Pass observed: the tracker identity to what you read of each issue (updated, state, revision, title, description, blockers, labels, assignees; absent: true for an issue the tracker confirms is gone). The daemon compares it with the recorded observations: unchanged: true ends the refresh until tracker.refreshMs passes again; unchanged: false names the changed identities, and you then re-read the root and call import_issues. With failed: true the tracker or the import could not be read completely: the interval restarts, trackerReadAt does not move and observed is kept.',
      inputSchema: { failed: z.boolean().optional(), observed: trackerSchema.innerType().shape.observed },
    },
    async (a, c) => guarded(() => c.call('POST', '/v1/tracker/refreshed', a.failed === true ? { failed: true } : a.observed ? { observed: a.observed } : {})),
  );

  // A receipt is private to this MCP connection and stable across retries of the same offer.
  const receiptSecret = randomUUID();
  // Stable on bootstrap retry, private to this MCP transport, host thread, repository and launch.
  const lifecycleGrant = (repo: string, child: string, launchId: string) =>
    createHmac('sha256', receiptSecret).update(JSON.stringify(['codex.lifecycle', repo, child, launchId])).digest('hex');
  tool('dispatch_ready', {
    description: 'Poll ready work for the attached native host. Pass each offer and its private receipt to claim.',
    inputSchema: { capacity: z.number().int().nonnegative(), runner: z.enum(RUNNER_KINDS), executionProfile: z.record(z.unknown()).optional() },
  }, async (args, c) => guarded(async () => {
    if (!client.nativeSession) return { status: 409, body: { error: 'Attach the native session before dispatching.' } };
    const r = await c.call('POST', '/v1/dispatch/ready', { ...args, native: true, access: 'local' });
    if (r.status !== 200) return r;
    const offers = (r.body['offers'] as { offerId: string }[]).map(offer => ({
      ...offer, receiptKey: createHmac('sha256', receiptSecret).update(offer.offerId).digest('hex'),
    }));
    return { ...r, body: { ...r.body, offers } };
  }));
  tool('dispatch_receipt', {
    description: 'Begin a claimed launch’s spawn or confirm its native worker reference. Spawn only after a spawn action.',
    inputSchema: { launchId: z.string(), token: z.string(), operation: z.enum(['begin', 'confirm']), workerRef: z.string().optional(), attempt: z.string().optional().describe('An id this consumer chose for its first start: a repeat begin with it is told to spawn again, and a handback with it returns the unused grant.') },
  }, async ({ launchId, token, ...body }, c) => guarded(() => c.call('POST',
    `/v1/launches/${encodeURIComponent(launchId)}/dispatch-receipt`, body, 30_000, { authorization: `Bearer ${token}` })));
  tool('native_child_usage', {
    description: 'Post host-observed usage of the owned and bound native child. Omit this call when usage is unavailable.',
    inputSchema: { launchId: z.string(), workerId: z.string(), childId: z.string(), usage: z.object({
      model: z.string().optional(), tokens: z.object({
        input: z.number().int().nonnegative(), output: z.number().int().nonnegative(),
        cachedInput: z.number().int().nonnegative().optional(), cacheWriteInput: z.number().int().nonnegative().optional(),
        reasoningOutput: z.number().int().nonnegative().optional(),
      }),
    }) },
  }, async ({ launchId, workerId, childId, usage }, c) => guarded(async () => {
    if (client.nativeHost !== 'claude-code' && client.nativeHost !== 'opencode') return { status: 409, body: { error: 'This host uses launch_usage for verified usage.' } };
    const url = `/v1/launches/${encodeURIComponent(launchId)}`;
    const owned = await c.call('GET', url + '/child?workerId=' + encodeURIComponent(workerId));
    if (owned.status !== 200) return owned;
    if ((owned.body['native'] as { child?: string }).child !== childId) return { status: 409, body: { error: 'Usage requires this launch’s bound child' } };
    return c.call('POST', url + '/usage', { workerId, usage });
  }));
  tool('native_child_status', {
    description: 'Read the daemon launch state and bound child for this coordinator-owned worker.',
    inputSchema: { launchId: z.string(), workerId: z.string() },
  }, async ({ launchId, workerId }, c) => guarded(() => c.call('GET', `/v1/launches/${encodeURIComponent(launchId)}/child?workerId=${encodeURIComponent(workerId)}`)));
  tool('attach_session', {
    description: 'Bind this operator server to its host session before native work. Use the host-provided session ID (CODEX_THREAD_ID in Codex). Verifies thread-scoped cleanup support. Immutable for this server; no process-ancestry fallback.',
    inputSchema: { threadId: runInput.threadId.unwrap() },
  }, async ({ threadId }, c) => guarded(() => c.attachSession(threadId)));
  tool('codex_ready_batch', {
    description: 'Receive one bounded wave of fresh native spawn instructions for this chat. After a completed turn, explicitly resume this same chat to receive queued work.',
    inputSchema: { capacity: z.number().int().min(1).max(16), executionProfile: z.record(z.unknown()).optional(), waitMs: z.number().int().min(0).max(WAIT_CAP_MS).optional() },
  }, async ({ capacity, executionProfile, waitMs }, c, hostThread) => guarded(async () => {
    const thread = threadIdSchema.safeParse(hostThread);
    if (!thread.success) return { status: 409, body: { error: 'Ready batches require the calling Codex thread identity.' } };
    const attached = await c.attachSession(thread.data);
    if (attached.status !== 200) return attached;
    const deadline = Date.now() + (waitMs ?? 0);
    for (;;) {
      const r = await c.call('POST', '/v1/dispatch/codex/batch', { capacity, executionProfile });
      if (r.status !== 200 || (r.body.batch as unknown[]).length || Date.now() >= deadline ||
          ['human', 'finished', 'stalled', 'paused'].includes(String(r.body.verdict))) return r;
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, deadline - Date.now())));
    }
  }));
  tool('codex_bootstrap', {
    description: 'Fresh child only. Bind this host thread to its private launch reference before reading the brief, editing, or reporting. Repeat a pending response in this same first turn.',
    inputSchema: { launchId: z.string().uuid(), bootstrap: z.string().uuid() },
  }, async (args, c, hostThread) => guarded(async () => {
    const child = threadIdSchema.safeParse(hostThread);
    if (!child.success) return { status: 409, body: { error: 'Missing calling Codex child identity.' } };
    return c.call('POST', '/v1/dispatch/codex/bootstrap', { ...args, child: child.data, lifecycleHash: secretHash(lifecycleGrant(await c.repo(), child.data, args.launchId)) });
  }));
  tool('launch_bind_child', {
    description: 'Coordinator: bind a fresh native child to its claimed launch, once per launch and once per child. Call immediately after spawn. Same binding is idempotent; another worker or coordinator is refused. Never reuse a child for another launch.',
    inputSchema: { launchId: z.string(), workerId: z.string(), childId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) },
  }, async ({ launchId, ...body }, c) => guarded(() => c.call('POST', `/v1/launches/${encodeURIComponent(launchId)}/child`, body)));
  tool('launch_usage', {
    description: 'Coordinator: collect local Codex runtime usage for a bound, completed native child. Reads runtime records, verifies child/parent/model and single completed turn, deduplicates responses, posts usage once. Pending/unmetered returns a reason and never records fabricated zero counts. No model-supplied counts or transcript path.',
    inputSchema: { launchId: z.string(), workerId: z.string() },
  }, async ({ launchId, workerId }, c) => guarded(async () => {
    const r = await c.call('GET', `/v1/launches/${encodeURIComponent(launchId)}/child?workerId=${encodeURIComponent(workerId)}`);
    if (r.status !== 200) return r;
    const native = r.body['native'] as { coordinator: string; child?: string };
    if (!native.child) return { status: 409, body: { error: 'bind the child before collecting its usage' } };
    const usage = await readCodexUsage(env, native.child, native.coordinator, String(r.body['model']));
    if (usage.state !== 'ready') return { status: 200, body: { recorded: false, ...usage } };
    const recorded = await c.call('POST', `/v1/launches/${encodeURIComponent(launchId)}/usage`, { workerId, usage: { tokens: usage.tokens } });
    return { ...recorded, body: { ...recorded.body, state: 'ready', responses: usage.responses } };
  }));

  // Pull runner: a session subagent claims a prepared launch and acts as its agent through token-scoped tools. See specs/operator-mcp "Worker tools".
  tool(
    'claim',
    {
      description: 'Claim the oldest parked launch (or a named task\'s) for a worker id. Returns launchId, taskId, token, worktree, briefPath, brief, baseSha, apiUrl, runner (the CLI the launch was prepared for), model, effort, the lease (leaseTtlMs, leaseExpiresAt, and lease { ttlMs, expiresAt, renewEveryMs }: the worker must call a launch tool at least every renewEveryMs, a third of the TTL, and run longer commands in the background), and pending when a question is open. brief: false leaves out only the parsed brief (every other field is kept): a local answer still carries briefPath, the brief file to read instead, and a remote answer, which has no briefPath, still carries briefMarkdown, the whole brief text. It is for a claimer that only passes the claim on. runner filters by the kinds this worker can run (one or a list); a named task of another kind is 409. Idempotent: the same worker id gets its launch back. 404 when nothing is claimable (for the runner filter) or the run is paused. A negotiated claim (executionProfile with claimKey, graphRev and policyDigest from claims_preview) may answer 202 with pending: true and retryAfterMs and no token: repeat the identical call after that delay; its 200 also carries binding (the bound target and any translation warning).',
      inputSchema: { workerId: z.string(), taskId: z.string().optional(), offerId: z.string().optional(), receiptKey: z.string().optional(), access: z.enum(['local', 'remote']).optional(), runner: z.union([z.enum(RUNNER_KINDS), z.array(z.enum(RUNNER_KINDS))]).optional(), brief: z.boolean().optional(), native: z.boolean().optional().describe('Coordinator-owned native claim. Attach the session first and use local access and the matching host runner. Its MCP server renews the lease automatically; heartbeat still reports progress.'),
        // Negotiated claim (provider-profile-equivalence 4.2): forwarded unchanged; a claim without them is the exact, legacy claim.
        executionProfile: z.record(z.string(), z.unknown()).optional().describe('Negotiated claim: the worker execution profile (protocol, runner, inventory, optional digest), the same object claims_preview took. Send it with claimKey, and graphRev and policyDigest from the preview.'),
        claimKey: z.string().optional().describe('Negotiated claim: the worker secret claim key (16 to 240 characters). Repeat a 202 pending claim with the identical key and body.'),
        graphRev: z.string().optional().describe('Negotiated claim: the graphRev the preview answered.'),
        policyDigest: z.string().optional().describe('Negotiated claim: the policyDigest the preview answered.'),
      },
    },
    async (a, c) =>
      guarded(async () => {
        await c.register();
        const r = await c.call('POST', '/v1/claims', { workerId: a.workerId, taskId: a.taskId, offerId: a.offerId, receiptKey: a.receiptKey, access: a.access, runner: a.runner, native: a.native, attachment: client.attachmentId, executionProfile: a.executionProfile, claimKey: a.claimKey, graphRev: a.graphRev, policyDigest: a.policyDigest });
        if (a.native && r.status === 200) await c.renewNative(r.body);
        // The daemon's route is unchanged; the tool drops the brief so a large one cannot push the answer over the tool-output limit. See specs/operator-mcp "Worker tools".
        if (a.brief === false && r.body && typeof r.body === 'object' && !Array.isArray(r.body)) {
          const { brief: _brief, ...rest } = r.body as Record<string, unknown>;
          return { ...r, body: rest };
        }
        return r;
      }),
  );
  // The claims preview (provider-profile-equivalence 2.3): read-only, so the tool neither registers nor sends an attachment.
  tool(
    'claims_preview',
    {
      description:
        "Read-only: what this worker could claim now, without claiming. Pass the runner filter, access, and optionally workerId and executionProfile (the negotiation protocol object a negotiated claim sends; never a claimKey). Returns verdict (this worker's own work verdict: finished, stalled, paused, claim, standby, human, or idle), counts { claimable, preparing, working } for this worker only (they overlap other workers' counts: never sum them as fleet capacity), eligible (taskId, launchId, claim: exact or negotiated, outcome, effective profile, and for a translated one source, ruleId and warning), incompatible (taskId, launchId, reason, detail), reserved (launches another negotiated claim holds), negotiation { requested, available, code, reason }, claimWith (exact or negotiated: the claim to send next), graphRev and policyDigest (send them with a negotiated claim), and held or pendingBinding when this worker already has one. Allocates no launch, token, lease, attempt or reservation: a later claim rechecks everything and may find a task taken. status workByKind keeps its exact per-kind meaning.",
      inputSchema: {
        workerId: z.string().optional(),
        access: z.enum(['local', 'remote']).optional(),
        runner: z.union([z.enum(RUNNER_KINDS), z.array(z.enum(RUNNER_KINDS))]).optional(),
        executionProfile: z.record(z.string(), z.unknown()).optional().describe('The worker execution profile (protocol, runner, inventory, optional digest), as a negotiated claim sends it.'),
      },
    },
    async (a, c) => guarded(() => c.call('POST', '/v1/claims/preview', { workerId: a.workerId, access: a.access, runner: a.runner, executionProfile: a.executionProfile, ...(client.nativeSession ? { native: true, attachment: client.attachmentId } : {}) })),
  );
  tool(
    'release',
    {
      description:
        'Hand a claimed launch back with a reason. Untouched: the task returns to unstarted at no cost; after progress: a failed attempt, unless keep is true, which commits uncommitted work on the launch branch, keeps the branch, and returns the task to unstarted at no cost with an interrupted context for the next brief (bounded by daemon.maxKeptReleases). A remote launch commits and pushes its work itself and passes headSha (the pushed launch branch tip, full sha) and optionally wipCommit; with keep, origin must hold headSha as the branch tip, or the answer is 409 and the launch stays live.',
      inputSchema: { launchId: z.string(), reason: z.string(), keep: z.boolean().optional(), headSha: z.string().optional(), wipCommit: z.string().optional(), attempt: z.string().optional(), unstarted: z.boolean().optional().describe('A handback before the agent started: refused while a start was already authorized for the launch, so it never ends another consumer\'s run.'), limit: z.object({ detail: z.string(), resetAt: z.number().optional(), resetAfterMs: z.number().optional() }).optional().describe('A verified provider rate or usage limit that ended the launch: it spends no attempt and holds the pool until its reset.') },
    },
    async (a, c) =>
      guarded(() =>
        c.call('POST', `/v1/launches/${encodeURIComponent(a.launchId)}/release`, { reason: a.reason, ...(a.unstarted ? { unstarted: true } : {}), ...(a.attempt ? { attempt: a.attempt } : {}), ...(a.limit ? { limit: a.limit } : {}), ...(a.keep ? { keep: true } : {}), ...(a.headSha ? { headSha: a.headSha } : {}), ...(a.wipCommit ? { wipCommit: a.wipCommit } : {}) }),
      ),
  );
  const scoped = { launchId: z.string(), token: z.string().optional().describe('Omit after native Codex bootstrap.') };
  const forwardLaunch = async (c: RepoClient, hostThread: unknown, op: 'heartbeat' | 'report' | 'block' | 'prerequisite' | 'log' | 'inbox', launchId: string, token: string | undefined, body: Record<string, unknown>, timeoutMs = 30_000) => {
    const child = threadIdSchema.safeParse(hostThread);
    if (token === undefined && !child.success) return { status: 403, body: { error: 'A bound Codex child or launch token is required.' } };
    const headers: Record<string, string> = token !== undefined ? { authorization: `Bearer ${token}` } :
      { authorization: `Bearer ${lifecycleGrant(await c.repo(), child.data!, launchId)}`, 'x-orch-bound-child': child.data! };
    return c.call(op === 'inbox' ? 'GET' : 'POST', `/v1/launches/${encodeURIComponent(launchId)}/${op}`, body, timeoutMs, headers);
  };
  tool('launch_heartbeat', { description: 'Worker: renew the lease and report progress text for a claimed launch. Call it at least every lease.renewEveryMs from the claim (a third of the lease TTL), also while a long command runs in the background.', inputSchema: { ...scoped, progress: z.string().optional() } }, async ({ launchId, token, ...body }, c, hostThread) =>
    guarded(() => forwardLaunch(c, hostThread, 'heartbeat', launchId, token, body)),
  );
  tool(
    'launch_report',
    {
      description:
        'Worker: final report for a claimed launch. kind=submit needs a committed, clean worktree (409 with the dirty files otherwise: commit and call again with the same seq); ' +
        'on a remote launch it needs sealedSha, the launch branch tip pushed to origin (409 branchNotPushed or shaMismatch otherwise, 503 when origin cannot be fetched: call again with the same seq). ' +
        'kind=fail gives up. seq increases per call.',
      inputSchema: {
        ...scoped,
        seq: z.number().int().nonnegative(),
        kind: z.enum(['submit', 'fail']),
        summary: z.string().optional(),
        interfaces: z.array(z.string()).optional(),
        decisions: z.array(z.string()).optional(),
        deviations: z.array(z.string()).optional(),
        followUps: z.array(z.string()).optional(),
        tests: z.array(z.string()).optional(),
        acceptance: z.array(z.object({ criterion: z.string(), evidence: z.string() })).optional(),
        noChanges: z.object({ justification: z.string() }).optional(),
        sealedSha: z.string().optional().describe('Remote launch: the full sha of the launch branch tip pushed to origin. Ignored on a local launch.'),
        proposals: z.array(z.object({ title: z.string(), description: z.string(), acceptanceCriteria: z.array(z.string()), deps: z.array(z.string()).optional(), scope: z.array(z.string()).optional(), labels: z.array(z.string()).optional() })).optional(),
        tried: z.string().optional(),
        why: z.string().optional(),
        whatWouldUnblock: z.string().optional(),
      },
    },
    async ({ launchId, token, ...body }, c, hostThread) => guarded(() => forwardLaunch(c, hostThread, 'report', launchId, token, body)),
  );
  tool(
    'launch_block',
    {
      description: `Worker: ask a human a question for a claimed launch. Returns { answer } when it arrives within ${WAIT_CAP_MS / 1000}s, otherwise { pending: true, seq }: call again with the same seq until the answer comes.`,
      inputSchema: {
        ...scoped,
        seq: z.number().int().nonnegative(),
        kind: z.enum(['needsDecision', 'needsAccess', 'impossible', 'dependencyCancelled', 'outOfScope', 'insufficientSpec', 'milestoneRejected']),
        message: z.string(),
        options: z.array(z.string()).optional(),
      },
    },
    async ({ launchId, token, ...body }, c, hostThread) =>
      guarded(async () => {
        try {
          return await forwardLaunch(c, hostThread, 'block', launchId, token, body, WAIT_CAP_MS);
        } catch (err) {
          if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return { status: 200, body: { pending: true, seq: body['seq'] } };
          throw err;
        }
      }),
  );
  tool(
    'launch_prerequisite',
    {
      description:
        'Worker: report that the claimed launch\'s task first needs another task or an outside issue, and stop. The work is kept (a remote launch needs sealedSha, the pushed branch tip, as launch_report does) and the dependency is proposed for the operator to accept. Not for a question (launch_block) or a follow-up (launch_report proposals).',
      inputSchema: {
        ...scoped,
        ...prerequisiteShape,
        sealedSha: z.string().optional().describe('Remote launch: the full sha of the launch branch tip pushed to origin. Ignored on a local launch.'),
      },
    },
    async ({ launchId, token, ...body }, c, hostThread) => guarded(() => forwardLaunch(c, hostThread, 'prerequisite', launchId, token, body)),
  );
  tool('launch_inbox', { description: 'Worker: pending notices for a claimed launch (stuck, nudge, baseMoved, payloadChanged).', inputSchema: scoped }, async ({ launchId, token }, c, hostThread) =>
    guarded(() => forwardLaunch(c, hostThread, 'inbox', launchId, token, {})),
  );
  tool('launch_log', { description: 'Worker: append a log line to a claimed launch.', inputSchema: { ...scoped, text: z.string(), seq: z.number().int().optional() } }, async ({ launchId, token, ...body }, c, hostThread) =>
    guarded(() => forwardLaunch(c, hostThread, 'log', launchId, token, body)),
  );

  const transport = new StdioServerTransport();
  // The session is gone when the transport closes or the process is signalled: end this attachment so the daemon hands back claimed launches with keep.
  let ending = false;
  const end = async (exitCode: number | undefined) => {
    if (ending) return;
    ending = true;
    await client.detach('sessionEnded');
    if (exitCode !== undefined) process.exit(exitCode);
  };
  server.server.onclose = () => void end(0);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(sig, () => void end(0));
  await server.connect(transport);
}

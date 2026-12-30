/**
 * Pure-domain runner kind descriptor registry: one descriptor per kind, read by
 * `selection.ts`, `availability.ts`, `config.ts`, `runs/resolve.ts`, `brief/compose.ts`,
 * `launch/negotiation.ts`, and `orchestrator-work`.
 * See specs/worker-runners "Runner descriptor registry and harness adapter".
 */
import { checkCommandPatterns } from './shell-patterns.js';

export const EFFORT_LEVELS_ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type Effort = (typeof EFFORT_LEVELS_ALL)[number];

export const COMMIT_POLICIES = ['agent', 'daemon'] as const;
export type CommitPolicy = (typeof COMMIT_POLICIES)[number];

export const CODEX_SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'] as const;
export type CodexSandbox = (typeof CODEX_SANDBOXES)[number];

export const OPENCODE_PERMISSIONS = ['derived', 'allow'] as const;
export type OpenCodePermission = (typeof OPENCODE_PERMISSIONS)[number];

export const OPENCODE_DATA_DIRS = ['shared', 'launch'] as const;
export type OpenCodeDataDir = (typeof OPENCODE_DATA_DIRS)[number];

export const MODEL_SHAPE = 'letters, digits, dots, colons, underscores, and hyphens, starting with a letter or digit';
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
export const OPENCODE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:-]*)+$/;

export function defaultCodexCommit(sandbox: CodexSandbox): CommitPolicy {
  return sandbox === 'danger-full-access' ? 'agent' : 'daemon';
}

export interface BriefRuleContext {
  allowedTools?: readonly string[];
  checkCommand?: string;
  sandbox?: CodexSandbox;
  networkAccess?: boolean;
  permission?: { mode: OpenCodePermission; bashPatterns?: readonly string[] };
  agyBashPatterns?: readonly string[];
}

export interface RunnerBriefDescriptor {
  /** Runner-specific line prefixes in generated brief sections, checked by `staleArtifactProblems`. */
  readonly markers: readonly string[];
  /** Word naming the runner's confinement mechanism in retry diagnosis hints. */
  readonly diagnosisScope: string;
  definitionOfDoneRules(ctx: BriefRuleContext): string[];
  workspaceRules(ctx: BriefRuleContext): string[];
  reportingRules(): string[];
}

export interface RunnerDescriptor<K extends string = string, N extends string = string> {
  readonly kind: K;
  readonly namespace: N;
  readonly program: string;
  readonly label: string;
  readonly workLoop: boolean;
  readonly needsDerivedTools: boolean;
  readonly fixedAuthor?: string;
  readonly defaultModel: string;
  readonly defaultEffort: Effort;
  readonly effortLevels: readonly [Effort, ...Effort[]];
  readonly effortFallback: Partial<Record<Effort, Effort>>;
  readonly modelPattern: RegExp;
  readonly modelMessage: string;
  readonly overrideLeaves: readonly string[];
  readonly booleanSetLeaves: readonly string[];
  readonly artifactFiles: readonly string[];
  readonly workPreamble?: { readonly who: string; readonly tools: string };
  readonly brief: RunnerBriefDescriptor;
  defaultCommit(block: Record<string, unknown>): CommitPolicy;
}

export function codexNetworkBriefRules(ctx: Pick<BriefRuleContext, 'networkAccess' | 'sandbox' | 'checkCommand'>): string[] {
  const check = ctx.checkCommand ? 'the check' : "the project's test suite";
  const daemonRuns = ctx.checkCommand ? ' The orchestrator runs the check command itself, outside the sandbox, on a clean checkout of your work after you submit.' : '';
  const submit = 'do not ask with a `needsAccess` question and do not wait: submit, and name in the report summary each part that did not run and the error it gave.';
  const login = 'A login, a credential or a token you lack is not covered: ask for it with a `needsAccess` question.';
  if (ctx.networkAccess === false) {
    return [
      `- Your commands have no network access in this sandbox: a package install that must download fails, and a test that opens a port or a local socket can fail. Retrying does not help. An install can also be refused because it writes to a package store outside this worktree.${daemonRuns} Run the parts of ${check} that do run. When the rest cannot run in the sandbox, for lack of network or for a refused write to a package store outside the worktree, ${submit} This is the exception to the \`needsAccess\` rule under Workspace. ${login}`,
    ];
  }
  if (ctx.networkAccess === true && ctx.sandbox === 'workspace-write') {
    return [
      `- \`runner.codex.networkAccess\` is on for this launch, but a test that opens a port or a local socket may still be refused, and so may an install that writes to a package store outside this worktree.${daemonRuns} When a part of ${check} is refused in this way, ${submit} ${login}`,
    ];
  }
  return [];
}

const claudeDescriptor: RunnerDescriptor<'claude-code', 'claude'> = {
  kind: 'claude-code',
  namespace: 'claude',
  program: 'claude',
  label: 'claude -p',
  workLoop: false,
  needsDerivedTools: false,
  fixedAuthor: 'anthropic',
  defaultModel: 'claude-opus-5-5',
  defaultEffort: 'medium',
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  effortFallback: { ultra: 'max' },
  modelPattern: MODEL_PATTERN,
  modelMessage: `a model is ${MODEL_SHAPE}`,
  overrideLeaves: ['model', 'effort', 'commit'],
  booleanSetLeaves: [],
  artifactFiles: ['mcp.json'],
  defaultCommit: (b) => (b['commit'] === 'daemon' ? 'daemon' : 'agent'),
  brief: {
    markers: ['- If the orchestrator spawned you, these Bash rules are in force'],
    diagnosisScope: 'sandbox',
    definitionOfDoneRules: () => [],
    workspaceRules: (ctx) => {
      if (!ctx.allowedTools?.length) return [];
      const bash = ctx.allowedTools.filter((r) => r.startsWith('Bash('));
      return [
        `- If the orchestrator spawned you, these Bash rules are in force: ${bash.map((r) => `\`${r}\``).join(', ')}. A worker holding a claimed launch runs under its own permissions instead.`,
        '- Run commands from the worktree root without `cd`: every part of a compound command must match a rule on its own. When you need a command these rules do not cover, ask with a `needsAccess` question naming the command rather than retrying it.',
      ];
    },
    reportingRules: () => [],
  },
};

const codexDescriptor: RunnerDescriptor<'codex', 'codex'> = {
  kind: 'codex',
  namespace: 'codex',
  program: 'codex',
  label: 'codex exec',
  workLoop: true,
  needsDerivedTools: false,
  fixedAuthor: 'openai',
  defaultModel: 'gpt-6-astra',
  defaultEffort: 'medium',
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  effortFallback: {},
  modelPattern: MODEL_PATTERN,
  modelMessage: `a model is ${MODEL_SHAPE}`,
  overrideLeaves: ['model', 'effort', 'sandbox', 'commit', 'command', 'networkAccess'],
  booleanSetLeaves: ['networkAccess'],
  artifactFiles: ['shim.env'],
  workPreamble: {
    who: "a Codex worker started by the orchestrator's Codex work loop",
    tools: "the orchestrator MCP server's tools (heartbeat, report, block, prerequisite, inbox, log)",
  },
  defaultCommit: (b) => {
    if (b['commit'] === 'agent' || b['commit'] === 'daemon') return b['commit'];
    const sb = (b['sandbox'] as CodexSandbox | undefined) ?? 'workspace-write';
    return defaultCodexCommit(sb);
  },
  brief: {
    markers: [
      '- You run under the Codex sandbox',
      '- Your commands have no network access in this sandbox',
      "- Call these operations through the `orchestrator` MCP server's tools (`heartbeat`",
    ],
    diagnosisScope: 'sandbox',
    definitionOfDoneRules: (ctx) => codexNetworkBriefRules(ctx),
    workspaceRules: (ctx) => {
      const sandbox = ctx.sandbox ? `the Codex sandbox \`${ctx.sandbox}\`` : 'the Codex sandbox';
      return [
        `- You run under ${sandbox} with approvals disabled: a command the sandbox refuses fails with 'Operation not permitted' and will not be approved at runtime. Do not retry it; ask with a \`needsAccess\` question naming the command. The operator can run it for you, or change \`runner.codex.sandbox\` for your next launch.`,
      ];
    },
    reportingRules: () => [
      "- Call these operations through the `orchestrator` MCP server's tools (`heartbeat`, `report`, `block`, `prerequisite`, `inbox`, `log`). Do not call the API from a command (curl, a script): the sandbox blocks its network access. Use the fallback file below only when an MCP tool call itself fails.",
    ],
  },
};

const opencodeDescriptor: RunnerDescriptor<'opencode', 'opencode'> = {
  kind: 'opencode',
  namespace: 'opencode',
  program: 'opencode',
  label: 'opencode run',
  workLoop: true,
  needsDerivedTools: true,
  defaultModel: 'anthropic/claude-opus-5-5',
  defaultEffort: 'medium',
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  effortFallback: { ultra: 'max' },
  modelPattern: OPENCODE_MODEL_PATTERN,
  modelMessage: `an opencode model is provider/model, where model may hold more slash-separated segments, each part ${MODEL_SHAPE}`,
  overrideLeaves: ['model', 'effort', 'commit', 'command', 'permission', 'dataDir'],
  booleanSetLeaves: [],
  artifactFiles: ['opencode.json'],
  workPreamble: {
    who: "an OpenCode worker started by the orchestrator's work loop",
    tools: "the orchestrator MCP server's tools (orchestrator_heartbeat, orchestrator_report, orchestrator_block, orchestrator_prerequisite, orchestrator_inbox, orchestrator_log)",
  },
  defaultCommit: (b) => (b['commit'] === 'daemon' ? 'daemon' : 'agent'),
  brief: {
    markers: [
      '- You run with OpenCode permission rules in force',
      "- Call these operations through the `orchestrator` MCP server's tools, which you see as `orchestrator_heartbeat`",
    ],
    diagnosisScope: 'permission rules',
    definitionOfDoneRules: () => [],
    workspaceRules: (ctx) => {
      const permission = ctx.permission;
      const patterns = [...new Set([...(permission?.bashPatterns?.length ? permission.bashPatterns : ['git *']), ...checkCommandPatterns(ctx.checkCommand)])];
      return [
        "- You run with OpenCode permission rules in force and nothing else confining your commands: a command a rule does not allow fails with 'The user has specified a rule which prevents you from using this specific tool call.' and will not be approved at runtime. Do not retry it; ask with a `needsAccess` question naming the command, then continue with what you can. The operator can run it for you, or set `runner.opencode.permission` to `allow` for your next launch.",
        permission?.mode === 'allow'
          ? '- If the orchestrator spawned you, the rules allow every command and every tool. A worker holding a claimed launch runs under its own permissions instead.'
          : `- If the orchestrator spawned you, the rules allow the file tools (read, glob, grep, list, edit, write), the orchestrator tools, and these bash commands: ${patterns.map((p) => `\`${p}\``).join(', ')}; every other command is denied, and each command of a chain (\`&&\`, \`;\`, \`|\`) must match one of them on its own. A worker holding a claimed launch runs under its own permissions instead.`,
      ];
    },
    reportingRules: () => [
      "- Call these operations through the `orchestrator` MCP server's tools, which you see as `orchestrator_heartbeat`, `orchestrator_report`, `orchestrator_block`, `orchestrator_prerequisite`, `orchestrator_inbox` and `orchestrator_log`. Prefer them to calling the API below from a command; use the fallback file only when both fail.",
    ],
  },
};

const agyDescriptor: RunnerDescriptor<'agy', 'agy'> = {
  kind: 'agy',
  namespace: 'agy',
  program: 'agy',
  label: 'agy',
  workLoop: true,
  needsDerivedTools: true,
  defaultModel: 'gemini-4-neon',
  defaultEffort: 'medium',
  effortLevels: ['low', 'medium', 'high', 'xhigh'],
  effortFallback: { max: 'xhigh', ultra: 'xhigh' },
  modelPattern: MODEL_PATTERN,
  modelMessage: `an agy model is ${MODEL_SHAPE}`,
  overrideLeaves: ['model', 'effort', 'commit', 'command', 'printTimeoutSec'],
  booleanSetLeaves: [],
  artifactFiles: [],
  workPreamble: {
    who: "an Antigravity (agy) worker started by the orchestrator's work loop",
    tools: 'the orchestrator MCP server\'s tools via call_mcp_tool (ServerName "orchestrator", ToolName heartbeat, report, block, prerequisite, inbox, log)',
  },
  defaultCommit: (b) => (b['commit'] === 'daemon' ? 'daemon' : 'agent'),
  brief: {
    markers: [
      '- You run with Antigravity (agy) permission rules in force',
      "- Call these operations through the `orchestrator` MCP server's tools via `call_mcp_tool`",
    ],
    diagnosisScope: 'permission rules',
    definitionOfDoneRules: () => [],
    workspaceRules: (ctx) => {
      const patterns = [...new Set([...(ctx.agyBashPatterns?.length ? ctx.agyBashPatterns : ['git *']), ...checkCommandPatterns(ctx.checkCommand)])];
      return [
        '- You run with Antigravity (agy) permission rules in force: an explicitly denied action returns a permission error (ask with a `needsAccess` question naming the command rather than retrying it), while an unlisted command ends the turn as `permissionDenied`.',
        `- If the orchestrator spawned you, the rules allow \`read_file\` and \`write_file\` inside this worktree, the \`orchestrator\` MCP tools, and these shell commands: ${patterns.map((p) => `\`${p}\``).join(', ')}. A worker holding a claimed launch runs under its own permissions instead.`,
      ];
    },
    reportingRules: () => [
      '- Call these operations through the `orchestrator` MCP server\'s tools via `call_mcp_tool` (`ServerName: "orchestrator"`, `ToolName: "heartbeat" | "report" | "block" | "prerequisite" | "inbox" | "log"`). Prefer them to calling the API below from a command; use the fallback file only when both fail.',
    ],
  },
};

export const RUNNER_DESCRIPTORS = [claudeDescriptor, codexDescriptor, opencodeDescriptor, agyDescriptor] as const;

export type RegisteredRunnerDescriptor = (typeof RUNNER_DESCRIPTORS)[number];
export type RunnerKind = RegisteredRunnerDescriptor['kind'];
export type RunnerNamespace = RegisteredRunnerDescriptor['namespace'];

export const RUNNER_KINDS = RUNNER_DESCRIPTORS.map((d) => d.kind) as unknown as readonly [
  typeof claudeDescriptor.kind,
  typeof codexDescriptor.kind,
  typeof opencodeDescriptor.kind,
  typeof agyDescriptor.kind,
];

export const RUNNER_NAMESPACES = RUNNER_DESCRIPTORS.map((d) => d.namespace) as unknown as readonly [
  typeof claudeDescriptor.namespace,
  typeof codexDescriptor.namespace,
  typeof opencodeDescriptor.namespace,
  typeof agyDescriptor.namespace,
];

export const WORK_LOOP_RUNNER_KINDS = RUNNER_DESCRIPTORS.filter((d) => d.workLoop).map((d) => d.kind) as readonly RunnerKind[];

const DESCRIPTOR_BY_KIND = new Map<RunnerKind, RegisteredRunnerDescriptor>(RUNNER_DESCRIPTORS.map((d) => [d.kind, d]));

export function descriptorOf(kind: RunnerKind): RegisteredRunnerDescriptor {
  const d = DESCRIPTOR_BY_KIND.get(kind);
  if (!d) throw new Error(`unknown runner kind ${String(kind)}`);
  return d;
}

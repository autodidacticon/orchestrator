/**
 * The environment the daemon hands to the processes it spawns: agents and
 * check commands, and (through src/workspace/git.ts) its own git commands and
 * the hooks they run. They never inherit the daemon's whole environment: each
 * takes only the variables its allowlist names (`allowedEnv`: `runner`,
 * `verifier` or `git`, the built-in `DEFAULT_ENV_ALLOW` plus `runner.env`,
 * `verifier.env`, `git.env`), and the check never a name in `CHECK_DENIED_ENV`
 * (GH-36). On top of that `ORCH_HOME`
 * points inside the run's data directory and the client-side daemon variables
 * (`CLIENT_VARS`) are gone, so a client they run finds no daemon of the
 * user's. The daemon's own API stays reachable through `ORCH_API`.
 * `ORCH_RUN_ID` is always removed, on every store kind, and so are the API
 * credentials `ORCH_OPERATOR_TOKEN`, `ORCH_WORKER_TOKEN` and `ORCH_METRICS_TOKEN` (src/agent/auth.ts):
 * an agent or a check command never holds a token of the operator or the worker.
 *
 * The store's connection (`DATABASE_URL`, `DATABASE_URL_FILE`, every libpq
 * connection variable in `LIBPQ_VARS`, and any variable whose value is a
 * withheld store URL) is removed only while the daemon withholds. Withholding
 * is a process-wide switch, on when this module loads, so a process that
 * opened no store (the operator CLI, the operator MCP server, a library caller,
 * the in-process test harness) withholds. The daemon (src/main.ts) sets it
 * once, right after its store opens, from `storeWithholdingFor`: on for a
 * Postgres store; off for a SQLite store, unless the config file leaves
 * `store.kind` unwritten while a Postgres input is set
 * (`postgresInputsWithoutKind`). What a child running as the daemon's user can
 * still reach (a mounted secret file, the daemon's memory) is stated in
 * deploy/README.md "Store credentials". See specs/agent-protocol "Agent
 * environment", specs/integration-pipeline "Check environment" and
 * specs/state-backend "No store URL in child environments" and "Withholding
 * follows the store".
 */
import path from 'node:path';
import { CREDENTIAL_VARS } from '../agent/auth.js';

export const CHILD_HOME = 'child-home';

/** Variables a child must not inherit: a client it runs would otherwise reach the user's runs. Empty means delete. */
export const CLIENT_VARS = ['ORCH_URL', 'ORCH_REPO', 'ORCH_DATA_DIR', 'ORCH_REMOTE'] as const;

/**
 * The store's inputs: a child that read them would reach the orchestrator's state database. Removed while the daemon
 * withholds; `ORCH_RUN_ID` always. Empty means delete.
 */
export const STORE_VARS = ['DATABASE_URL', 'DATABASE_URL_FILE', 'ORCH_RUN_ID'] as const;

/**
 * The libpq environment variables that choose a server, a database, a user, a password, a service or password
 * file, or a TLS/GSS identity (the PostgreSQL client documentation's "Environment Variables", plus `PGSYSCONFDIR`,
 * which locates `pg_service.conf`). A store URL built from parts (`postgres://host/db` plus `PGPASSWORD`) is not
 * matched by value, so while the daemon withholds these names are removed whatever their values. The one list of
 * them; a test asserts each name. Empty means delete.
 */
export const LIBPQ_VARS = [
  'PGHOST',
  'PGHOSTADDR',
  'PGPORT',
  'PGDATABASE',
  'PGUSER',
  'PGPASSWORD',
  'PGPASSFILE',
  'PGSERVICE',
  'PGSERVICEFILE',
  'PGSYSCONFDIR',
  'PGOPTIONS',
  'PGAPPNAME',
  'PGSSLMODE',
  'PGREQUIRESSL',
  'PGSSLNEGOTIATION',
  'PGSSLCOMPRESSION',
  'PGSSLCERT',
  'PGSSLKEY',
  'PGSSLPASSWORD',
  'PGSSLCERTMODE',
  'PGSSLROOTCERT',
  'PGSSLCRL',
  'PGSSLCRLDIR',
  'PGSSLSNI',
  'PGSSLKEYLOGFILE',
  'PGREQUIREPEER',
  'PGSSLMINPROTOCOLVERSION',
  'PGSSLMAXPROTOCOLVERSION',
  'PGMINPROTOCOLVERSION',
  'PGMAXPROTOCOLVERSION',
  'PGGSSENCMODE',
  'PGKRBSRVNAME',
  'PGGSSLIB',
  'PGGSSDELEGATION',
  'PGCHANNELBINDING',
  'PGREQUIREAUTH',
  'PGCONNECT_TIMEOUT',
  'PGTARGETSESSIONATTRS',
  'PGLOADBALANCEHOSTS',
] as const;

/**
 * Every name removed from a child environment, whatever its value, while the daemon withholds: the store's own
 * inputs and libpq's. `ORCH_RUN_ID` among them is removed on every store kind (`ALWAYS_REMOVED`).
 */
export const WITHHELD_VARS: readonly string[] = [...STORE_VARS, ...LIBPQ_VARS];
const withheldNames: ReadonlySet<string> = new Set(WITHHELD_VARS);

/** The store variable removed whether or not the daemon withholds: a run id names the user's run, not the project's database. */
const ALWAYS_REMOVED = 'ORCH_RUN_ID';

/** The names that return to children when the daemon does not withhold: every withheld name but `ORCH_RUN_ID`. */
const PASSABLE_VARS: readonly string[] = WITHHELD_VARS.filter((k) => k !== ALWAYS_REMOVED);

/** Store URLs whose holders are removed from every child environment while the daemon withholds, whatever the variable's name. */
const withheld = new Set<string>();

/** Whether the store's variables are withheld from children. On at load; only src/main.ts turns it off. */
let withholding = true;

/** Withhold the resolved store URL from every child environment. Called by the daemon once the store block is resolved. */
export function withholdStoreUrl(url: string | undefined): void {
  const u = url?.trim();
  if (u) withheld.add(u);
}

/** Forget the withheld URLs and turn withholding back on (tests). */
export function clearWithheldStoreUrls(): void {
  withheld.clear();
  withholding = true;
}

/**
 * Turn withholding on or off for this process. Called once, by src/main.ts, after the store opens and before the
 * configuration is resolved, with the result of `storeWithholdingFor`. Not exported from the package.
 */
export function setStoreWithholding(on: boolean): void {
  withholding = on;
}

/** Whether this process withholds the store's variables from its children. */
export function storeWithholding(): boolean {
  return withholding;
}

/**
 * Whether a daemon withholds the store's variables: always for the store it opened being Postgres; for SQLite only
 * when a Postgres input is set while the config file leaves `store.kind` unwritten (`inputs` not empty).
 */
export function storeWithholdingFor(openedKind: 'sqlite' | 'postgres', inputs: readonly string[]): boolean {
  if (openedKind === 'postgres') return true;
  return inputs.length > 0;
}

/**
 * The Postgres inputs set while the config file does not write `store.kind`: each key of the file's `store` block
 * (as `store.<key>`), then `ORCH_RUN_ID` when it is set and not empty after trimming. Empty for no file, a file with
 * no `store` mapping, and a `store` block that writes `kind` (either value). `DATABASE_URL`, `DATABASE_URL_FILE`,
 * the libpq names and `git.originUrl` are not inputs: a SQLite project may use them for its own database.
 */
export function postgresInputsWithoutKind(fileRaw: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): string[] {
  const store = fileRaw?.['store'];
  const block = store !== null && typeof store === 'object' && !Array.isArray(store) ? (store as Record<string, unknown>) : undefined;
  if (block && 'kind' in block) return [];
  const inputs = block ? Object.keys(block).map((k) => `store.${k}`) : [];
  if (env['ORCH_RUN_ID']?.trim()) inputs.push('ORCH_RUN_ID');
  return inputs;
}

/** The names of `DATABASE_URL`, `DATABASE_URL_FILE` and the `LIBPQ_VARS` that are set and not empty in `env`; never a value. */
export function databaseVariablesIn(env: NodeJS.ProcessEnv): string[] {
  return PASSABLE_VARS.filter((k) => Boolean(env[k]?.trim()));
}

/**
 * The isolation keys alone, for callers that merge their own base environment (the runner deletes empty values):
 * `ORCH_HOME`, the client variables and `ORCH_RUN_ID` emptied, and the store's variables emptied while the daemon
 * withholds.
 */
export function isolationEnv(dataDir: string): Record<string, string> {
  const out: Record<string, string> = { ORCH_HOME: path.join(dataDir, CHILD_HOME) };
  for (const k of CLIENT_VARS) out[k] = '';
  out[ALWAYS_REMOVED] = '';
  // The API credentials: an empty value deletes them from a claim's environment block too (pull workers merge it over their own).
  for (const k of CREDENTIAL_VARS) out[k] = '';
  if (withholding) for (const k of PASSABLE_VARS) out[k] = '';
  return out;
}

const CREDENTIALS: ReadonlySet<string> = new Set(CREDENTIAL_VARS);

/**
 * The environment without `ORCH_RUN_ID`, without the API credentials (`ORCH_OPERATOR_TOKEN`, `ORCH_WORKER_TOKEN`, `ORCH_METRICS_TOKEN`)
 * on every store kind, and, while the daemon withholds, without the store's variables, the libpq
 * variables, and any variable holding a withheld store URL.
 */
export function withoutStore<T extends string | undefined>(env: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k === ALWAYS_REMOVED || CREDENTIALS.has(k)) continue;
    if (withholding) {
      if (withheldNames.has(k)) continue;
      if (typeof v === 'string' && withheld.has(v.trim())) continue;
    }
    out[k] = v;
  }
  return out;
}

/** Delete keys whose value is the empty string. */
export function stripEmpty(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== '') out[k] = v;
  return out;
}

// ---- environment allowlists (specs/agent-protocol "Agent environment allowlist", specs/integration-pipeline "Check environment") ----

/**
 * The three kinds of child the orchestrator starts, each with its own allowlist: `runner` (agents: spawned launches
 * and the remote worker's agent), `verifier` (the check and prepare commands, in the daemon and in a verifier pod) and
 * `git` (every git subprocess and the hooks it runs).
 */
export const ENV_CHANNELS = ['runner', 'verifier', 'git'] as const;
export type EnvChannel = (typeof ENV_CHANNELS)[number];

/**
 * An allowlist entry: a variable name, or a pattern where `*` stands for any run of characters (`LC_*`, `*_PROXY`).
 * Letters, digits, `_` and `*` only.
 */
export const ENV_PATTERN = /^[A-Za-z0-9_*]+$/;

/** What every child needs to run a program at all. No credential. */
export const BASE_ENV: readonly string[] = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'LC_*', 'TZ', 'TERM', 'TMPDIR', 'TMP', 'TEMP', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'];

/** The git identity variables: an agent's commits, the daemon's squash commits and the check's identity. */
export const GIT_IDENTITY_ENV: readonly string[] = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];

/** The git transport's credential pointers: never a key's value, only a command naming a mounted key file, or the ssh-agent socket. */
export const GIT_SSH_ENV: readonly string[] = ['GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_SSH_VARIANT', 'SSH_AUTH_SOCK'];

/** Exact environment variable names read by Google Antigravity (`agy` 1.5.13). No wildcards. */
export const AGY_AGENT_ENV: readonly string[] = [
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  'AGY_ACCOUNT',
  'AGY_ADC_AUTH',
  'AGY_LLM_GATEWAY_MODELS',
  'ANTIGRAVITY_PROJECT_ID',
  'ANTIGRAVITY_CONFIG_REL_DIR',
  'ANTIGRAVITY_EXECUTABLE_DATA_DIR',
  'GEMINI_API_KEY',
];

/** The agent CLIs' own configuration and model credentials (Claude Code, Codex, OpenCode, Antigravity). Agents only. */
export const AGENT_ENV: readonly string[] = [
  'ANTHROPIC_*',
  'CLAUDE_CODE_*',
  'CLAUDE_CONFIG_DIR',
  'DISABLE_AUTOUPDATER',
  'OPENAI_*',
  'CODEX_*',
  'OPENCODE_*',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  ...AGY_AGENT_ENV,
];

/** The built-in allowlist of each channel; the configured names (`runner.env`, `verifier.env`, `git.env`) are added to it. */
export const DEFAULT_ENV_ALLOW: Readonly<Record<EnvChannel, readonly string[]>> = {
  runner: [...BASE_ENV, ...GIT_IDENTITY_ENV, ...AGENT_ENV],
  verifier: [...BASE_ENV, ...GIT_IDENTITY_ENV],
  git: [...BASE_ENV, ...GIT_IDENTITY_ENV, ...GIT_SSH_ENV, 'GIT_CONFIG_GLOBAL'],
};

/**
 * Names the check and prepare commands never receive, even when `verifier.env` names them: model API credentials,
 * operator and transport credentials. A pattern here removes a name that only a wildcard in `verifier.env` matched.
 */
export const CHECK_DENIED_ENV: readonly string[] = [
  'ANTHROPIC_*',
  'CLAUDE_CODE_*',
  'OPENAI_*',
  'OPENROUTER_*',
  'CODEX_*',
  'OPENCODE_*',
  'AGY_*',
  'ANTIGRAVITY_*',
  'GEMINI_*',
  'GOOGLE_API_KEY',
  'AWS_*',
  'AZURE_*',
  '*_API_KEY',
  '*_TOKEN',
  '*_SECRET',
  '*_SECRET_*',
  '*_PASSWORD',
  'ORCH_TOKEN',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'SSH_AUTH_SOCK',
  'KUBECONFIG',
];

/** The process-wide allowlist settings: names added to each channel's built-in list, and the git SSH key files. */
export interface EnvPolicy {
  runner: readonly string[];
  verifier: readonly string[];
  git: readonly string[];
  /** A mounted private key; set, every git subprocess gets `GIT_SSH_COMMAND` naming it (`git.sshKeyFile`). */
  sshKeyFile?: string;
  /** A mounted known_hosts file for that key; set with `sshKeyFile`, host keys are checked strictly against it. */
  knownHostsFile?: string;
}

const EMPTY_POLICY: EnvPolicy = { runner: [], verifier: [], git: [] };
let policy: EnvPolicy = EMPTY_POLICY;

/**
 * Set the configured allowlists for this process. The daemon calls it once from the resolved configuration
 * (`runner.env`, `verifier.env`, `git.env`, `git.sshKeyFile`, `git.knownHostsFile`); the worker and verifier loops
 * from their environment (`envPolicyFromEnv`). Until then the built-in lists alone are in force.
 */
export function setEnvPolicy(next: Partial<EnvPolicy>): void {
  for (const ch of ENV_CHANNELS) for (const p of next[ch] ?? []) if (!ENV_PATTERN.test(p)) throw new Error(`${ch}.env: "${p}" is not a variable name or pattern (letters, digits, _ and *)`);
  policy = { runner: [...(next.runner ?? [])], verifier: [...(next.verifier ?? [])], git: [...(next.git ?? [])], sshKeyFile: next.sshKeyFile || undefined, knownHostsFile: next.knownHostsFile || undefined };
}

/** Back to the built-in lists (tests). */
export function resetEnvPolicy(): void {
  policy = EMPTY_POLICY;
}

/** The settings in force. */
export function envPolicy(): EnvPolicy {
  return policy;
}

/** The names a loop reads its allowlist settings from. See specs/worker-pool and specs/verifier-pool. */
export const LOOP_ENV_SETTINGS = { runner: 'ORCH_RUNNER_ENV', verifier: 'ORCH_VERIFIER_ENV', git: 'ORCH_GIT_ENV', sshKeyFile: 'ORCH_GIT_SSH_KEY_FILE', knownHostsFile: 'ORCH_GIT_KNOWN_HOSTS_FILE' } as const;

/** A list setting of a loop: names separated by commas or white space. Throws on an entry that is not a name or pattern. */
export function parseEnvList(raw: string | undefined, key: string): string[] {
  const out = (raw ?? '').split(/[\s,]+/).filter(Boolean);
  for (const p of out) if (!ENV_PATTERN.test(p)) throw new Error(`${key}: "${p}" is not a variable name or pattern (letters, digits, _ and *)`);
  return out;
}

/** The allowlist settings of a worker or verifier loop, read from its own environment (`LOOP_ENV_SETTINGS`). */
export function envPolicyFromEnv(env: NodeJS.ProcessEnv): EnvPolicy {
  const k = LOOP_ENV_SETTINGS;
  return {
    runner: parseEnvList(env[k.runner], k.runner),
    verifier: parseEnvList(env[k.verifier], k.verifier),
    git: parseEnvList(env[k.git], k.git),
    sshKeyFile: env[k.sshKeyFile]?.trim() || undefined,
    knownHostsFile: env[k.knownHostsFile]?.trim() || undefined,
  };
}

/** `{ envPolicy }` when any loop allowlist setting is set, else nothing (a loop's settings object leaves it out). Throws on a malformed list. */
export function loopEnvPolicy(env: NodeJS.ProcessEnv): { envPolicy?: EnvPolicy } {
  const p = envPolicyFromEnv(env);
  const any = p.runner.length > 0 || p.verifier.length > 0 || p.git.length > 0 || p.sshKeyFile !== undefined || p.knownHostsFile !== undefined;
  return any ? { envPolicy: p } : {};
}

const patternCache = new Map<string, RegExp>();
function patternOf(p: string): RegExp {
  let re = patternCache.get(p);
  if (!re) {
    re = new RegExp(`^${p.replace(/\*/g, '.*')}$`);
    patternCache.set(p, re);
  }
  return re;
}

/** Whether `name` matches any entry of `patterns`. */
export function matchesAny(name: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => (p.includes('*') ? patternOf(p).test(name) : p === name));
}

/** The variables of `source` that `patterns` allows, empty values dropped. */
export function pickEnv(source: NodeJS.ProcessEnv | Record<string, string | undefined>, patterns: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) if (v !== undefined && v !== '' && matchesAny(k, patterns)) out[k] = v;
  return out;
}

/** The allowlist of a channel: the built-in list plus the configured names. */
export function allowlistOf(channel: EnvChannel): string[] {
  return [...DEFAULT_ENV_ALLOW[channel], ...policy[channel]];
}

/**
 * The variables a child of `channel` takes from the parent environment: only allowlisted names; for `verifier`,
 * never a name in `CHECK_DENIED_ENV`.
 */
export function allowedEnv(channel: EnvChannel, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const picked = pickEnv(source, allowlistOf(channel));
  if (channel === 'verifier') for (const k of Object.keys(picked)) if (matchesAny(k, CHECK_DENIED_ENV)) delete picked[k];
  return picked;
}

/** Quote a path for an ssh command line (`GIT_SSH_COMMAND` is run by a shell). */
function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * `GIT_SSH_COMMAND` for the mounted key in force (`git.sshKeyFile`, `ORCH_GIT_SSH_KEY_FILE`): `ssh -i <key> -o
 * IdentitiesOnly=yes`, with `-o UserKnownHostsFile=<file> -o StrictHostKeyChecking=yes` when a known_hosts file is
 * set. Empty when no key file is set: a `GIT_SSH_COMMAND` in the parent environment then passes through the git list.
 */
export function sshEnv(p: EnvPolicy = policy): Record<string, string> {
  if (!p.sshKeyFile) return {};
  const known = p.knownHostsFile ? ` -o UserKnownHostsFile=${shq(p.knownHostsFile)} -o StrictHostKeyChecking=yes` : '';
  return { GIT_SSH_COMMAND: `ssh -i ${shq(p.sshKeyFile)} -o IdentitiesOnly=yes${known}` };
}

/**
 * The check and prepare environment: the `verifier` allowlist taken from the process environment, the isolation keys,
 * then `extra`, with empties and the store removed, and no name in `CHECK_DENIED_ENV` (also not from `extra`).
 */
export function childEnv(dataDir: string, extra: Record<string, string> = {}): Record<string, string> {
  const env = withoutStore(stripEmpty({ ...allowedEnv('verifier'), ...isolationEnv(dataDir), ...extra }));
  for (const k of Object.keys(env)) if (matchesAny(k, CHECK_DENIED_ENV)) delete env[k];
  return env;
}

/**
 * Spawn-runner availability diagnostics (provider-profile-equivalence task 2.4). A bounded, non-executing check that a
 * runner kind's adapter is registered and that the program its command template starts exists. See
 * openspec/changes/provider-profile-equivalence design §7 and specs/model-selection "Spawn availability diagnostics".
 *
 * Nothing here starts a process: no `claude`, `codex`, `opencode`, `which`, or shell. The check reads the template's
 * first word and, for a bare name, stats at most `maxPathEntries` PATH directories, the whole probe bounded by
 * `timeoutMs`. Three outcomes:
 * - `missing`: provably absent. No adapter is registered for the kind, or the first word is a plain bare name found in
 *   no PATH directory, or an absolute path that does not exist or is not executable. `/bin/sh -c` would exit 127 (or 126)
 *   and charge an attempt; a spawn-mode task is held before launch instead.
 * - `available`: the kind's own CLI (`claude`, `codex`, `opencode`) was found. Authentication and model access are
 *   still `unknown`: presence on PATH is not a login, and a later login or model error is reported by normal health.
 * - `unknown`: anything the check cannot prove: a custom wrapper (found or not inspectable), a leading `VAR=` that
 *   changes PATH, a `{slot}`, `$`, quotes, backticks, `~`, a relative path, a shell builtin or keyword, compound commands
 *   (`;`, `|`, `&`, newline), an adapter that runs no command, an unset PATH, or a probe that timed out or failed.
 *   Unknown never holds anything.
 */
import { constants as fsConstants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { RUNNER_DESCRIPTORS } from './registry.js';
import type { RunnerKind } from './selection.js';

export const AVAILABILITY_STATUSES = ['available', 'missing', 'unknown'] as const;
export type AvailabilityStatus = (typeof AVAILABILITY_STATUSES)[number];

export type AvailabilityReason =
  /** The kind's own CLI was found (authentication still unknown). */
  | 'executableFound'
  /** A custom program was found; whether it runs the agent is not known. */
  | 'customCommand'
  | 'executableMissing'
  | 'notExecutable'
  | 'adapterMissing'
  /** The registered adapter runs no command (an in-process or scripted runner). */
  | 'notCommandRunner'
  /** The template's first word cannot be resolved without a shell. */
  | 'shellSyntax'
  | 'relativePath'
  | 'pathUnset'
  /** PATH has entries the check does not inspect (relative, empty, or beyond the bound). */
  | 'pathUninspected'
  | 'probeTimeout'
  | 'probeError';

/** One runner kind's diagnosis. Secret-free: a program name, a resolved path, and a reason. */
export interface RunnerAvailability {
  runner: RunnerKind;
  status: AvailabilityStatus;
  reason: AvailabilityReason;
  detail: string;
  /** The program word of the command template, when one was read. */
  executable?: string;
  /** Where it was found, for `available` and `customCommand`. */
  resolvedPath?: string;
  /** Never established by this check. */
  authentication: 'unknown';
  modelAccess: 'unknown';
  checkedAt: number;
}

/** The CLI each kind's built-in template runs; a found program with another name is a custom command (`unknown`). */
export const RUNNER_PROGRAMS: Readonly<Record<RunnerKind, string>> = Object.freeze(
  Object.fromEntries(RUNNER_DESCRIPTORS.map((d) => [d.kind, d.program])) as Record<RunnerKind, string>,
);

/** Shell builtins and keywords: never a file to look up, and the program they run is not the first word. */
const SHELL_WORDS = new Set([
  '.', ':', '[', 'alias', 'bg', 'break', 'builtin', 'case', 'cd', 'command', 'continue', 'do', 'done', 'elif', 'else', 'env', 'eval', 'exec', 'exit',
  'export', 'fi', 'fg', 'for', 'function', 'if', 'jobs', 'local', 'nice', 'nohup', 'read', 'readonly', 'return', 'set', 'shift', 'source', 'test',
  'then', 'time', 'timeout', 'trap', 'type', 'ulimit', 'umask', 'unset', 'until', 'wait', 'while', 'xargs', 'sh', 'bash', 'zsh', 'dash', 'sudo', '!', '{', '(',
]);

/** Characters that make a word depend on shell expansion or quoting. */
const SHELL_META = /[$`'"\\(){}<>|;&*?[\]~#!=]/;
/** A plain program name or absolute path of safe characters. */
const PLAIN_WORD = /^[A-Za-z0-9._+/@%,:-]+$/;
/** A leading environment assignment. */
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(\S*)$/;

export type ProgramWord = { ok: true; word: string } | { ok: false; reason: 'shellSyntax' | 'relativePath'; detail: string; word?: string };

/**
 * The program a command template starts, read without a shell. Leading `NAME=value` assignments are skipped unless
 * they name PATH; anything that needs expansion, quoting or a compound command is `shellSyntax`.
 */
export function programOf(template: string): ProgramWord {
  const text = template.trim();
  // Compound commands: a later command may run whatever the first word does.
  if (/[\n;|&`]|\$\(/.test(text)) return { ok: false, reason: 'shellSyntax', detail: 'the command template is a compound shell command; its program is not inspected' };
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  let i = 0;
  for (; i < words.length; i++) {
    const m = ASSIGNMENT.exec(words[i] as string);
    if (!m) break;
    if (m[1] === 'PATH') return { ok: false, reason: 'shellSyntax', detail: 'the command template sets PATH; the program it finds is not inspected' };
  }
  const word = words[i];
  if (word === undefined) return { ok: false, reason: 'shellSyntax', detail: 'the command template names no program' };
  if (SHELL_META.test(word) || !PLAIN_WORD.test(word)) return { ok: false, reason: 'shellSyntax', detail: `the program word ${JSON.stringify(word)} needs shell expansion`, word };
  if (SHELL_WORDS.has(word)) return { ok: false, reason: 'shellSyntax', detail: `${word} is a shell builtin, keyword or wrapper; the program it runs is not inspected`, word };
  if (word.includes('/') && !path.isAbsolute(word)) return { ok: false, reason: 'relativePath', detail: `${word} is relative to the launch worktree, which does not exist before launch`, word };
  return { ok: true, word };
}

/** The file system calls the probe makes; tests replace them. */
export interface ProbeFs {
  /** Whether the path is an executable regular file, exists but is not one, or does not exist; other errors reject. */
  isExecutable(file: string): Promise<'executable' | 'notExecutable' | 'absent'>;
}

export const nodeProbeFs: ProbeFs = {
  async isExecutable(file) {
    let st;
    try {
      st = await stat(file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent';
      throw err;
    }
    if (!st.isFile()) return 'notExecutable';
    try {
      await access(file, fsConstants.X_OK);
      return 'executable';
    } catch {
      return 'notExecutable';
    }
  },
};

export interface ProbeInput {
  runner: RunnerKind;
  /** Whether a command-running adapter, another adapter, or none is registered for the kind. */
  adapter: 'command' | 'other' | 'none';
  /** The kind's command template in force. */
  template: string;
  /** The PATH the spawned shell gets. */
  pathEnv: string | undefined;
}

export interface ProbeOptions {
  fs?: ProbeFs;
  /** At most this many PATH directories are stat'ed; a longer PATH beyond them leaves an absent name `unknown`. */
  maxPathEntries?: number;
  /** The whole probe of one kind; on expiry it is `unknown` (`probeTimeout`). */
  timeoutMs?: number;
  now?: () => number;
}

export const DEFAULT_MAX_PATH_ENTRIES = 64;
export const DEFAULT_PROBE_TIMEOUT_MS = 2000;

const base = (runner: RunnerKind, checkedAt: number) => ({ runner, authentication: 'unknown' as const, modelAccess: 'unknown' as const, checkedAt });

/** Diagnose one kind. Never throws, never executes anything. */
export async function probeRunner(input: ProbeInput, opts: ProbeOptions = {}): Promise<RunnerAvailability> {
  const now = opts.now ?? Date.now;
  const fs = opts.fs ?? nodeProbeFs;
  const b = base(input.runner, now());
  if (input.adapter === 'none') return { ...b, status: 'missing', reason: 'adapterMissing', detail: `no ${input.runner} runner adapter is registered with this daemon` };
  if (input.adapter === 'other') return { ...b, status: 'unknown', reason: 'notCommandRunner', detail: `the ${input.runner} adapter runs no command template; its availability is not inspected` };
  const prog = programOf(input.template);
  if (!prog.ok) return { ...b, status: 'unknown', reason: prog.reason, detail: prog.detail, ...(prog.word !== undefined ? { executable: prog.word } : {}) };
  const word = prog.word;
  const own = path.basename(word) === RUNNER_PROGRAMS[input.runner];
  const found = (resolvedPath: string): RunnerAvailability =>
    own
      ? { ...b, status: 'available', reason: 'executableFound', executable: word, resolvedPath, detail: `${resolvedPath} exists and is executable; authentication and model access are not checked` }
      : { ...b, status: 'unknown', reason: 'customCommand', executable: word, resolvedPath, detail: `${resolvedPath} exists, but it is a custom program; whether it runs ${input.runner} is not checked` };
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<RunnerAvailability>((resolve) => {
    timer = setTimeout(() => resolve({ ...b, status: 'unknown', reason: 'probeTimeout', executable: word, detail: `the check of ${word} did not finish within ${timeoutMs}ms` }), timeoutMs);
    timer.unref?.();
  });
  const work = (async (): Promise<RunnerAvailability> => {
    if (path.isAbsolute(word)) {
      const r = await fs.isExecutable(word);
      if (r === 'executable') return found(word);
      return r === 'absent'
        ? { ...b, status: 'missing', reason: 'executableMissing', executable: word, detail: `${word} does not exist` }
        : { ...b, status: 'missing', reason: 'notExecutable', executable: word, detail: `${word} is not an executable file` };
    }
    if (input.pathEnv === undefined || input.pathEnv === '') return { ...b, status: 'unknown', reason: 'pathUnset', executable: word, detail: `PATH is unset; the shell's default search path is not inspected for ${word}` };
    const all = input.pathEnv.split(path.delimiter);
    const max = opts.maxPathEntries ?? DEFAULT_MAX_PATH_ENTRIES;
    // An empty entry is the current directory, the launch worktree: not inspectable before launch.
    let uninspected = all.length > max;
    let notExec: string | undefined;
    for (const dir of all.slice(0, max)) {
      if (dir === '' || !path.isAbsolute(dir)) {
        uninspected = true;
        continue;
      }
      const file = path.join(dir, word);
      const r = await fs.isExecutable(file);
      if (r === 'executable') return found(file);
      if (r === 'notExecutable') notExec ??= file;
    }
    if (uninspected) return { ...b, status: 'unknown', reason: 'pathUninspected', executable: word, detail: `${word} is in none of the inspected PATH directories, and PATH has entries that were not inspected` };
    if (notExec !== undefined) return { ...b, status: 'missing', reason: 'notExecutable', executable: word, detail: `${notExec} is not an executable file, and ${word} is in no other PATH directory` };
    return { ...b, status: 'missing', reason: 'executableMissing', executable: word, detail: `${word} is not in any PATH directory (${all.length} inspected)` };
  })().catch((err: unknown): RunnerAvailability => ({ ...b, status: 'unknown', reason: 'probeError', executable: word, detail: `the check of ${word} failed: ${(err as Error).message ?? String(err)}` }));
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A short-lived cache of diagnoses per kind, keyed on what the probe read (adapter, template, PATH): a configured
 * command or a new PATH is checked again at once, and the same inputs at most every `ttlMs`. `refresh()` drops
 * everything, for an operator who just installed a runner.
 */
export class RunnerAvailabilityCache {
  private readonly entries = new Map<RunnerKind, { key: string; at: number; value: RunnerAvailability }>();
  private inflight: Promise<void> | undefined;

  constructor(
    private readonly opts: { ttlMs: number; now: () => number; probe: (input: ProbeInput) => Promise<RunnerAvailability> },
  ) {}

  /** The cached diagnosis, fresh or not; undefined before the first check. */
  get(kind: RunnerKind): RunnerAvailability | undefined {
    return this.entries.get(kind)?.value;
  }

  all(): RunnerAvailability[] {
    return [...this.entries.values()].map((e) => e.value);
  }

  /** Check every input whose entry is absent, stale, or keyed on other inputs; concurrent callers share one pass. */
  async ensure(inputs: readonly ProbeInput[]): Promise<void> {
    while (this.inflight) await this.inflight;
    const now = this.opts.now();
    const due = inputs.filter((i) => {
      const e = this.entries.get(i.runner);
      return !e || e.key !== keyOf(i) || now - e.at >= this.opts.ttlMs;
    });
    if (due.length === 0) return;
    this.inflight = (async () => {
      const results = await Promise.all(due.map(async (i) => ({ i, value: await this.opts.probe(i) })));
      const at = this.opts.now();
      for (const { i, value } of results) this.entries.set(i.runner, { key: keyOf(i), at, value });
    })();
    try {
      await this.inflight;
    } finally {
      this.inflight = undefined;
    }
  }

  /** Forget every diagnosis; the next `ensure` checks again. */
  refresh(): void {
    this.entries.clear();
  }
}

const keyOf = (i: ProbeInput): string => JSON.stringify([i.adapter, i.template, i.pathEnv ?? null]);

export const DEFAULT_AVAILABILITY_TTL_MS = 30_000;

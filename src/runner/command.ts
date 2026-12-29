/**
 * The runner commands as templates, one per kind: the allow list (Claude only),
 * the model, and the effort are slots filled at every spawn from the effective
 * configuration and the launch. See specs/toolchain-discovery "Runner command
 * composition" and specs/model-selection.
 */
import path from 'node:path';
import type { Launch } from '../state/store.js';

export const ALLOWED_TOOLS_SLOT = '{allowedTools}';
export const MODEL_SLOT = '{model}';
export const EFFORT_SLOT = '{effort}';

export const DEFAULT_CLAUDE_COMMAND = `claude -p --output-format json --mcp-config {mcpConfig} --strict-mcp-config --permission-mode acceptEdits --allowedTools ${ALLOWED_TOOLS_SLOT} --model ${MODEL_SLOT} --effort ${EFFORT_SLOT} --no-session-persistence < {brief}`;

/**
 * The Codex runner command, built only from flags verified against codex-cli 0.163.0: the prompt on
 * stdin (`-`), JSONL on stdout, and the final message in the worktree. {sandbox}, {ephemeral},
 * {ignoreUserConfig}, and {codexOverrides} are filled by the Codex runner at every spawn. No
 * `--full-auto` (removed) and no `--dangerously-bypass-approvals-and-sandbox`. See specs/worker-runners
 * "Codex runner command composition".
 */
export const DEFAULT_CODEX_COMMAND = `codex exec --json {ephemeral} {ignoreUserConfig} -C {worktree} -m ${MODEL_SLOT} -c model_reasoning_effort='"${EFFORT_SLOT}"' -s {sandbox} {codexOverrides} -o {worktree}/.orchestrator/last-message.txt - < {brief}`;

/**
 * The OpenCode runner command: JSONL on stdout, the structured log on stderr at WARN, and the brief
 * on stdin as the whole message (a run whose stdin stays open hangs, so it is always redirected).
 * {pure} is `--pure` under `runner.opencode.pure`; {variant} is `--variant <effort>`, empty when the
 * launch has no effort, so it carries the effort. The orchestrator MCP server, the permission
 * ruleset, and snapshots are in the per-launch OPENCODE_CONFIG_CONTENT, never on argv. See
 * specs/worker-runners "OpenCode runner command composition".
 */
export const VARIANT_SLOT = '{variant}';
export const DEFAULT_OPENCODE_COMMAND = `opencode run --format json {pure} --print-logs --log-level WARN -m ${MODEL_SLOT} ${VARIANT_SLOT} < {brief}`;

export const AGY_EFFORT_SLOT = '{agyEffort}';
export const AGY_ADD_DIR_SLOT = '{agyAddDir}';
export const AGY_SETTINGS_SLOT = '{agySettings}';
export const AGY_BRIEF_SLOT = '{agyBrief}';
export const PRINT_TIMEOUT_SLOT = '{printTimeout}';
export const DEFAULT_AGY_COMMAND = `agy --model ${MODEL_SLOT} ${AGY_EFFORT_SLOT} --input-format stream-json --output-format stream-json --print-timeout ${PRINT_TIMEOUT_SLOT} --disable-slash-commands --add-dir ${AGY_ADD_DIR_SLOT} --settings ${AGY_SETTINGS_SLOT} < ${AGY_BRIEF_SLOT}`;

export function hasAllowedToolsSlot(template: string): boolean {
  return template.includes(ALLOWED_TOOLS_SLOT);
}

export function hasModelSlot(template: string): boolean {
  return template.includes(MODEL_SLOT);
}

export function hasEffortSlot(template: string): boolean {
  return template.includes(EFFORT_SLOT) || template.includes(VARIANT_SLOT) || template.includes(AGY_EFFORT_SLOT);
}

/**
 * provider-profile-equivalence task 3.7: why an OpenCode command template would still send an effort to a launch whose
 * negotiated binding omits it, or undefined when it would not. `{variant}` composes empty for such a launch and is fine;
 * the `{effort}` slot (it would compose an empty or dangling option), a literal `--variant` option, an inline
 * `{model}#variant`, or a reasoning-effort setting written into the template are not. Conservative on purpose: a
 * template this flags makes omission bindings ineligible; it never changes what any other launch runs.
 */
export function templateEffortConflict(template: string | undefined): string | undefined {
  if (template === undefined) return undefined;
  if (template.includes(EFFORT_SLOT)) return `the OpenCode command template carries the ${EFFORT_SLOT} slot`;
  if (/(^|[\s'"=])--variant\b/.test(template)) return 'the OpenCode command template passes a literal --variant';
  if (template.includes(`${MODEL_SLOT}#`)) return 'the OpenCode command template appends an inline #variant to the model';
  if (/reasoning[_-]?effort/i.test(template)) return 'the OpenCode command template sets a reasoning effort';
  return undefined;
}

/** Each rule double-quoted, space-separated; rules are validated as safe before they get here. */
export function quoteRules(rules: readonly string[]): string {
  return rules.map((r) => `"${r}"`).join(' ');
}

/** Shell single-quote a string safely for `/bin/sh -c`. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A slot value the shell must receive as one word, such as a path: `substitute` escapes it for where the slot stands. */
export interface ShellWord {
  readonly word: string;
}

/** A slot's value: a shell fragment pasted as written (an option list, a flag, a validated token), or one word. */
export type SlotValue = string | ShellWord;

export function shellWord(word: string): ShellWord {
  return { word };
}

/** The characters a word may hold and still stay one word unquoted, as Python's `shlex.quote` leaves them. */
const SHELL_SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

type QuoteState = 'unquoted' | 'single' | 'double' | 'comment';

function fillWord(word: string, state: QuoteState): string {
  if (state === 'single') return word.replace(/'/g, `'\\''`);
  if (state === 'double') return word.replace(/[\\"$`]/g, '\\$&');
  return SHELL_SAFE_WORD.test(word) ? word : shQuote(word);
}

const SLOT = /\{(\w+)\}/y;
/** The characters after which a `#` starts a comment, since it begins a word there. */
const ENDS_A_WORD = new Set([' ', '\t', '\n', ';', '&', '|', '(', ')']);

/**
 * Fill a template's `{name}` slots from `vars`; a slot with no value is left as written. Every runner and the remote
 * worker loop (src/worker/loop.ts) compose their command through this one function. See specs/worker-pool "Agent command".
 *
 * A string value is pasted as written. A `ShellWord` reaches `/bin/sh` as one word whatever its characters, escaped for
 * the quotes the slot stands in: unquoted it is single-quoted unless every character is shell-safe (so an ordinary path
 * composes exactly as before); inside double quotes a backslash, `"`, `$` and a backtick are escaped; inside single
 * quotes each `'` closes, escapes and reopens the quote. A template may therefore write `{brief}`, `"{brief}"` or
 * `'{brief}'`. The template is read as POSIX sh reads quotes: single and double quotes, backslash escapes and `#`
 * comments. A slot inside a command substitution, a here document or a nested shell's string is escaped for the quotes
 * around it in this template, not for that inner shell.
 * See specs/toolchain-discovery "Path slots reach the shell as one word".
 */
export function substitute(template: string, vars: Readonly<Record<string, SlotValue>>): string {
  let out = '';
  let state: QuoteState = 'unquoted';
  let i = 0;
  while (i < template.length) {
    const ch = template[i]!;
    if (ch === '{') {
      SLOT.lastIndex = i;
      const m = SLOT.exec(template);
      const value = m && Object.hasOwn(vars, m[1]!) ? vars[m[1]!] : undefined;
      if (m && value !== undefined) {
        out += typeof value === 'string' ? value : fillWord(value.word, state);
        i += m[0].length;
        continue;
      }
    }
    if (ch === '\\' && (state === 'unquoted' || state === 'double') && i + 1 < template.length && template[i + 1] !== '{') {
      out += template.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (state === 'unquoted') {
      if (ch === "'") state = 'single';
      else if (ch === '"') state = 'double';
      else if (ch === '#' && (i === 0 || ENDS_A_WORD.has(template[i - 1]!))) state = 'comment';
    } else if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'comment' && ch === '\n')) {
      state = 'unquoted';
    }
    out += ch;
    i++;
  }
  return out;
}

/** The slots every template gets from the launch alone: paths under `.orchestrator/` as shell words, ids, model, and effort. */
export function fixedSlots(launch: Pick<Launch, 'worktree' | 'launchId' | 'taskId' | 'model' | 'effort'>): Record<string, SlotValue> {
  const orchDir = path.join(launch.worktree, '.orchestrator');
  return {
    brief: shellWord(path.join(orchDir, 'brief.md')),
    briefJson: shellWord(path.join(orchDir, 'brief.json')),
    worktree: shellWord(launch.worktree),
    launchId: launch.launchId,
    taskId: launch.taskId,
    mcpConfig: shellWord(path.join(orchDir, 'mcp.json')),
    // Fixed on the launch at preparation; validated as safe tokens before they got there. See specs/model-selection.
    model: launch.model ?? '',
    effort: launch.effort ?? '',
  };
}

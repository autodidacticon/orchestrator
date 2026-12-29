/**
 * The runner commands as templates, one per kind: the allow list (Claude only),
 * the model, and the effort are slots filled at every spawn from the effective
 * configuration and the launch. See specs/toolchain-discovery "Runner command
 * composition" and specs/model-selection.
 */
import path from 'node:path';
import type { Launch } from '../state/store.js';
import { arithmeticEnd, backtickEnd, type Heredoc, heredocOperator, heredocsEnd, substitutionEnd } from './shell-patterns.js';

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

/** Where a slot stands: `heredoc` is an expanded here document body, `literal` one whose delimiter is quoted. */
type QuoteState = 'unquoted' | 'single' | 'double' | 'comment' | 'heredoc' | 'literal';

function fillWord(word: string, state: QuoteState): string {
  switch (state) {
    case 'single':
      return word.replace(/'/g, `'\\''`);
    case 'double':
      return word.replace(/[\\"$`]/g, '\\$&');
    case 'heredoc':
      return word.replace(/[\\$`]/g, '\\$&');
    case 'literal':
      return word;
    case 'unquoted':
    case 'comment':
      return SHELL_SAFE_WORD.test(word) ? word : shQuote(word);
  }
}

/** `text` with each slot's value as written, as a here document's delimiter needs: the shell matches it as text. */
function asWritten(text: string, vars: Readonly<Record<string, SlotValue>>): string {
  return text.replace(/\{(\w+)\}/g, (slot, name: string) => {
    const value = Object.hasOwn(vars, name) ? vars[name] : undefined;
    return value === undefined ? slot : typeof value === 'string' ? value : value.word;
  });
}

/** A backquoted command loses one backslash before a backslash, a backquote and `$` before its shell reads it. */
function backquoted(filled: string): string {
  return filled.replace(/[\\`$]/g, '\\$&');
}

const SLOT = /\{(\w+)\}/y;
/** The characters that end a word, so a `#` after one starts a comment. */
const ENDS_A_WORD = /[ \t\n;&|()<>]/;

/**
 * Fill a template's `{name}` slots from `vars`; a slot with no value is left as written. Every runner and the remote
 * worker loop (src/worker/loop.ts) compose their command through this one function. See specs/worker-pool "Agent command".
 *
 * A string value is pasted as written. A `ShellWord` reaches `/bin/sh` as one word whatever its characters, escaped for
 * the quotes the slot stands in: unquoted it is single-quoted unless every character is shell-safe (so an ordinary path
 * composes exactly as before); inside double quotes a backslash, `"`, `$` and a backquote are escaped; inside single
 * quotes each `'` closes, escapes and reopens the quote; in a here document body a backslash, `$` and a backquote are
 * escaped, or nothing when its delimiter is quoted; in a here document's delimiter, which the shell matches as text, the
 * value is pasted as written on both of its lines. A template may therefore write `{brief}`, `"{brief}"` or
 * `'{brief}'`. The template is read as POSIX sh reads it: quotes, backslash escapes and line continuations, `#`
 * comments, here documents, `$((...))` arithmetic, which ends at its own closing parentheses, and `$(...)` and
 * backquoted commands, whose text starts unquoted for the shell they run in and whose end `substitutionEnd` finds past
 * case patterns, comments, here document bodies, arithmetic and nested commands. A slot inside a string
 * another shell reads, such as `sh -c "..."`, is escaped for this template's quotes only.
 * See specs/toolchain-discovery "Path slots reach the shell as one word".
 */
export function substitute(template: string, vars: Readonly<Record<string, SlotValue>>): string {
  return fill(template, vars, 'unquoted', (filled) => filled);
}

/** `substitute` for `text` read from `start`; `layer` escapes a filled word for the backquotes around `text`. */
function fill(text: string, vars: Readonly<Record<string, SlotValue>>, start: QuoteState, layer: (filled: string) => string): string {
  let out = '';
  let state = start;
  let wordStart = true;
  let heredocs: Heredoc[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === '{') {
      SLOT.lastIndex = i;
      const m = SLOT.exec(text);
      const value = m && Object.hasOwn(vars, m[1]!) ? vars[m[1]!] : undefined;
      if (m && value !== undefined) {
        const filled = typeof value === 'string' ? value : layer(fillWord(value.word, state));
        if (filled) wordStart = ENDS_A_WORD.test(filled.at(-1)!);
        out += filled;
        i += m[0].length;
        continue;
      }
    }
    const expands = state === 'unquoted' || state === 'double' || state === 'heredoc';
    if (expands && ch === '\\' && next !== undefined && next !== '{') {
      if (next !== '\n') wordStart = false;
      out += ch + next;
      i += 2;
      continue;
    }
    if (expands && (ch === '`' || (ch === '$' && next === '('))) {
      const backquote = ch === '`';
      const arithmetic = !backquote && text[i + 2] === '(';
      const open = backquote ? 1 : 2;
      const end = backquote ? backtickEnd(text, i + 1) : arithmetic ? arithmeticEnd(text, i + 3) : substitutionEnd(text, i + 2);
      const close = end > i + open && text[end - 1] === (backquote ? '`' : ')') ? end - 1 : end;
      const inner = backquote ? (filled: string) => layer(backquoted(filled)) : layer;
      out += text.slice(i, i + open) + fill(text.slice(i + open, close), vars, 'unquoted', inner) + text.slice(close, end);
      wordStart = false;
      i = end;
      continue;
    }
    if (state === 'unquoted' && ch === '<' && next === '<') {
      const { doc, end } = heredocOperator(text, i);
      if (doc) heredocs.push(doc);
      out += asWritten(text.slice(i, end), vars);
      wordStart = false;
      i = end;
      continue;
    }
    if (ch === '\n' && heredocs.length && (state === 'unquoted' || state === 'comment')) {
      out += ch;
      i++;
      for (const doc of heredocs) {
        const end = heredocsEnd(text, i, [doc]);
        const lastLine = Math.max(i, text.lastIndexOf('\n', end - 2) + 1);
        const line = text.slice(lastLine, end).replace(/\n$/, '');
        const bodyEnd = (doc.strip ? line.replace(/^\t+/, '') : line) === doc.word ? lastLine : end;
        out += fill(text.slice(i, bodyEnd), vars, doc.quoted ? 'literal' : 'heredoc', layer) + asWritten(text.slice(bodyEnd, end), vars);
        i = end;
      }
      heredocs = [];
      state = 'unquoted';
      wordStart = true;
      continue;
    }
    if (state === 'unquoted') {
      if (ch === "'") state = 'single';
      else if (ch === '"') state = 'double';
      else if (ch === '#' && wordStart) state = 'comment';
      wordStart = ENDS_A_WORD.test(ch);
    } else if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"')) {
      state = 'unquoted';
    } else if (state === 'comment' && ch === '\n') {
      state = 'unquoted';
      wordStart = true;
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

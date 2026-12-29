/**
 * Pure shell-command pattern extraction shared by permission-rule builders and brief composers.
 * See specs/agent-protocol "Check command and tool rules in the brief".
 */

/** True for a pattern that is empty or holds only `*`, `?` and whitespace. */
export function isGlobOnlyPattern(pattern: string): boolean {
  return /^[\s*?]*$/.test(pattern);
}

/**
 * Bash patterns for derived allow rules: `Bash(x:*)` becomes `x *`, `Bash(x)` becomes `x`.
 */
export function bashPatterns(allowedTools: readonly string[]): string[] {
  const out: string[] = [];
  for (const rule of allowedTools) {
    const m = /^Bash\((.+)\)$/.exec(rule);
    if (!m) continue;
    const body = (m[1] as string).trim();
    out.push(body.endsWith(':*') ? `${body.slice(0, -2)} *` : body);
  }
  return out;
}

/**
 * The bash patterns that let a check command run: one per simple command node, split outside quotes.
 */
export function checkCommandPatterns(checkCommand: string | undefined): string[] {
  if (!checkCommand) return [];
  const out: string[] = [];
  for (const p of splitCommands(checkCommand)) if (!isGlobOnlyPattern(p) && !out.includes(p)) out.push(p);
  return out;
}

/** Reserved words after which the next word is still in command position, so `case` there opens a case. */
const BEFORE_A_COMMAND = new Set(['!', '{', 'do', 'elif', 'else', 'if', 'then', 'until', 'while']);
const RESERVED_WORD = /(?:case|esac|!|\{|do|elif|else|if|then|until|while)(?=[\s;&|()<>]|$)/y;

function reservedWordAt(s: string, i: number): string | undefined {
  RESERVED_WORD.lastIndex = i;
  return RESERVED_WORD.exec(s)?.[0];
}

/**
 * The index just past the `)` that closes a `$(` whose text starts at `i`, or the string's length when none does. As the
 * shell does, it skips quotes, `#` comments and here document bodies, skips a nested `$(...)`, `$((...))` or backquoted
 * command with its own scanner, also inside double quotes, and reads a `)` ending a case pattern as part of it. `case` is
 * a keyword only where a command starts, which a redirection's operand does not, and `esac` only there or where a
 * pattern would.
 */
export function substitutionEnd(s: string, i: number): number {
  let depth = 1;
  const caseDepths: number[] = [];
  let caseHeaderWords = 0;
  let pattern: 'next' | 'open' | undefined;
  let quote: string | undefined;
  let wordStart = true;
  let commandStart = true;
  let heredocs: Heredoc[] = [];
  for (; i < s.length; i++) {
    const c = s[i] as string;
    const inCase = caseDepths.at(-1) === depth;
    const word = !quote && wordStart && pattern !== 'open' ? reservedWordAt(s, i) : undefined;
    const esac = word === 'esac' && inCase && (commandStart || pattern === 'next');
    let patternParen = false;
    if (inCase && !quote && wordStart && !/[\s#;&|)<>]/.test(c)) {
      if (pattern === 'next' && !esac) {
        pattern = 'open';
        patternParen = c === '(';
      } else if (caseHeaderWords && --caseHeaderWords === 0) {
        pattern = 'next';
      }
    }
    const reserved = pattern === 'open' ? undefined : word;
    if (c === '\\' && quote !== "'") {
      if (!quote && s[i + 1] !== '\n') wordStart = commandStart = false;
      i++;
    } else if (quote !== "'" && (c === '`' || (c === '$' && s[i + 1] === '('))) {
      i = (c === '`' ? backtickEnd(s, i + 1) : s[i + 2] === '(' ? arithmeticEnd(s, i + 3) : substitutionEnd(s, i + 2)) - 1;
      if (!quote) wordStart = commandStart = false;
    } else if (quote) {
      if (c === quote) quote = undefined;
    } else if (c === '#' && wordStart) {
      const nl = s.indexOf('\n', i);
      i = (nl < 0 ? s.length : nl) - 1;
    } else if (c === '<' && s[i + 1] === '<') {
      const { doc, end } = heredocOperator(s, i);
      if (doc) heredocs.push(doc);
      i = end - 1;
      wordStart = commandStart = false;
    } else if (c === '\n' && heredocs.length) {
      i = heredocsEnd(s, i + 1, heredocs) - 1;
      heredocs = [];
      wordStart = commandStart = true;
    } else if (c === ')' && inCase) {
      pattern = undefined;
      wordStart = commandStart = true;
    } else if (c === ')' && --depth === 0) {
      return i + 1;
    } else if (esac) {
      caseDepths.pop();
      pattern = undefined;
      wordStart = commandStart = false;
      i += 'esac'.length - 1;
    } else if (reserved) {
      if (reserved === 'case' && commandStart) {
        caseDepths.push(depth);
        caseHeaderWords = 2;
      }
      commandStart = commandStart && BEFORE_A_COMMAND.has(reserved);
      wordStart = false;
      i += reserved.length - 1;
    } else {
      if (c === '"' || c === "'") quote = c;
      else if (c === '(' && !patternParen) depth++;
      else if (c === ';' && inCase && (s[i + 1] === ';' || s[i + 1] === '&')) pattern = 'next';
      const redirection = /[<>]/.test(c) || (/[&|]/.test(c) && /[<>]/.test(s[i - 1] ?? ''));
      wordStart = /[\s;&|()<>]/.test(c);
      commandStart = !redirection && (/[\n;&|()]/.test(c) || (wordStart && commandStart));
    }
  }
  return s.length;
}

/** The index just past the `))` that closes a `$((` whose expression starts at `i`, or the string's length when none does. */
export function arithmeticEnd(s: string, i: number): number {
  let depth = 2;
  let quote: string | undefined;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && quote !== "'") i++;
    else if (quote) {
      if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i + 1;
  }
  return s.length;
}

/** The index just past the backquote that closes one whose text starts at `i`, or the string's length when none does. */
export function backtickEnd(s: string, i: number): number {
  for (; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '`') return i + 1;
  }
  return s.length;
}

/** A here document's delimiter: `strip` for `<<-`, and `quoted` when any of the word is quoted, so its body is not expanded. */
export interface Heredoc {
  word: string;
  strip: boolean;
  quoted: boolean;
}

/**
 * The here document operator (`<<` or `<<-` and its delimiter word) at `i`, and the index just past it. `doc` is absent
 * when no delimiter follows, as in `<<<`; an empty quoted one, as in `<<''`, ends the body at the first empty line.
 */
export function heredocOperator(s: string, i: number): { doc?: Heredoc; end: number } {
  let j = i + 2;
  const strip = s[j] === '-';
  if (strip) j++;
  while (s[j] === ' ' || s[j] === '\t') j++;
  let word = '';
  let quoted = false;
  while (j < s.length && !/[\s;&|<>()]/.test(s[j] as string)) {
    const w = s[j] as string;
    if (w === "'" || w === '"') {
      const close = s.indexOf(w, j + 1);
      const stop = close < 0 ? s.length : close;
      word += s.slice(j + 1, stop);
      quoted = true;
      j = stop + 1;
    } else if (w === '\\') {
      word += s[j + 1] ?? '';
      quoted = true;
      j += 2;
    } else {
      word += w;
      j++;
    }
  }
  return word || quoted ? { doc: { word, strip, quoted }, end: j } : { end: j };
}

/** The index just past the delimiter line of the last of `docs`, whose bodies start at `i`, or the string's length. */
export function heredocsEnd(s: string, i: number, docs: readonly Heredoc[]): number {
  for (const doc of docs) {
    while (i < s.length) {
      const nl = s.indexOf('\n', i);
      const end = nl < 0 ? s.length : nl;
      const line = s.slice(i, end);
      i = end + 1;
      if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.word) break;
    }
  }
  return Math.min(i, s.length);
}

function splitCommands(s: string): string[] {
  const out: string[] = [];
  let inner: string[] = [];
  let cur = '';
  let quote: string | undefined;
  let heredocs: Heredoc[] = [];
  const flush = () => {
    let seg = cur.trim();
    if (/^\{(\s|$)/.test(seg)) seg = seg.slice(1).trim();
    if (seg && !/^\}(\s|$)/.test(seg)) out.push(seg);
    out.push(...inner);
    inner = [];
    cur = '';
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    const next = s[i + 1];
    if (c === '\\' && quote !== "'") {
      cur += c + (next ?? '');
      i++;
    } else if (quote === "'") {
      if (c === quote) quote = undefined;
      cur += c;
    } else if (c === '$' && next === '(' && s[i + 2] === '(') {
      const end = arithmeticEnd(s, i + 3);
      cur += s.slice(i, end);
      i = end - 1;
    } else if ((c === '$' && next === '(') || (!quote && (c === '<' || c === '>') && next === '(')) {
      const end = substitutionEnd(s, i + 2);
      inner.push(...splitCommands(s.slice(i + 2, end - 1)));
      cur += s.slice(i, end);
      i = end - 1;
    } else if (c === '`') {
      const end = backtickEnd(s, i + 1);
      inner.push(...splitCommands(s.slice(i + 1, end - 1)));
      cur += s.slice(i, end);
      i = end - 1;
    } else if (quote) {
      if (c === quote) quote = undefined;
      cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === '#' && (cur === '' || /\s$/.test(cur))) {
      while (i + 1 < s.length && s[i + 1] !== '\n') i++;
    } else if (c === '<' && next === '<' && s[i + 2] === '<') {
      cur += '<<<';
      i += 2;
    } else if (c === '<' && next === '<') {
      const { doc, end } = heredocOperator(s, i);
      if (doc) heredocs.push(doc);
      cur += s.slice(i, end);
      i = end - 1;
    } else if (c === '\n' && heredocs.length) {
      flush();
      i = heredocsEnd(s, i + 1, heredocs) - 1;
      heredocs = [];
    } else if (c === '&' && next === '&') {
      flush();
      i++;
    } else if (c === '&' && (next === '>' || /[<>]$/.test(cur))) {
      cur += c;
    } else if (c === '|' && cur.endsWith('>')) {
      cur += c;
    } else if (c === '|') {
      flush();
      if (next === '|' || next === '&') i++;
    } else if (c === '&' || c === ';' || c === '\n' || c === '(' || c === ')') {
      flush();
    } else {
      cur += c;
    }
  }
  flush();
  return out;
}

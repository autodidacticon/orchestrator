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

function arithmeticEnd(s: string, i: number): number {
  let depth = 1;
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

function backtickEnd(s: string, i: number): number {
  for (; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '`') return i + 1;
  }
  return s.length;
}

function heredocsEnd(s: string, i: number, docs: readonly { word: string; strip: boolean }[]): number {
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

/** A backslash-newline joins the text around it, so the word boundary before it still holds after it. */
function atWordStart(word: string): boolean {
  const joined = word.replace(/(?:\\\n)+$/, '');
  return joined === '' || /(?:^|[^\\])(?:\\\\)*\s$/.test(joined);
}

function splitCommands(s: string): string[] {
  return scan(s, 0, false).patterns;
}

/**
 * Splits `s` from `start`. With `closing`, `start` is just inside a `$(`, `<(` or `>(` and the scan ends after the `)`
 * that closes it, so quotes, comments, heredoc bodies and `${...}` decide that boundary the same way they split commands.
 */
function scan(s: string, start: number, closing: boolean): { patterns: string[]; end: number } {
  const out: string[] = [];
  let inner: string[] = [];
  let cur = '';
  let quote: string | undefined;
  let braces = 0;
  let parens = 0;
  let heredocs: { word: string; strip: boolean }[] = [];
  const flush = () => {
    let seg = cur.trim();
    if (/^\{(\s|$)/.test(seg)) seg = seg.slice(1).trim();
    if (seg && !/^\}(\s|$)/.test(seg)) out.push(seg);
    out.push(...inner);
    inner = [];
    cur = '';
  };
  for (let i = start; i < s.length; i++) {
    const c = s[i] as string;
    const next = s[i + 1];
    if (c === '\\' && quote !== "'") {
      cur += c + (next ?? '');
      i++;
    } else if (quote === "'") {
      if (c === quote) quote = undefined;
      cur += c;
    } else if (c === '$' && next === '$' && (braces > 0 || (!quote && s[i + 2] !== '('))) {
      cur += '$$';
      i++;
    } else if (c === '$' && next === '(' && s[i + 2] === '(') {
      const end = arithmeticEnd(s, i + 2);
      cur += s.slice(i, end);
      i = end - 1;
    } else if ((c === '$' && next === '(') || (!quote && (c === '<' || c === '>') && next === '(')) {
      const sub = scan(s, i + 2, true);
      inner.push(...sub.patterns);
      cur += s.slice(i, sub.end);
      i = sub.end - 1;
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
    } else if (c === '$' && next === '{') {
      braces++;
      cur += '${';
      i++;
    } else if (braces > 0) {
      if (c === '}') braces--;
      cur += c;
    } else if (c === '#' && atWordStart(cur)) {
      while (i + 1 < s.length && s[i + 1] !== '\n') i++;
    } else if (c === '<' && next === '<' && s[i + 2] === '<') {
      cur += '<<<';
      i += 2;
    } else if (c === '<' && next === '<') {
      let j = i + 2;
      const strip = s[j] === '-';
      if (strip) j++;
      while (s[j] === ' ' || s[j] === '\t') j++;
      let word = '';
      while (j < s.length && !/[\s;&|<>()]/.test(s[j] as string)) {
        const w = s[j] as string;
        if (w === "'" || w === '"') {
          const close = s.indexOf(w, j + 1);
          const stop = close < 0 ? s.length : close;
          word += s.slice(j + 1, stop);
          j = stop + 1;
        } else if (w === '\\') {
          word += s[j + 1] ?? '';
          j += 2;
        } else {
          word += w;
          j++;
        }
      }
      if (word) heredocs.push({ word, strip });
      cur += s.slice(i, j);
      i = j - 1;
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
    } else if (c === ')' && closing && parens === 0) {
      flush();
      return { patterns: out, end: i + 1 };
    } else if (c === '&' || c === ';' || c === '\n' || c === '(' || c === ')') {
      if (c === '(') parens++;
      else if (c === ')' && parens > 0) parens--;
      flush();
    } else {
      cur += c;
    }
  }
  flush();
  return { patterns: out, end: s.length };
}

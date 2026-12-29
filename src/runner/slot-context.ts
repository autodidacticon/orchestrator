/**
 * Where a runner command template's path slots stand, read by mvdan/sh's shell parser (the `sh-syntax` package, run
 * as WebAssembly), so `substitute` can escape each value for the quotes the shell reads there. See
 * specs/toolchain-discovery "Path slots reach the shell as one word".
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import type * as ShSyntax from 'sh-syntax/sync';

/**
 * The quotes a slot stands in: `heredoc` is an expanded here document body and `heredoc-literal` one whose delimiter is
 * quoted; `double-parameter` and `heredoc-parameter` are a `${...}` word inside double quotes or an expanded here
 * document body; `ansi` is bash's `$'...'`; `as-written` is a comment or a here document delimiter, which the shell
 * matches as text, or a slot the parser could not place.
 */
export type SlotQuote = 'unquoted' | 'single' | 'ansi' | 'double' | 'heredoc' | 'double-parameter' | 'heredoc-parameter' | 'heredoc-literal' | 'as-written';

/** A slot's quotes and how many backquoted commands, each removing one layer of backslashes, enclose it. */
export interface SlotContext {
  readonly quote: SlotQuote;
  readonly backquotes: number;
}

const AS_WRITTEN: SlotContext = { quote: 'as-written', backquotes: 0 };

interface Span {
  readonly start: number;
  readonly end: number;
  readonly context: SlotContext;
}

let shSyntax: typeof ShSyntax | undefined;

/** The parser, loaded on first use: loading compiles its WebAssembly, which processes that compose no command skip. */
function parser(): typeof ShSyntax {
  const loaded: typeof ShSyntax = shSyntax ?? createRequire(import.meta.url)('sh-syntax/sync');
  shSyntax = loaded;
  return loaded;
}

let dollarQuotes: boolean | undefined;

/** Whether `/bin/sh`, which every runner starts its command with, reads `$'...'` as bash does (macOS) or as `$` and single quotes (dash, the Debian and Ubuntu `/bin/sh`). */
function shellReadsDollarQuotes(): boolean {
  dollarQuotes ??= spawnSync('/bin/sh', ['-c', "printf %s $'\\101'"], { encoding: 'utf8' }).stdout === 'A';
  return dollarQuotes;
}

/**
 * The template read as POSIX sh, or as bash for bash-only syntax such as `<<<`, or undefined when neither reads it. A
 * template holding `$'` is read as bash first when `/bin/sh` reads `$'...'` as bash does.
 */
function parseTemplate(sh: typeof ShSyntax, text: string): ShSyntax.File | undefined {
  const posixFirst = [sh.LangVariant.LangPOSIX, sh.LangVariant.LangBash];
  for (const variant of text.includes("$'") && shellReadsDollarQuotes() ? posixFirst.reverse() : posixFirst) {
    try {
      return sh.parse(text, { variant, keepComments: true });
    } catch (err) {
      if (!(err instanceof sh.ShSyntaxError)) throw err;
    }
  }
  return undefined;
}

/** The text a here document's closing line must hold: the delimiter word without its quotes and line continuations. */
function delimiterText(source: string): string {
  return source
    .replace(/\\\n/g, '')
    .replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/gs, (_, single: string | undefined, double: string | undefined, escaped: string | undefined) =>
      single ?? (double !== undefined ? double.replace(/\\([\\"$`])/g, '$1') : (escaped ?? '')),
    );
}

/**
 * A lookup from a slot's position in `text` to where it stands, or undefined when the parser reads `text` as neither
 * POSIX sh nor bash. A slot no word or here document body holds whole, such as one in a comment, stands `as-written`,
 * as one in a here document's delimiter does on both of its lines.
 */
export function slotContexts(text: string): ((start: number, end: number) => SlotContext) | undefined {
  const sh = parser();
  const file = parseTemplate(sh, text);
  if (!file) return undefined;
  // EXTERNAL: sh-syntax positions count UTF-8 bytes, and a JavaScript string indexes UTF-16 code units.
  const index = sh.createSourceIndex(text);
  const leaves: Span[] = [];
  const closingLines: Array<readonly [number, number]> = [];
  const stack: SlotContext[] = [{ quote: 'unquoted', backquotes: 0 }];
  sh.walk(file, {
    enter(node, parent, prop) {
      const outer = stack.at(-1) ?? AS_WRITTEN;
      const start = index(node.start);
      const end = index(node.end);
      let inner = outer;
      if (parent?.type === 'Redirect' && (parent.op === sh.RedirOperator.Hdoc || parent.op === sh.RedirOperator.DashHdoc) && parent.word && (prop === 'word' || prop === 'hdoc')) {
        if (prop === 'word') {
          inner = AS_WRITTEN;
        } else {
          const delimiter = text.slice(index(parent.word.start), index(parent.word.end));
          const closing = Math.max(start, text.lastIndexOf('\n', end - 1) + 1);
          const line = text.slice(closing, end);
          if ((parent.op === sh.RedirOperator.DashHdoc ? line.replace(/^\t+/, '') : line) === delimiterText(delimiter)) closingLines.push([closing, end]);
          inner = { quote: /['"\\]/.test(delimiter.replace(/\\\n/g, '')) ? 'heredoc-literal' : 'heredoc', backquotes: outer.backquotes };
        }
      } else if (node.type === 'ParamExp' && (outer.quote === 'double' || outer.quote === 'heredoc')) {
        inner = { quote: outer.quote === 'double' ? 'double-parameter' : 'heredoc-parameter', backquotes: outer.backquotes };
      } else if (node.type === 'DblQuoted') {
        inner = { quote: outer.quote === 'unquoted' ? 'double' : outer.quote, backquotes: outer.backquotes };
      } else if (node.type === 'CmdSubst') {
        inner = { quote: 'unquoted', backquotes: outer.backquotes + (node.backquotes ? 1 : 0) };
      } else if (node.type === 'SglQuoted') {
        leaves.push({ start, end, context: { quote: outer.quote === 'unquoted' ? (node.dollar ? 'ansi' : 'single') : outer.quote, backquotes: outer.backquotes } });
      } else if (node.type === 'Lit') {
        leaves.push({ start, end, context: outer });
      }
      stack.push(inner);
    },
    exit() {
      stack.pop();
    },
  });
  return (start, end) => {
    if (closingLines.some(([from, to]) => from <= start && end <= to)) return AS_WRITTEN;
    return leaves.find((leaf) => leaf.start <= start && end <= leaf.end)?.context ?? AS_WRITTEN;
  };
}

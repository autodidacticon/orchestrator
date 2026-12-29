/**
 * Matching a changed file against a task's declared scope. See specs/scheduling-policy "Scope glob matching".
 * Matching runs before a job's published row is written, so its work is bounded and never recursive: a glob compiles
 * to an automaton of at most one state per glob character, and a path is matched by advancing a set of states one
 * character at a time. Brace alternatives are states of that automaton, not expanded strings.
 */

interface Edge {
  test: (c: string) => boolean;
  to: number;
}

interface Automaton {
  eps: number[][];
  edges: Edge[][];
  start: number;
  accept: number;
}

const notSlash = (c: string): boolean => c !== '/';
const anyChar = (): boolean => true;
const slash = (c: string): boolean => c === '/';

interface Class {
  test: (c: string) => boolean;
  end: number;
}

/** The classes of `glob` that close within their segment, by the index of their `[`; an unclosed `[` is an ordinary character. One backward pass finds every closing bracket. */
function classesOf(glob: string): Map<number, Class> {
  const nextClose = new Array<number>(glob.length + 1).fill(-1);
  for (let i = glob.length - 1; i >= 0; i--) nextClose[i] = glob[i] === ']' ? i : glob[i] === '/' ? -1 : (nextClose[i + 1] as number);
  const found = new Map<number, Class>();
  for (let at = 0; at < glob.length; at++) {
    if (glob[at] !== '[') continue;
    const negate = glob[at + 1] === '!' || glob[at + 1] === '^';
    const first = at + 1 + (negate ? 1 : 0);
    const close = nextClose[glob[first] === ']' ? first + 1 : first] as number;
    if (close < 0) continue;
    const members: string[] = [];
    const ranges: Array<[string, string]> = [];
    for (let k = first; k < close; k++) {
      if (glob[k + 1] === '-' && k + 2 < close) {
        ranges.push([glob[k] as string, glob[k + 2] as string]);
        k += 2;
      } else members.push(glob[k] as string);
    }
    found.set(at, { test: (c) => c !== '/' && (members.includes(c) || ranges.some(([lo, hi]) => c >= lo && c <= hi)) !== negate, end: close + 1 });
    at = close;
  }
  return found;
}

/** The closing index of each `{` that pairs with a `}` outside any class; an unpaired brace is an ordinary character. */
function pairedBraces(glob: string, classes: Map<number, Class>): Map<number, number> {
  const open: number[] = [];
  const paired = new Map<number, number>();
  for (let i = 0; i < glob.length; i++) {
    const cls = classes.get(i);
    if (cls) i = cls.end - 1;
    else if (glob[i] === '{') open.push(i);
    else if (glob[i] === '}' && open.length) paired.set(open.pop() as number, i);
  }
  return paired;
}

/** A glob without leading `./`, `.` segments, doubled or trailing slashes; undefined when nothing is left, which names the repository root. */
function normalize(glob: string): string | undefined {
  const kept = glob.split('/').filter((s) => s !== '' && s !== '.');
  return kept.length ? kept.join('/') : undefined;
}

function compile(glob: string): Automaton {
  const eps: number[][] = [];
  const edges: Edge[][] = [];
  const add = (): number => {
    eps.push([]);
    edges.push([]);
    return eps.length - 1;
  };
  const classes = classesOf(glob);
  const pairs = pairedBraces(glob, classes);
  const closes = new Set(pairs.values());
  const frames: Array<{ entry: number; join: number; open: number; close: number }> = [];
  const skipSlash = new Map<number, number[]>();
  const start = add();
  let cur = start;
  const step = (test: (c: string) => boolean): number => {
    const next = add();
    (edges[cur] as Edge[]).push({ test, to: next });
    cur = next;
    return next;
  };
  const loop = (test: (c: string) => boolean): number => {
    const next = add();
    (eps[cur] as number[]).push(next);
    (edges[next] as Edge[]).push({ test, to: next });
    cur = next;
    return next;
  };
  /** Whether a segment begins at `i`, looking out through the brace groups that begin there. */
  const segmentStart = (from: number): boolean => {
    let i = from;
    for (let depth = frames.length; ; depth--) {
      if (i === 0 || glob[i - 1] === '/') return true;
      const open = glob[i - 1] === '{' && pairs.has(i - 1);
      if (depth === 0 || !(open || glob[i - 1] === ',')) return false;
      i = (frames[depth - 1] as { open: number }).open;
    }
  };
  /** The index of the `/` that ends the segment at `from`, the glob's length when it ends the glob, or -1 when more of the segment follows, looking out through the brace groups that close there. */
  const segmentEnd = (from: number): number => {
    let j = from;
    for (let depth = frames.length; ; depth--) {
      if (j >= glob.length || glob[j] === '/') return j;
      if (depth === 0 || !(closes.has(j) || glob[j] === ',')) return -1;
      j = (frames[depth - 1] as { close: number }).close + 1;
    }
  };

  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    const top = frames[frames.length - 1];
    const cls = classes.get(i);
    if (cls) {
      step(cls.test);
      i = cls.end - 1;
    } else if (ch === '*' && glob[i + 1] === '*' && segmentStart(i) && segmentEnd(i + 2) >= 0) {
      const end = segmentEnd(i + 2);
      if (glob[i + 2] === '/') {
        const gate = add();
        const inside = add();
        (eps[cur] as number[]).push(gate);
        (eps[gate] as number[]).push(inside);
        (edges[inside] as Edge[]).push({ test: notSlash, to: inside }, { test: slash, to: gate });
        cur = gate;
        i += 2;
      } else {
        const state = loop(anyChar);
        if (end < glob.length) skipSlash.set(end, [...(skipSlash.get(end) ?? []), state]);
        i += 1;
      }
    } else if (ch === '*') loop(notSlash);
    else if (ch === '?') step(notSlash);
    else if (pairs.has(i)) {
      const join = add();
      frames.push({ entry: cur, join, open: i, close: pairs.get(i) as number });
      const alt = add();
      (eps[cur] as number[]).push(alt);
      cur = alt;
    } else if (top && closes.has(i)) {
      (eps[cur] as number[]).push(top.join);
      cur = top.join;
      frames.pop();
    } else if (top && ch === ',') {
      const alt = add();
      (eps[top.entry] as number[]).push(alt);
      (eps[cur] as number[]).push(top.join);
      cur = alt;
    } else {
      const next = step((c) => c === ch);
      // INVARIANT: a `**` that ends a brace alternative and is followed by a `/` also matches no directory, so that `/` may be skipped.
      for (const from of skipSlash.get(i) ?? []) (eps[from] as number[]).push(next);
    }
  }
  return { eps, edges, start, accept: cur };
}

function closure(a: Automaton, seeds: Iterable<number>): Set<number> {
  const seen = new Set<number>();
  const pending = [...seeds];
  for (let s = pending.pop(); s !== undefined; s = pending.pop()) {
    if (seen.has(s)) continue;
    seen.add(s);
    for (const next of a.eps[s] as number[]) pending.push(next);
  }
  return seen;
}

function matchesPath(a: Automaton, file: string): boolean {
  let states = closure(a, [a.start]);
  for (let i = 0; ; i++) {
    // INVARIANT: a glob that is used up at a directory boundary matches the rest of the path, so a directory covers the files beneath it.
    if ((i === file.length || file[i] === '/') && states.has(a.accept)) return true;
    if (i === file.length) return false;
    const next = new Set<number>();
    for (const s of states) for (const e of a.edges[s] as Edge[]) if (e.test(file[i] as string)) next.add(e.to);
    if (next.size === 0) return false;
    states = closure(a, next);
  }
}

/** A matcher for one scope glob, compiled once, over paths relative to the repository root. */
export function scopeGlob(glob: string): (file: string) => boolean {
  const normal = normalize(glob);
  if (normal === undefined) return () => true;
  const automaton = compile(normal);
  return (file) => matchesPath(automaton, file);
}

/** Whether `file`, a path relative to the repository root, lies in `glob`. */
export function inScopeGlob(file: string, glob: string): boolean {
  return scopeGlob(glob)(file);
}

/** The files that match no glob of `scope`, in the given order. An absent scope constrains nothing. */
export function outOfScope(files: readonly string[], scope: readonly string[] | undefined): string[] {
  if (!scope) return [];
  const matchers = scope.map(scopeGlob);
  return files.filter((f) => !matchers.some((m) => m(f)));
}

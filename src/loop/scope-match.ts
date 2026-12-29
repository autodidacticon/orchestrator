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

interface Braces {
  /** The closing index of each `{` that pairs with a `}` outside any class; an unpaired brace is an ordinary character. */
  pairs: Map<number, number>;
  /** The `{` that each top-level `,` and each paired `}` belongs to. */
  groupOf: Map<number, number>;
  /** Where each alternative of a group begins, by the group's `{`. */
  alts: Map<number, number[]>;
}

function bracesOf(glob: string, classes: Map<number, Class>): Braces {
  const open: number[] = [];
  const pairs = new Map<number, number>();
  for (let i = 0; i < glob.length; i++) {
    const cls = classes.get(i);
    if (cls) i = cls.end - 1;
    else if (glob[i] === '{') open.push(i);
    else if (glob[i] === '}' && open.length) pairs.set(open.pop() as number, i);
  }
  const groupOf = new Map<number, number>();
  const alts = new Map<number, number[]>();
  const stack: number[] = [];
  for (let i = 0; i < glob.length; i++) {
    const cls = classes.get(i);
    const top = stack[stack.length - 1];
    if (cls) i = cls.end - 1;
    else if (pairs.has(i)) {
      stack.push(i);
      alts.set(i, [i + 1]);
    } else if (top !== undefined && glob[i] === ',') {
      groupOf.set(i, top);
      (alts.get(top) as number[]).push(i + 1);
    } else if (top !== undefined && glob[i] === '}' && pairs.get(top) === i) {
      groupOf.set(i, top);
      stack.pop();
    }
  }
  return { pairs, groupOf, alts };
}

/** A glob without leading `./`, `.` segments, doubled or trailing slashes; undefined when nothing is left, which names the repository root. */
function normalize(glob: string): string | undefined {
  const kept = glob.split('/').filter((s) => s !== '' && s !== '.');
  return kept.length ? kept.join('/') : undefined;
}

/** Where a `**` may end as a whole segment: at the glob's end, or before the `/` characters listed, each a place the glob continues with a `/`. */
interface Exit {
  id: number;
  slashes: readonly number[];
  /** Positions just after a brace group that an empty alternative of this exit falls through to; resolved iteratively so chains of groups cost no stack. */
  follow: readonly number[];
  end: boolean;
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
  const { pairs, groupOf, alts } = bracesOf(glob, classes);
  const frames: Array<{ entry: number; entryBound: number | undefined; join: number; joinBound: number | undefined }> = [];
  const start = add();
  let cur = start;
  /** A state that is reached only at the start of a segment, where a whole-segment `**` may begin; undefined where the glob is mid-segment. */
  let bound: number | undefined = start;
  const step = (test: (c: string) => boolean): number => {
    const next = add();
    (edges[cur] as Edge[]).push({ test, to: next });
    cur = next;
    bound = undefined;
    return next;
  };
  const loop = (test: (c: string) => boolean): number => {
    const next = add();
    (eps[cur] as number[]).push(next);
    (edges[next] as Edge[]).push({ test, to: next });
    cur = next;
    bound = undefined;
    return next;
  };
  /** Adds `to` after the edges of `from` unless it was the last one added, so states that many alternatives share are linked once. */
  const leadTo = (from: number, to: number): void => {
    const out = eps[from] as number[];
    if (out[out.length - 1] !== to) out.push(to);
  };

  let exitCount = 0;
  const endExit: Exit = { id: exitCount++, slashes: [], follow: [], end: true };
  const slashExits = new Map<number, Exit>();
  const groupExits = new Map<number, Exit | null>();
  const exitMemo = new Map<number, Exit | null>();
  /** What a segment ending at `from` is followed by, looking out through the brace groups that close there; null when more of the segment follows. Each answer is kept, so every position is resolved once. */
  const exitAt = (from: number): Exit | null => {
    const chain: number[] = [];
    let j = from;
    let result: Exit | null = null;
    for (;;) {
      const known = exitMemo.get(j);
      if (known !== undefined) {
        result = known;
        break;
      }
      chain.push(j);
      if (j >= glob.length) {
        result = endExit;
        break;
      }
      if (glob[j] === '/') {
        let exit = slashExits.get(j);
        if (!exit) slashExits.set(j, (exit = { id: exitCount++, slashes: [j], follow: [], end: false }));
        result = exit;
        break;
      }
      const group = groupOf.get(j);
      if (group !== undefined) j = (pairs.get(group) as number) + 1;
      else {
        if (pairs.has(j) && !groupExits.has(j)) {
          const slashes: number[] = [];
          const follow = new Set<number>();
          const pending = [...(alts.get(j) as number[])];
          for (let a = pending.pop(); a !== undefined; a = pending.pop()) {
            if (glob[a] === '/') slashes.push(a);
            else if (pairs.has(a)) for (const inner of alts.get(a) as number[]) pending.push(inner);
            else if (glob[a] === ',' || glob[a] === '}') follow.add((pairs.get(groupOf.get(a) as number) as number) + 1);
          }
          groupExits.set(j, slashes.length || follow.size ? { id: exitCount++, slashes, follow: [...follow], end: false } : null);
        }
        result = pairs.has(j) ? (groupExits.get(j) as Exit | null) : null;
        break;
      }
    }
    for (const c of chain) exitMemo.set(c, result);
    return result;
  };

  const endMemo = new Map<Exit, boolean>();
  /** Whether the glob can end right after a `**` that stops at this exit, through any chain of empty alternatives. */
  const reachesEnd = (exit: Exit): boolean => {
    const stack = [exit];
    for (let e = stack[stack.length - 1]; e !== undefined; e = stack[stack.length - 1]) {
      if (endMemo.has(e)) {
        stack.pop();
        continue;
      }
      const next: Exit[] = [];
      let pendingChild = false;
      let found = e.end;
      for (const position of e.follow) {
        const child = exitAt(position);
        if (!child) continue;
        const known = endMemo.get(child);
        if (known === undefined) {
          next.push(child);
          pendingChild = true;
        } else if (known) found = true;
      }
      if (pendingChild) for (const child of next) stack.push(child);
      else {
        endMemo.set(e, found);
        stack.pop();
      }
    }
    return endMemo.get(exit) as boolean;
  };

  /** What a whole-segment `**` leads to once it ends before a `/`: a state that skips that `/` when `**` matches no directory, and one that reaches the `/` after one or more directories. Each exit has one such pair, linked to the pairs of the exits it falls through to, so shared continuations are never copied. */
  const skipTo = new Map<number, number[]>();
  const reachTo = new Map<number, number[]>();
  const pairs2 = new Map<Exit, { skip: number; reach: number }>();
  const pairOf = (top: Exit): { skip: number; reach: number } => {
    const built = pairs2.get(top);
    if (built) return built;
    const make = (exit: Exit): { skip: number; reach: number } => {
      const pair = { skip: add(), reach: add() };
      pairs2.set(exit, pair);
      for (const k of exit.slashes) {
        const skips = skipTo.get(k) ?? [];
        const reaches = reachTo.get(k) ?? [];
        skips.push(pair.skip);
        reaches.push(pair.reach);
        skipTo.set(k, skips);
        reachTo.set(k, reaches);
      }
      return pair;
    };
    const root = make(top);
    const pending = [top];
    for (let e = pending.pop(); e !== undefined; e = pending.pop()) {
      const pair = pairs2.get(e) as { skip: number; reach: number };
      for (const position of e.follow) {
        const child = exitAt(position);
        if (!child) continue;
        let childPair = pairs2.get(child);
        if (!childPair) {
          childPair = make(child);
          pending.push(child);
        }
        leadTo(pair.skip, childPair.skip);
        leadTo(pair.reach, childPair.reach);
      }
    }
    return root;
  };
  const hubs = new Map<Exit, { skip: number; first: number }>();
  const hubsOf = (exit: Exit): { skip: number; first: number } => {
    let hub = hubs.get(exit);
    if (!hub) {
      const { skip, reach } = pairOf(exit);
      const first = add();
      const inner = add();
      const separator = add();
      (edges[first] as Edge[]).push({ test: notSlash, to: inner });
      (edges[inner] as Edge[]).push({ test: notSlash, to: inner }, { test: slash, to: separator });
      (edges[separator] as Edge[]).push({ test: notSlash, to: inner });
      (eps[inner] as number[]).push(reach);
      hubs.set(exit, (hub = { skip, first }));
    }
    return hub;
  };
  const sharedStars = new Map<number, number>();
  const wired = new Set<string>();
  const wire = (from: number, to: number, key: string): void => {
    if (wired.has(key)) return;
    wired.add(key);
    (eps[from] as number[]).push(to);
  };

  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    const top = frames[frames.length - 1];
    const cls = classes.get(i);
    if (cls) {
      step(cls.test);
      i = cls.end - 1;
    } else if (ch === '*' && glob[i + 1] === '*') {
      const found = exitAt(i + 2);
      const exit = found;
      const entry = bound;
      const lastInAlternative = top !== undefined && groupOf.has(i + 2);
      if (lastInAlternative) {
        let shared = sharedStars.get(top.join);
        if (shared === undefined) {
          shared = add();
          (edges[shared] as Edge[]).push({ test: notSlash, to: shared });
          sharedStars.set(top.join, shared);
        }
        wire(cur, shared, `${cur}>${shared}`);
        cur = shared;
        bound = undefined;
      } else loop(notSlash);
      if (entry !== undefined && exit) {
        if (reachesEnd(exit)) {
          const rest = add();
          (edges[rest] as Edge[]).push({ test: anyChar, to: rest });
          (eps[rest] as number[]).push(cur);
          wire(entry, rest, `${entry}>end>${cur}`);
        } else {
          const hub = hubsOf(exit);
          wire(entry, hub.skip, `${entry}>skip>${exit.id}`);
          wire(entry, hub.first, `${entry}>first>${exit.id}`);
        }
      }
      i += 1;
    } else if (ch === '*') loop(notSlash);
    else if (ch === '?') step(notSlash);
    else if (pairs.has(i)) {
      const join = add();
      frames.push({ entry: cur, entryBound: bound, join, joinBound: undefined });
      const alt = add();
      (eps[cur] as number[]).push(alt);
      cur = alt;
      bound = frames[frames.length - 1]?.entryBound;
    } else if (top && ch === '}' && groupOf.has(i)) {
      leadTo(cur, top.join);
      if (bound !== undefined) {
        top.joinBound ??= add();
        leadTo(bound, top.joinBound);
      }
      cur = top.join;
      bound = top.joinBound;
      frames.pop();
    } else if (top && ch === ',' && groupOf.has(i)) {
      leadTo(cur, top.join);
      if (bound !== undefined) {
        top.joinBound ??= add();
        leadTo(bound, top.joinBound);
      }
      const alt = add();
      (eps[top.entry] as number[]).push(alt);
      cur = alt;
      bound = top.entryBound;
    } else {
      const before = cur;
      const next = step((c) => c === ch);
      for (const hub of skipTo.get(i) ?? []) (eps[hub] as number[]).push(next);
      for (const reach of reachTo.get(i) ?? []) (eps[reach] as number[]).push(before);
      if (ch === '/') bound = next;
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

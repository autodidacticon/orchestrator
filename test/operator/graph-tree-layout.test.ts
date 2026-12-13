import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

type Card = { path: string[]; deps: string[]; open: boolean };
type Vertex = { id: string; level: number };
type Plan = {
  levels: { id?: string }[][];
  edges: { source: Vertex; target: Vertex; via: object[] }[];
};

const script = readFileSync(new URL('../../src/operator/graph-view/tree-layout.js', import.meta.url), 'utf8');
const treePlan: (start: string, addCard: (path: string[]) => Card) => Plan = runInNewContext(script + '\ntreePlan');

function render(deps: Record<string, string[]>, open = Object.keys(deps)) {
  const cards: string[] = [];
  const plan = treePlan('M', path => {
    const id = path[path.length - 1]!;
    cards.push(id);
    return { path, open: open.includes(id), deps: deps[id] ?? [] };
  });
  const links = plan.edges.map(({ source, target }) => [source.id, target.id].join('→'));
  return { ...plan, cards: cards.sort(), links: links.sort() };
}

describe('Tree and Horizontal layouts', () => {
  const diamond = { M: ['B', 'C'], B: ['A'], C: ['A'], A: ['X'] };

  it('shows one shared task and draws both links even when only one dependent is expanded', () => {
    for (const path of [['M', 'B'], ['M', 'C'], ['M', 'B', 'C']]) {
      const { cards, links } = render(diamond, path);
      expect(cards).toEqual(['A', 'B', 'C', 'M']);
      expect(links).toEqual(['B→A', 'C→A', 'M→B', 'M→C']);
    }
    expect(render(diamond, ['M']).cards).toEqual(['B', 'C', 'M']);
    expect(render(diamond, []).cards).toEqual(['M']);
  });

  it('places prerequisites after every dependent and routes long links past intervening levels', () => {
    const { cards, levels, edges } = render({ ...diamond, M: ['X', 'A', 'B', 'C'] });
    expect(cards).toEqual(['A', 'B', 'C', 'M', 'X']);
    expect(levels.map(row => row.flatMap(slot => slot.id ?? []).sort())).toEqual([['M'], ['B', 'C'], ['A'], ['X']]);
    expect(edges).toHaveLength(7);
    for (const { source, target, via } of edges) {
      expect(target.level).toBeGreaterThan(source.level);
      expect(via).toHaveLength(target.level - source.level - 1);
      via.forEach((point, index) => expect(levels[source.level + index + 1]).toContain(point));
    }
  });

  it.each([true, false])('points each arrow at its prerequisite across direct and skipped levels (horizontal = %s)', horizontal => {
    const plan = render({ M: ['B', 'A'], B: ['A'] });
    const positionConnections: (graph: Plan, horizontal: boolean) => void =
      runInNewContext(script + '\npositionConnections');
    const paths = new Map<string, string>();
    for (const [depth, level] of plan.levels.entries()) {
      for (const item of level) {
        const start = depth * 300;
        const cross = item.id ? 10 : 180;
        const span = item.id ? 100 : 0;
        const el = {
          offsetLeft: horizontal ? start : cross,
          offsetTop: horizontal ? cross : start,
          offsetWidth: horizontal ? 200 : span,
          offsetHeight: horizontal ? span : 200,
        };
        Object.assign(item, { el });
      }
    }
    for (const edge of plan.edges) {
      const id = edge.source.id + '→' + edge.target.id;
      const line = { setAttribute: (name: string, path: string) => {
        if (name === 'd') paths.set(id, path);
      } };
      Object.assign(edge, { line });
    }
    positionConnections(plan, horizontal);
    expect(paths.size).toBe(3);
    expect(paths.get('M→A')).toContain(horizontal ? '300 180 H500' : '180 300 V500');
    const direct = paths.get('B→A')?.match(/[\d.]+/g)?.map(Number) ?? [];
    expect(direct.slice(0, 2)).toEqual(horizontal ? [500, 60] : [60, 500]);
    for (const { source, target } of plan.edges) {
      const path = paths.get(source.id + '→' + target.id);
      const coords = path?.match(/[\d.]+/g)?.map(Number) ?? [];
      const tip = coords.at(horizontal ? -2 : -1);
      const cross = coords.at(horizontal ? -1 : -2);
      expect(tip).toBe(target.level * 300 - 3);
      expect(coords.at(horizontal ? -4 : -3)).toBeLessThan(Number(tip));
      expect(coords.at(horizontal ? -3 : -4)).toBe(cross);
      expect(cross).toBeGreaterThan(10);
      expect(cross).toBeLessThan(110);
    }
  });

  it('expands a densely shared graph once per task', () => {
    const deps: Record<string, string[]> = { M: ['1', '2'] };
    for (let i = 1; i <= 40; i++) deps[String(i)] = [String(i + 1), String(i + 2)];
    const { cards, links } = render(deps);
    expect(cards).toHaveLength(43);
    expect(new Set(cards).size).toBe(43);
    expect(links).toHaveLength(82);
  });
});

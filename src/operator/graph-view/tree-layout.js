'use strict';

function prerequisiteParents(nodes, startId) {
  const parents = new Map([[startId, null]]);
  // INVARIANT: Breadth-first discovery keeps one shortest path per node in a shared prerequisite graph.
  for (const id of parents.keys()) {
    for (const dep of nodes.get(id).deps) {
      if (!parents.has(dep)) parents.set(dep, id);
    }
  }
  return parents;
}

function prerequisitePath(parents, id) {
  const path = [id];
  for (let parent = parents.get(id); parent != null; parent = parents.get(parent)) path.push(parent);
  return path.reverse();
}

function restorePath(nodes, path) {
  const selected = path.at(-1);
  if (!nodes.has(selected)) return [];
  if (!nodes.has(path[0])) return [selected];
  if (path.every((id, i) => i === 0 || nodes.get(path[i - 1]).deps.includes(id))) return path;
  return prerequisitePath(prerequisiteParents(nodes, path[0]), selected);
}

function treePlan(startId, addCard) {
  const vertices = new Map();
  function visit(path) {
    const id = path.at(-1);
    vertices.set(id, { id, card: addCard(path), incoming: [], outgoing: [], pending: 0, order: 0 });
  }
  visit([startId]);
  for (const { card } of vertices.values()) {
    if (!card.open) continue;
    for (const id of card.deps) {
      if (!vertices.has(id)) visit([...card.path, id]);
    }
  }

  const edges = [];
  for (const source of vertices.values()) {
    for (const dep of source.card.deps) {
      const target = vertices.get(dep);
      if (!target) continue;
      target.pending++;
      source.outgoing.push(target);
      edges.push({ source, target, via: [] });
    }
  }

  const levels = [];
  let ready = [...vertices.values()].filter(vertex => !vertex.pending);
  while (ready.length) {
    levels.push(ready);
    const next = [];
    for (const vertex of ready) {
      vertex.level = levels.length - 1;
      for (const target of vertex.outgoing) {
        if (--target.pending === 0) next.push(target);
      }
      vertex.outgoing = [];
    }
    ready = next;
  }

  // INVARIANT: Each long edge reserves a gap in every level it crosses.
  for (const { source, target, via } of edges) {
    let previous = source;
    for (let depth = source.level + 1; depth < target.level; depth++) {
      const lane = { incoming: [previous], outgoing: [] };
      levels[depth].push(lane);
      via.push(lane);
      previous.outgoing.push(lane);
      previous = lane;
    }
    previous.outgoing.push(target);
    target.incoming.push(previous);
  }

  function orderLevels(sequence, direction) {
    for (const level of sequence) {
      for (const item of level) {
        const neighbors = item[direction];
        if (neighbors.length) item.order = neighbors.reduce((sum, n) => sum + n.order, 0) / neighbors.length;
      }
      level.sort((a, b) => a.order - b.order);
      level.forEach((item, index) => { item.order = (index + 0.5) / level.length; });
    }
  }
  orderLevels(levels, 'incoming');
  orderLevels([...levels].reverse(), 'outgoing');
  return { levels, edges };
}

function drawTree(tree, startId, addCard, horizontal) {
  const treeGraph = treePlan(startId, addCard);
  const ns = 'http://www.w3.org/2000/svg';
  const links = document.createElement('li');
  links.className = 'links';
  links.setAttribute('aria-hidden', 'true');
  const svg = document.getElementById('dependency-lines').content.firstElementChild.cloneNode(true);
  links.append(svg);
  tree.append(links);
  for (const edge of treeGraph.edges) {
    const line = document.createElementNS(ns, 'path');
    line.dataset.from = edge.source.id;
    line.dataset.to = edge.target.id;
    if (!edge.source.card.open) line.classList.add('implicit');
    edge.line = line;
    svg.append(line);
  }
  for (const level of treeGraph.levels) {
    const group = document.createElement('li');
    group.className = 'level';
    for (const item of level) {
      item.el = item.card?.button ?? document.createElement('span');
      if (item.card) {
        for (const event of ['mouseenter', 'mouseleave', 'focus', 'blur']) item.el.addEventListener(event, trace);
      }
      group.append(item.el);
    }
    tree.append(group);
  }
  function trace() {
    const active = tree.querySelector('.node:hover') ?? tree.querySelector('.node:focus');
    for (const { source, target, line } of treeGraph.edges) {
      const linked = source.el === active || target.el === active;
      line.classList.toggle('highlight', linked);
      line.classList.toggle('muted', Boolean(active && !linked));
    }
  }
  return () => positionConnections(treeGraph, horizontal);
}

function positionConnections(treeGraph, horizontal) {
  const xy = (depth, cross) => horizontal ? `${depth} ${cross}` : `${cross} ${depth}`;
  const points = treeGraph.levels.flat();
  for (const item of points) {
    const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = item.el;
    item.start = horizontal ? offsetLeft : offsetTop;
    item.end = item.start + (horizontal ? offsetWidth : offsetHeight);
    item.span = horizontal ? offsetHeight : offsetWidth;
    item.center = (horizontal ? offsetTop : offsetLeft) + item.span / 2;
  }
  for (const point of points) {
    point.incoming.sort((a, b) => a.center - b.center);
    point.outgoing.sort((a, b) => a.center - b.center);
  }
  function port(point, neighbors, neighbor) {
    const index = neighbors.indexOf(neighbor) - (neighbors.length - 1) / 2;
    return point.center + index * Math.min(36, point.span / (neighbors.length + 1));
  }
  for (const { source, target, via, line } of treeGraph.edges) {
    let cross = port(source, source.outgoing, via[0] ?? target);
    let depth = source.end;
    let path = `M${xy(depth, cross)}`;
    for (const point of [...via, target]) {
      const next = point === target ? port(target, target.incoming, via.at(-1) ?? source) : point.center;
      // INVARIANT: A straight final segment keeps the arrow aligned with the card on steep curves.
      const bendEnd = point === target ? point.start - 20 : point.start;
      const mid = (depth + bendEnd) / 2;
      path += ` C${xy(mid, cross)} ${xy(mid, next)} ${xy(bendEnd, next)}`;
      if (point === target) path += ` L${xy(point.start - 3, next)}`;
      else path += (horizontal ? ' H' : ' V') + point.end;
      cross = next;
      depth = point.end;
    }
    line.setAttribute('d', path);
  }
}

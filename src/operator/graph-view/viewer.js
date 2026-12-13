'use strict';

const byId = (id) => document.getElementById(id);
const start = byId('start-node');
const statusFilter = byId('status-filter');
const tree = byId('tree');
const canvas = byId('canvas');
const viewport = byId('viewport');
const zoomFit = byId('zoom-fit');
const treeLayout = byId('layout-tree');
const horizontalLayout = byId('layout-horizontal');
const folderLayout = byId('layout-folder');
const expandAll = byId('expand-all');
const collapseAll = byId('collapse-all');
const workspace = byId('workspace');
const details = byId('details');
const auth = byId('auth');
const refresh = byId('refresh');
const maxAutoRepeatedCards = 5000;
let nodes = new Map();
let dependents = new Map();
const cards = new Map();
let expandedPaths = new Set();
let expandedIds = new Set();
const collapsedMatches = new Set();
let filtered;
let zoom = 100;
let zoomBeforeFit;
let startId;
let selectedPath = [];
let revision;
let positionTree;

function cardKey(path) {
  return folderLayout.checked ? JSON.stringify(path) : path.at(-1);
}

function resetBranches() {
  expandedIds.clear();
  expandedPaths = new Set();
}

function setBranchOpen(path, open) {
  if (!folderLayout.checked) expandedPaths = null;
  const expanded = expandedPaths ?? expandedIds;
  const key = expandedPaths ? JSON.stringify(path) : path.at(-1);
  if (open) expanded.add(key);
  else expanded.delete(key);
}

function element(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function stateLabel(node) {
  if (node.gated && node.state === 'submitted') return 'Awaiting review';
  if (node.state === 'cancelled') return node.satisfied ? 'Cancelled · released' : 'Cancelled · holds dependents';
  return node.state[0].toUpperCase() + node.state.slice(1);
}

function badge(node, card) {
  const el = element('span', 'state', stateLabel(node));
  el.dataset.id = node.id;
  el.dataset.state = node.state;
  if (card) {
    const summary = element('span', 'overview-label', el.textContent);
    summary.dataset.id = node.id;
    summary.setAttribute('aria-hidden', 'true');
    card.title = [node.id, node.title, el.textContent].filter(Boolean).join(' · ');
    el.append(summary);
  }
  return el;
}

function updateZoomControls(percent) {
  zoom = percent;
  canvas.classList.toggle('overview', zoom < 50);
  const label = zoom < 1 ? '<1%' : Math.round(zoom) + '%';
  byId('zoom-reset').textContent = label;
  byId('zoom-reset').setAttribute('aria-label', 'Zoom ' + label + ', reset to 100%');
  byId('zoom-out').disabled = zoom <= 50;
  byId('zoom-in').disabled = zoom >= 200;
}

function setZoom(percent) {
  const ratio = percent / zoom;
  const { scrollLeft, scrollTop, scrollWidth, scrollHeight, clientWidth, clientHeight } = viewport;
  const centerX = (scrollLeft + clientWidth / 2) / scrollWidth;
  const centerY = (scrollTop + clientHeight / 2) / scrollHeight;
  zoomBeforeFit = undefined;
  zoomFit.setAttribute('aria-pressed', 'false');
  tree.style.zoom = String(percent / 100);
  positionTree?.();
  const left = treeLayout.checked ? centerX * viewport.scrollWidth - viewport.clientWidth / 2 : scrollLeft * ratio;
  const top = horizontalLayout.checked ? centerY * viewport.scrollHeight - viewport.clientHeight / 2 : scrollTop * ratio;
  viewport.scrollTo(left, top);
  updateZoomControls(percent);
}

function fitGraph() {
  if (!zoomBeforeFit || canvas.hidden || workspace.hidden) return;
  const width = tree.scrollWidth;
  const height = tree.scrollHeight;
  const availableWidth = viewport.clientWidth;
  const maxHeight = parseFloat(getComputedStyle(viewport).maxHeight);
  const remaining = window.innerHeight - viewport.getBoundingClientRect().top;
  const availableHeight = remaining > 0 ? Math.min(maxHeight, remaining) : maxHeight;
  const scale = Math.min(1, availableWidth / width, availableHeight / height);
  canvas.style.setProperty('--fit-height', height * scale + 'px');
  canvas.style.setProperty('--fit-left', (availableWidth - width * scale) / 2 + 'px');
  canvas.style.setProperty('--fit-scale', scale);
  viewport.scrollTo(0, 0);
  updateZoomControls(scale * 100);
}

zoomFit.addEventListener('click', () => {
  if (zoomBeforeFit) return setZoom(zoomBeforeFit);
  zoomBeforeFit = zoom;
  zoomFit.setAttribute('aria-pressed', 'true');
  tree.style.zoom = '1';
  positionTree?.();
  fitGraph();
  viewport.scrollIntoView({ block: 'nearest' });
});
window.addEventListener('resize', () => {
  positionTree?.();
  fitGraph();
});
byId('zoom-out').addEventListener('click', () => setZoom((Math.ceil(zoom / 25) - 1) * 25));
byId('zoom-in').addEventListener('click', () => setZoom(Math.max(50, (Math.floor(zoom / 25) + 1) * 25)));
byId('zoom-reset').addEventListener('click', () => setZoom(100));

function showStart() {
  const left = treeLayout.checked ? (viewport.scrollWidth - viewport.clientWidth) / 2 : 0;
  const top = horizontalLayout.checked ? (viewport.scrollHeight - viewport.clientHeight) / 2 : 0;
  viewport.scrollTo(left, top);
}

function revealCard(button) {
  if (zoomBeforeFit) return;
  button.scrollIntoView(horizontalLayout.checked
    ? { block: 'center', inline: 'nearest' }
    : { block: 'nearest', inline: 'center' });
}

document.querySelector('.layout-picker').addEventListener('change', () => {
  drawGraph();
  if (zoomBeforeFit) return;
  const selected = cards.get(cardKey(selectedPath));
  if (selected) revealCard(selected.button);
  else showStart();
});

expandAll.addEventListener('click', () => {
  collapsedMatches.clear();
  if (!filtered && !folderLayout.checked) expandedPaths = null;
  drawGraph({ openAll: true });
  showStart();
});

collapseAll.addEventListener('click', () => {
  if (filtered) {
    for (const [id, deps] of filtered.treeChildren) {
      if (deps.length) collapsedMatches.add(id);
    }
  } else {
    resetBranches();
  }
  selectedPath = [];
  drawGraph();
  showStart();
});

function updateStatusPicker(all) {
  const current = statusFilter.value;
  const labels = new Set(all.map(stateLabel));
  if (current) labels.add(current);
  if (statusFilter.length === labels.size + 1 &&
      [...statusFilter.options].every(option => !option.value || labels.has(option.value))) return;
  statusFilter.replaceChildren(new Option('All statuses', ''));
  for (const label of [...labels].sort()) statusFilter.append(new Option(label, label));
  statusFilter.value = current;
}

function matchingBranches(label) {
  if (!label) return null;
  const parents = prerequisiteParents(nodes, startId);
  const matches = new Set();
  const children = new Map();
  for (const id of [...parents.keys()].reverse()) {
    const node = nodes.get(id);
    if (stateLabel(node) === label) matches.add(id);
    const deps = node.deps.filter(dep => parents.get(dep) === id && children.has(dep));
    if (matches.has(id) || deps.length) children.set(id, deps);
  }
  const relevant = new Set(matches);
  for (const id of relevant) {
    for (const parent of dependents.get(id)) {
      if (parents.has(parent)) relevant.add(parent);
    }
  }
  const treeChildren = new Map();
  for (const id of relevant) treeChildren.set(id, nodes.get(id).deps.filter(dep => relevant.has(dep)));
  return { matches, children, treeChildren, parents };
}

function applyFilter() {
  collapsedMatches.clear();
  filtered = matchingBranches(statusFilter.value);
  drawGraph();
  showStart();
}

statusFilter.addEventListener('change', applyFilter);
byId('clear-filter').addEventListener('click', () => {
  statusFilter.value = '';
  applyFilter();
  statusFilter.focus();
});

function relations(heading, ids) {
  const section = element('section', 'relations');
  const title = element('h4', 'relation-heading', heading);
  title.append(element('span', 'count', ids.length));
  section.append(title);
  if (!ids.length) {
    section.append(element('p', 'empty-rel', 'None'));
    return section;
  }
  const list = element('ul', '');
  for (const id of ids) {
    const node = nodes.get(id);
    const button = element('button', 'relation');
    button.type = 'button';
    button.append(element('code', '', id), badge(node));
    button.addEventListener('click', () => followRelation(id));
    const item = element('li', '');
    item.append(button);
    list.append(item);
  }
  section.append(list);
  return section;
}

function revealPath(path) {
  for (let depth = 1; depth < path.length; depth++) {
    if (filtered) collapsedMatches.delete(path[depth - 1]);
    else setBranchOpen(path.slice(0, depth), true);
  }
  selectedPath = path;
}

function followRelation(id) {
  const current = nodes.get(selectedPath.at(-1));
  if (filtered && !(folderLayout.checked ? filtered.children : filtered.treeChildren).has(id)) {
    statusFilter.value = '';
    filtered = null;
  }
  if (filtered) {
    revealPath(prerequisitePath(filtered.parents, id));
  } else if (current.deps.includes(id)) {
    revealPath([...selectedPath, id]);
  } else if (selectedPath.at(-2) === id) {
    selectedPath = selectedPath.slice(0, -1);
  } else {
    const visible = visibleCard([id]);
    if (visible) selectedPath = visible.path;
    else {
      startId = id;
      start.value = id;
      resetBranches();
      selectedPath = [id];
    }
  }
  drawGraph();
  cards.get(cardKey(selectedPath)).button.focus();
}

function showDetails() {
  const node = nodes.get(selectedPath.at(-1));
  byId('inspector').hidden = !node;
  if (!node) {
    details.replaceChildren();
    return;
  }
  const meta = element('div', 'detail-meta');
  if (node.title) meta.append(element('code', '', node.id));
  meta.append(badge(node));
  details.replaceChildren(
    element('span', 'kind', node.gated ? 'Gated milestone' : node.kind),
    element('h3', '', node.title || node.id),
    meta,
    relations('Prerequisites', node.deps),
    relations('Direct dependents', dependents.get(node.id)),
  );
}

function drawGraph({ openAll = false } = {}) {
  const stillOpen = new Set();
  const shared = !folderLayout.checked;
  const filteredDeps = shared ? filtered?.treeChildren : filtered?.children;
  const openIds = new Set();
  const closedIds = new Set();
  let plannedCards = 1;
  cards.clear();
  positionTree = undefined;

  function isExpanded(id, key) {
    if (filtered) return !collapsedMatches.has(id);
    if (shared) return openAll || expandedIds.has(id);
    if (expandedPaths?.has(key)) return true;
    // INVARIANT: A DAG can have exponentially many paths. Always expand each distinct node before limiting repeats.
    const canRepeat = plannedCards < maxAutoRepeatedCards || !openIds.has(id);
    return canRepeat && (openAll || (!expandedPaths && expandedIds.has(id)));
  }

  function addCard(path) {
    const node = nodes.get(path.at(-1));
    const key = cardKey(path);
    const deps = filteredDeps ? filteredDeps.get(node.id) : node.deps;
    const open = deps.length > 0 && isExpanded(node.id, key);
    const button = element('button', 'node');
    button.type = 'button';
    button.dataset.id = node.id;
    if (filtered && !filtered.matches.has(node.id)) button.classList.add('context');
    const identity = element('span', 'identity');
    identity.append(element('span', 'kind', node.gated ? 'Gated milestone' : node.kind));
    if (node.title) identity.append(element('code', '', node.id));
    button.append(identity, element('span', 'node-title', node.title || node.id), badge(node, button));
    if (deps.length) {
      if (open) openIds.add(node.id);
      else closedIds.add(node.id);
      button.setAttribute('aria-expanded', String(open));
      const sign = element('span', 'disclosure', open ? '−' : '+');
      sign.setAttribute('aria-hidden', 'true');
      button.append(sign);
    }
    button.addEventListener('click', () => {
      if (filtered) {
        if (open) collapsedMatches.add(node.id);
        else collapsedMatches.delete(node.id);
      } else if (deps.length) setBranchOpen(path, !open);
      selectedPath = open && path.length === 1 ? [] : path;
      drawGraph();
      const updated = cards.get(key).button;
      updated.focus({ preventScroll: true });
      if (shared) revealCard(updated);
    });
    if (open) {
      plannedCards += deps.length;
      stillOpen.add(key);
    }
    const card = { path, button, deps, open };
    cards.set(key, card);
    return card;
  }

  function branch(path) {
    const { button, deps, open } = addCard(path);
    const item = element('li', 'branch');
    item.append(button);
    if (open) {
      const children = element('ul', 'branches');
      for (const id of deps) children.append(branch([...path, id]));
      item.append(children);
    }
    return item;
  }

  const noMatches = filtered?.matches.size === 0;
  canvas.hidden = noMatches;
  zoomFit.disabled = noMatches;
  tree.replaceChildren();
  if (!noMatches && shared) {
    positionTree = drawTree(tree, startId, addCard, horizontalLayout.checked);
  } else if (!noMatches) {
    tree.append(branch([startId]));
  }
  const onlyRepeats = cards.size >= maxAutoRepeatedCards && closedIds.size > 0 &&
    [...closedIds].every(id => openIds.has(id));
  expandAll.disabled = !closedIds.size || onlyRepeats;
  collapseAll.disabled = !stillOpen.size;
  byId('no-matches').hidden = !noMatches;
  if (noMatches) byId('empty-message').textContent = 'No “' + statusFilter.value + '” nodes in the graph starting at ' + startId + '.';
  const count = filtered?.matches.size;
  byId('match-count').textContent = filtered ? count + (count === 1 ? ' match' : ' matches') : '';
  if (onlyRepeats) byId('match-count').textContent = 'All unique branches expanded. Use + to open additional copies.';
  if (!filtered) {
    expandedIds = openIds;
    if (!shared) expandedPaths = stillOpen;
  }
  const selected = visibleCard(selectedPath);
  selectedPath = selected?.path ?? [];
  selected?.button.setAttribute('aria-current', 'true');
  showDetails();
  positionTree?.();
  fitGraph();
}

function visibleCard(path) {
  if (!path.length) return;
  return cards.get(cardKey(path)) ?? [...cards.values()].find(card => card.path.at(-1) === path.at(-1));
}

function preferredStart(all) {
  const milestones = all.filter(node => node.kind === 'milestone');
  const terminal = node => !dependents.get(node.id).length;
  const unfinished = node => !node.satisfied && node.state !== 'cancelled';
  return milestones.find(node => terminal(node) && unfinished(node)) ??
    milestones.find(unfinished) ?? milestones.findLast(terminal) ?? milestones.at(-1) ??
    all.find(node => terminal(node) && unfinished(node)) ?? all.find(terminal);
}

function updateStartPicker(all) {
  const milestones = element('optgroup', '');
  milestones.label = 'Milestones';
  const others = element('optgroup', '');
  others.label = 'Tasks and external nodes';
  for (const node of all) {
    const option = element('option', '', node.title ? node.id + ' · ' + node.title : node.id);
    option.value = node.id;
    (node.kind === 'milestone' ? milestones : others).append(option);
  }
  start.replaceChildren(...[milestones, others].filter(group => group.childElementCount));
  start.value = startId;
  byId('start-picker').hidden = all.length === 1;
}

start.addEventListener('change', () => {
  startId = start.value;
  selectedPath = [];
  resetBranches();
  applyFilter();
});

function notice(message, needToken = false) {
  revision = undefined;
  workspace.hidden = true;
  byId('notice').hidden = false;
  byId('message').textContent = message;
  byId('summary').textContent = '';
  auth.hidden = !needToken;
  if (needToken) byId('token').focus();
}

function redrawSnapshot() {
  const { scrollLeft, scrollTop } = viewport;
  const focused = document.activeElement;
  const card = focused.matches('.node') && [...cards.values()].find(item => item.button === focused);
  const relation = focused.matches('.relation') && focused.querySelector('.state').dataset.id;
  filtered = matchingBranches(statusFilter.value);
  drawGraph();
  if (!zoomBeforeFit) viewport.scrollTo(scrollLeft, scrollTop);
  if (card) visibleCard(card.path)?.button.focus({ preventScroll: true });
  if (relation) {
    const badge = [...details.querySelectorAll('.relation .state')].find(el => el.dataset.id === relation);
    badge?.parentElement.focus({ preventScroll: true });
  }
}

function updateStates(all) {
  const changed = new Set();
  let matchesChanged = false;
  for (const node of all) {
    const previous = nodes.get(node.id);
    if (previous.state === node.state && previous.satisfied === node.satisfied) continue;
    if (filtered && (stateLabel(node) === statusFilter.value || filtered.matches.has(node.id))) matchesChanged = true;
    changed.add(node.id);
    nodes.set(node.id, node);
  }
  if (!changed.size) return;
  updateStatusPicker(all);
  if (matchesChanged) return redrawSnapshot();
  for (const el of workspace.querySelectorAll('.state')) {
    const id = el.dataset.id;
    if (changed.has(id)) el.replaceWith(badge(nodes.get(id), el.closest('.node')));
  }
  positionTree?.();
  fitGraph();
}

function render(snapshot) {
  if (!auth.hidden) {
    auth.hidden = true;
    refresh.focus();
  }
  if (!snapshot.rev) return notice('No graph is loaded for this run.');
  if (!snapshot.nodes.length) return notice('The active graph contains no nodes.');
  const all = snapshot.nodes;
  if (snapshot.rev === revision) return updateStates(all);
  nodes = new Map(all.map(node => [node.id, node]));
  dependents = new Map(all.map(node => [node.id, []]));
  let links = 0;
  for (const node of all) {
    for (const dep of node.deps) dependents.get(dep).push(node.id);
    links += node.deps.length;
  }
  const restored = restorePath(nodes, selectedPath);
  if (restored.length && restored[0] !== startId) {
    startId = restored[0];
    resetBranches();
  }
  if (restored !== selectedPath) revealPath(restored);
  if (!nodes.has(startId)) {
    startId = preferredStart(all).id;
    resetBranches();
  }
  byId('notice').hidden = true;
  workspace.hidden = false;
  updateStartPicker(all);
  updateStatusPicker(all);
  redrawSnapshot();
  byId('summary').textContent = nodes.size + (nodes.size === 1 ? ' node' : ' nodes') + ' · ' +
    links + (links === 1 ? ' dependency' : ' dependencies');
  byId('revision').textContent = snapshot.rev.slice(0, 12);
  byId('revision').title = snapshot.rev;
  revision = snapshot.rev;
}

const live = watchGraph({
  render, notice,
  connection(label) {
    const indicator = byId('connection');
    if (indicator.textContent === label) return;
    indicator.textContent = label;
    indicator.classList.toggle('retrying', label === 'Reconnecting…');
    if (label === 'Reconnecting…' && workspace.hidden && byId('notice').hidden) {
      notice('Could not read the task graph. Retrying automatically.');
    }
  },
});

refresh.addEventListener('click', live.refresh);
auth.addEventListener('submit', (event) => {
  event.preventDefault();
  const input = byId('token');
  void live.authenticate(input.value.trim());
  input.value = '';
});

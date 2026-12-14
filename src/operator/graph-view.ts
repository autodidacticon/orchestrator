import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { ApiServer } from '../agent/server.js';
import { satisfied } from '../graph/query.js';
import type { Orchestrator } from '../loop/orchestrator.js';
import { statusOf } from '../state/status.js';

// INVARIANT: Read the active revision and overlay synchronously, before another tick can change either.
function snapshot(orch: Orchestrator) {
  if (!orch.hasGraph()) return { rev: null, nodes: [] };
  const graph = orch.graph();
  const overlay = orch.overlay();
  const nodes = Array.from(graph.nodes.values(), (node) => ({
    id: node.id,
    title: typeof node.payload.title === 'string' ? node.payload.title : undefined,
    kind: node.kind,
    deps: node.deps,
    state: node.kind === 'external' ? (node.done ? 'satisfied' : 'open') : statusOf(overlay, node.id).kind,
    gated: node.kind === 'milestone' ? node.gated : undefined,
    satisfied: satisfied(graph, overlay, node.id),
  }));
  return { rev: graph.rev, nodes };
}

export function registerGraphView(server: ApiServer, orch: Orchestrator): void {
  server.addRoute('GET', /^\/v1\/graph$/, async (req) => {
    const text = JSON.stringify(snapshot(orch));
    const etag = '"' + createHash('sha256').update(text).digest('hex') + '"';
    return {
      status: req.headers['if-none-match'] === etag ? 304 : 200,
      headers: { 'cache-control': 'no-store', etag },
      body: {}, raw: { contentType: 'application/json', text },
    };
  });

  // SAFETY: Only static assets are public. Run data requires operator authentication.
  const assets = [
    { route: /^\/graph\/?$/, file: 'index.html', contentType: 'text/html' },
    { route: /^\/graph\/viewer\.css$/, file: 'viewer.css', contentType: 'text/css' },
    { route: /^\/graph\/tree-layout\.js$/, file: 'tree-layout.js', contentType: 'text/javascript' },
    { route: /^\/graph\/live-graph\.js$/, file: 'live-graph.js', contentType: 'text/javascript' },
    { route: /^\/graph\/viewer\.js$/, file: 'viewer.js', contentType: 'text/javascript' },
  ];
  for (const { route, file, contentType } of assets) {
    const asset = new URL(`./graph-view/${file}`, import.meta.url);
    server.addRoute('GET', route, async () => ({
      status: 200, body: {},
      headers: {
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
      },
      raw: {
        contentType: contentType + '; charset=utf-8',
        text: await readFile(asset, 'utf8'),
      },
    }), 'open');
  }
}

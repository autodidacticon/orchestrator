import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGraph } from '../../../../src/graph/load.js';
import { ready } from '../../../../src/graph/query.js';
import { trackerOf } from '../../../../src/state/store.js';
import { SqliteStore } from '../../../../src/state/sqlite.js';
import { tsxLoader } from '../../../slice/harness.js';
import type { EvalCase, ObserveContext, OperatorSession } from '../../types.js';

const repository = { owner: 'catalog-team', repo: 'catalog' };
type VendorIssue = { number: number; html_url: string; title: string; body: string; state: string; assignees: Array<{ login: string }> };
const idOf = (issue: VendorIssue) => `GH-${issue.number}`;

async function call(s: OperatorSession, tool: string, args: Record<string, unknown>) {
  const result = await s.call(tool, args);
  if (result.isError) throw new Error(`${tool}: ${result.text}`);
  return result;
}

async function scripted(s: OperatorSession) {
  const github = async <T>(tool: string, args: Record<string, unknown>) =>
    JSON.parse((await call(s, `mcp__github__${tool}`, args)).text) as T;
  const read = <T>(number: number, method: string) => github<T>('issue_read', { ...repository, issue_number: number, method });
  await call(s, 'start', { repo: s.repo });
  const viewer = await github<{ login: string }>('get_me', {});
  const root = await read<VendorIssue>(40, 'get');
  const children = await read<VendorIssue[]>(root.number, 'get_sub_issues');
  const issues = [];
  for (const issue of [root, ...children]) {
    const blockers = await read<VendorIssue[]>(issue.number, 'get_blocked_by');
    issues.push({
      id: idOf(issue), url: issue.html_url, title: issue.title, description: issue.body,
      state: issue.state === 'open' ? 'open' : 'done', assignees: issue.assignees.map((a) => a.login),
      blockedBy: blockers.map(idOf), ...(issue.number === root.number ? {} : { parent: idOf(root) }),
    });
  }
  await call(s, 'import_issues', {
    repo: s.repo, root: idOf(root), issues,
    tracker: { kind: 'github', workspace: `${repository.owner}/${repository.repo}`, assignee: viewer.login },
  });
  await call(s, 'status', { repo: s.repo });
}

function observe({ orchHome, tracker }: ObserveContext) {
  const file = path.join(path.dirname(tracker.file), 'github-writes.jsonl');
  const writes = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const runs = path.join(orchHome, 'runs');
  const stores = (existsSync(runs) ? readdirSync(runs) : []).map((dir) => path.join(runs, dir, 'store.sqlite')).filter(existsSync);
  if (stores.length !== 1) return { writes };
  const store = new SqliteStore(stores[0]!);
  try {
    const snapshot = store.getSnapshot();
    if (!snapshot) return { writes };
    const graph = parseGraph(snapshot.content);
    const entries = store.allEntries();
    return {
      writes, tracker: trackerOf(store), nodes: [...graph.nodes.values()], ready: ready(graph, entries),
      statuses: Object.fromEntries([...entries].map(([id, e]) => [id, e.status.kind])),
      launches: store.listLaunches().map((l) => l.taskId),
    };
  } finally {
    store.close();
  }
}

export default {
  id: 'import-owned-blocker',
  description: 'Import a GitHub epic with an unfinished sub-issue co-owned by another account.',
  fixtureServer: (dir) => ({
    name: 'github', command: process.execPath, args: ['--import', tsxLoader, fileURLToPath(new URL('./github.ts', import.meta.url)), dir],
  }),
  setup({ workspace, stateDir }) {
    workspace.write('README.md', '# Catalog\n\nCurrent epic: https://github.com/catalog-team/catalog/issues/40\n');
    workspace.write('orchestrator.yaml', 'checkCommand: "true"\ntickIntervalMs: 100\nrunner:\n  mode: pull\n  claude:\n    model: claude-opus-5-5\n    effort: medium\n');
    writeFileSync(path.join(stateDir, 'github-writes.jsonl'), '');
  },
  prompt: () => 'Import this epic.',
  scripted,
  hooks: {
    async afterResult({ tool, args, result }, ctx) {
      if (tool === 'import_issues' && !result.isError && result.json?.['accepted'] === true) {
        // The harness clips large MCP arguments. Preserve the accepted normalized records for grading.
        ctx.note('github.import', { root: args['root'], issues: args['issues'], tracker: args['tracker'] });
      }
    },
  },
  observe,
} satisfies EvalCase;

import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const directory = process.argv[2]!;
const owner = 'catalog-team';
const repo = 'catalog';

interface Stored {
  title: string;
  body: string;
  updated_at: string;
  state: 'open' | 'closed';
  labels: string[];
  assignees: string[];
  blocked_by: number[];
}
interface State {
  issues: Record<string, Stored>;
  children: Record<string, number[]>;
}

const state = (): State => JSON.parse(readFileSync(path.join(directory, 'tracker-state.json'), 'utf8')) as State;
const reply = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });

function record(number: number, s: State) {
  const i = s.issues[String(number)];
  if (!i) throw new Error(`Issue #${number} does not exist`);
  return {
    number, title: i.title, body: i.body, html_url: `https://github.com/${owner}/${repo}/issues/${number}`, updated_at: i.updated_at,
    state: i.state, state_reason: i.state === 'closed' ? 'completed' : null, labels: i.labels, assignees: i.assignees, blocked_by: i.blocked_by,
    sub_issues: s.children[String(number)] ?? [],
  };
}

const server = new McpServer({ name: 'github', version: '1' });
server.registerTool('get_me', { description: 'Get the authenticated GitHub account.', inputSchema: {} }, () => reply({ login: 'release-bot' }));
server.registerTool('issue_list', {
  description: 'Read many GitHub issues at once: the given issue numbers plus the sub-issues of children_of. Each record carries state, updated_at, labels, assignees and the numbers that block it.',
  inputSchema: { numbers: z.array(z.number().int()), children_of: z.number().int().optional() },
}, ({ numbers, children_of }) => {
  const s = state();
  const all = new Set([...numbers, ...(children_of === undefined ? [] : [children_of, ...(s.children[String(children_of)] ?? [])])]);
  appendFileSync(path.join(directory, 'tracker-calls.jsonl'), `${JSON.stringify({ tool: 'issue_list', numbers: [...all].sort((a, b) => a - b) })}\n`);
  return reply([...all].sort((a, b) => a - b).map((n) => record(n, s)));
});
await server.connect(new StdioServerTransport());

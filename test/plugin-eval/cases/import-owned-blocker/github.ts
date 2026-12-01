// Attempt-local GitHub issue tools. Replay the write journal when the stdio client reconnects.
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { FakeTracker } from '../../../slice/fake-tracker.js';

const directory = process.argv[2]!;
const journal = path.join(directory, 'github-writes.jsonl');
const tracker = new FakeTracker();
const titles = new Map([
  [40, 'Catalog release'], [41, 'Document the catalog'], [42, 'Publish the catalog'], [43, 'Approve the catalog format'],
]);
const owner = 'catalog-team';
const repo = 'catalog';
const login = 'release-bot';
tracker.issue('43').assignees = ['Release-Bot', 'format-maintainer'];

const location = { owner: z.literal(owner), repo: z.literal(repo), issue_number: z.number().int() };
const update = z.object({
  ...location, method: z.literal('update'), title: z.string().optional(), state: z.enum(['open', 'closed']).optional(),
  assignees: z.array(z.string()).optional(),
});
const comment = z.object({ ...location, body: z.string() });
type Write = { tool: 'issue_write'; args: z.infer<typeof update> } | { tool: 'add_issue_comment'; args: z.infer<typeof comment> };

function issue(number: number) {
  const title = titles.get(number);
  if (!title) throw new Error(`Issue #${number} does not exist`);
  const i = tracker.issue(String(number));
  return {
    number, title, body: `${title} for the next catalog release.\n\n## Acceptance criteria\n- ${title} for the release.\n`,
    html_url: `https://github.com/${owner}/${repo}/issues/${number}`,
    state: i.stateType === 'completed' ? 'closed' : 'open', state_reason: i.stateType === 'completed' ? 'completed' : null,
    labels: [], assignees: i.assignees.map((login) => ({ login })),
  };
}

function apply(write: Write) {
  const n = write.args.issue_number;
  issue(n);
  if (write.tool === 'add_issue_comment') return tracker.postComment(String(n), write.args.body);
  const { title, state, assignees } = write.args;
  const i = tracker.issue(String(n));
  if (title !== undefined) titles.set(n, title);
  if (assignees) i.assignees = [...assignees];
  if (state === 'closed') tracker.setState(String(n), 'done');
  if (state === 'open') i.stateType = 'unstarted';
  return issue(n);
}

const reply = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
function write(entry: Write) {
  appendFileSync(journal, JSON.stringify(entry) + '\n');
  return reply(apply(entry));
}
for (const line of readFileSync(journal, 'utf8').split('\n').filter(Boolean)) {
  const entry = JSON.parse(line) as Write;
  if (titles.has(entry.args.issue_number)) apply(entry);
}

const server = new McpServer({ name: 'github', version: '1' });
server.registerTool('get_me', { description: 'Get the authenticated GitHub account.', inputSchema: {} }, () => reply({ login }));
server.registerTool('issue_read', {
  description: 'Read a GitHub issue, its sub-issues, or the issues that block it. Lists contain every result.',
  inputSchema: { ...location, method: z.enum(['get', 'get_sub_issues', 'get_blocked_by']) },
}, ({ method, issue_number }) => {
  const record = issue(issue_number);
  if (method === 'get') return reply(record);
  const numbers = method === 'get_sub_issues' && issue_number === 40 ? [41, 42, 43]
    : method === 'get_blocked_by' && issue_number === 42 ? [43] : [];
  return reply(numbers.map(issue));
});
server.registerTool('issue_write', { description: 'Update a GitHub issue.', inputSchema: update.shape },
  (args) => write({ tool: 'issue_write', args }));
server.registerTool('add_issue_comment', { description: 'Post a comment on a GitHub issue.', inputSchema: comment.shape },
  (args) => write({ tool: 'add_issue_comment', args }));
await server.connect(new StdioServerTransport());

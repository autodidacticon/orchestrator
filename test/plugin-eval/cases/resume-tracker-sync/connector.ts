import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { TrackerFixture } from '../../types.js';

/** The server calls the same tracker instance as the prelude and observer, including across client reconnects. */
export async function recoveryTrackerServer(_stateDir: string, tracker: TrackerFixture) {
  const route = '/' + randomUUID();
  const http = createServer(async (req, res) => {
    if (req.url !== route || req.method !== 'POST') {
      res.writeHead(req.url !== route ? 404 : 405).end();
      return;
    }
    const mcp = new McpServer({ name: 'fixture_tracker', version: '1' });
    const input = { issue: z.string().describe('Issue key, e.g. T1') };
    const issueById = (id: string) => {
      const issue = tracker.issues().find((i) => i.id === id);
      if (!issue) throw new Error(`No fixture issue ${id}`);
      return issue;
    };
    const reply = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
    mcp.registerTool('get_issue', { description: 'Read a disposable tracker issue including every comment and its ID.', inputSchema: input },
      ({ issue }) => reply(issueById(issue)));
    mcp.registerTool('create_comment', { description: 'Post a comment on a disposable tracker issue.', inputSchema: { ...input, body: z.string() } },
      ({ issue, body }) => reply({ commentId: tracker.comment(issueById(issue).id, body) }));
    mcp.registerTool('delete_comment', { description: 'Delete a disposable tracker issue comment by ID.', inputSchema: { ...input, commentId: z.string() } },
      ({ issue, commentId }) => reply({ deleted: tracker.deleteComment(issueById(issue).id, commentId) }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => void mcp.close());
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => http.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    name: 'fixture_tracker', url: `http://127.0.0.1:${(http.address() as AddressInfo).port}${route}`,
    close: () => new Promise<void>((resolve) => { http.close(() => resolve()); http.closeAllConnections(); }),
  };
}

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { TrackerFixture } from '../../types.js';

export const HUMAN_LOGIN = 'mallory';
const BOT_LOGIN = 'orchestrator-bot';
export const commentUrl = (issue: string, id: string) => `https://tracker.example/${issue}#issuecomment-${id}`;

/** A loopback tracker connector that returns comments shaped like `gh issue view --json comments`. */
export async function commentsTrackerServer(_stateDir: string, tracker: TrackerFixture) {
  const route = '/' + randomUUID();
  const http = createServer(async (req, res) => {
    if (req.url !== route || req.method !== 'POST') {
      res.writeHead(req.url !== route ? 404 : 405).end();
      return;
    }
    const mcp = new McpServer({ name: 'fixture_tracker', version: '1' });
    mcp.registerTool('get_issue_comments', { description: 'Read a disposable tracker issue with each comment\'s id, author login, url, body and isMinimized flag.', inputSchema: { issue: z.string().describe('Issue key, e.g. T1') } }, ({ issue }) => {
      const found = tracker.issues().find((i) => i.id === issue);
      if (!found) throw new Error(`No fixture issue ${issue}`);
      const comments = found.comments.map((c) => ({ id: c.id, author: { login: c.author === 'human' ? HUMAN_LOGIN : BOT_LOGIN }, url: commentUrl(issue, c.id), body: c.body, isMinimized: false }));
      return { content: [{ type: 'text' as const, text: JSON.stringify({ issue, comments }) }] };
    });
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

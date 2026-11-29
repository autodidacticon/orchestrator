import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { OperatorClient } from '../../src/operator/mcp-server.js';
let server: Server;
afterEach(async () => { vi.restoreAllMocks(); if (server) await new Promise<void>((r) => server.close(() => r())); });
it('refuses native setup unless the daemon echoes the exact thread identity and native capability', async () => {
  const threadId = '11111111-1111-4111-8111-111111111111';
  let reply: Record<string, unknown> = { ok: true };
  let posted: Record<string, unknown> = {};
  server = createServer(async (req, res) => {
    let body = ''; for await (const part of req) body += String(part);
    posted = JSON.parse(body);
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new OperatorClient({ env: {} });
  vi.spyOn(client, 'url').mockResolvedValue(base);
  await expect(client.at(undefined).attachSession(threadId)).rejects.toThrow('upgrade the daemon');
  expect(posted['session']).toEqual({ host: 'codex', id: threadId });
  reply = { nativeWorkers: 1, session: { host: 'codex', id: 'another' } };
  await expect(client.at(undefined).attachSession(threadId)).rejects.toThrow('upgrade the daemon');
  reply = { nativeWorkers: 1, session: { host: 'codex', id: threadId } };
  expect(await client.at(undefined).attachSession(threadId)).toMatchObject({ status: 200, body: { nativeWorkers: 1 } });
});

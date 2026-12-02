// Each parent owns a separate MCP stdio lifetime and therefore a separate daemon attachment.
import { createRequire } from 'node:module';
import path from 'node:path';

export async function connectOperator(host, directory) {
  const require = createRequire(path.join(host, 'package.json'));
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'orchestrator-opencode-native', version: '1' });
  const transport = new StdioClientTransport({
    command: 'node', args: [path.join(host, 'bin/orchestrator.mjs'), 'mcp', '--repo', directory],
    cwd: directory, env: { ...process.env, ORCH_NATIVE_HOST: 'opencode' }, stderr: 'ignore',
  });
  await client.connect(transport);
  return {
    close: () => client.close(),
    async call(name, args) {
      const result = await client.callTool({ name, arguments: { ...args, repo: directory } });
      const response = JSON.parse(result.content[0].text);
      if (result.isError || response.status >= 400) {
        const error = new Error(response.error ?? response.code ?? name + ' refused');
        error.status = response.status;
        throw error;
      }
      return response;
    },
  };
}

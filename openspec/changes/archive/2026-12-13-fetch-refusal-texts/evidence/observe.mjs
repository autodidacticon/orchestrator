// Observe what this machine's git prints for local fake remotes, under LC_ALL=C with prompts off (as Origin runs it).
// Usage: node openspec/changes/archive/2026-12-13-fetch-refusal-texts/evidence/observe.mjs
// The HTTP server stands in for a host over https that answers 404 (the "repository not found" answer), 401 or 403.
import { execFile } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/nf/')) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Repository not found.');
  } else if (req.url.startsWith('/auth/')) {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' });
    res.end();
  } else {
    res.writeHead(403);
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const missing = path.join(mkdtempSync(path.join(tmpdir(), 'orch-observe-')), 'missing.git');
const env = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' };
const cases = [
  ['http 404', `http://127.0.0.1:${port}/nf/o/r.git`],
  ['http 401, no credential', `http://127.0.0.1:${port}/auth/o/r.git`],
  ['http 403', `http://127.0.0.1:${port}/x/o/r.git`],
  ['closed port', 'http://127.0.0.1:1/o/r.git'],
  ['missing local path', missing],
];
for (const [name, url] of cases) {
  const stderr = await new Promise((resolve) => execFile('git', ['ls-remote', url], { env }, (_err, _out, err) => resolve(err)));
  console.log(`== ${name}\n${stderr.replaceAll(String(port), 'PORT').replaceAll(missing, '<missing>')}`);
}
server.close();

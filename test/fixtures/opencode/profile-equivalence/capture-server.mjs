// A local stand-in for an OpenAI-compatible chat-completions endpoint (OpenRouter's wire shape). It records every
// request body to a JSONL file and answers with a canned SSE stream, so the installed `opencode` can be driven without
// any provider account or paid call. Task 4.4 of provider-profile-equivalence (see README.md beside this file).
//
// Usage: node capture-server.mjs <out.jsonl> [script.json]
// Prints `listening <port>` on stdout. `script.json` is an array of turns; turn i answers request i (the last one
// repeats). A turn is { reasoning?: string, reasoningDetails?: object[], text?: string, toolCall?: { name, arguments } }.
import { createServer } from 'node:http';
import { appendFileSync, readFileSync } from 'node:fs';

const [out, scriptFile] = process.argv.slice(2);
if (!out) throw new Error('usage: capture-server.mjs <out.jsonl> [script.json]');
const script = scriptFile ? JSON.parse(readFileSync(scriptFile, 'utf8')) : [{ text: 'OK' }];
let n = 0;

function chunk(res, delta, finish) {
  const body = { id: 'cap-1', object: 'chat.completion.chunk', created: 1, model: 'captured', provider: 'CapturedBackend', choices: [{ index: 0, delta, finish_reason: finish ?? null }] };
  res.write(`data: ${JSON.stringify(body)}\n\n`);
}

const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      body = raw;
    }
    appendFileSync(out, JSON.stringify({ method: req.method, url: req.url, headers: { 'content-type': req.headers['content-type'] }, body }) + '\n');
    if (req.method !== 'POST' || !/chat\/completions$/.test(req.url ?? '')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"not found"}}');
      return;
    }
    // OpenCode's title generator sends its own side request; answer it without consuming a scripted turn.
    const title = JSON.stringify(body?.messages?.[0] ?? '').includes('title generator');
    const turn = title ? { text: 'Probe title' } : script[Math.min(n++, script.length - 1)];
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    chunk(res, { role: 'assistant', content: '' });
    if (turn.reasoning) chunk(res, { reasoning: turn.reasoning, ...(turn.reasoningDetails ? { reasoning_details: turn.reasoningDetails } : {}) });
    if (turn.toolCall) {
      chunk(res, { tool_calls: [{ index: 0, id: 'call_cap_1', type: 'function', function: { name: turn.toolCall.name, arguments: '' } }] });
      chunk(res, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(turn.toolCall.arguments ?? {}) } }] });
      chunk(res, {}, 'tool_calls');
    } else {
      chunk(res, { content: turn.text ?? 'OK' });
      chunk(res, {}, 'stop');
    }
    res.write(`data: ${JSON.stringify({ id: 'cap-1', object: 'chat.completion.chunk', created: 1, model: 'captured', choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`listening ${server.address().port}\n`);
});

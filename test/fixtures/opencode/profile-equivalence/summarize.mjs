// Summarize probe.mjs output (stdin): per request, every body key but messages/tools, the tool names, and the
// non-system messages (truncated). Usage: node probe.mjs ... | node summarize.mjs
let s = '';
process.stdin.on('data', (d) => (s += d)).on('end', () => {
  const o = JSON.parse(s);
  console.log('exit', o.code, o.stderr.slice(-600));
  for (const r of o.requests) {
    const { messages = [], tools, ...rest } = r.body;
    console.log(JSON.stringify(rest), 'tools', (tools ?? []).map((t) => t.function?.name));
    console.log('  messages', JSON.stringify(messages.filter((m) => m.role !== 'system')).slice(0, 1200));
  }
});

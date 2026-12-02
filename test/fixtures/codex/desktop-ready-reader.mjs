// One invocation represents one parent tool call.
import { readFileSync, watchFile, unwatchFile } from 'node:fs';

const [snapshot, after, timeout] = process.argv.slice(2);
const prior = Number(after);
const result = await new Promise((resolve, reject) => {
  let timer;
  function cleanup() {
    clearTimeout(timer);
    unwatchFile(snapshot, inspect);
  }
  function check(expired) {
    try {
      const state = JSON.parse(readFileSync(snapshot, 'utf8'));
      if (state.cursor >= prior && state.batch.length) {
        cleanup();
        resolve({ status: 'batch', ...state });
      } else if (expired) {
        cleanup();
        resolve({ status: 'timeout', after: prior });
      }
    } catch (error) {
      cleanup();
      reject(error);
    }
  }
  function inspect() {
    check(false);
  }

  // Subscribe before inspecting. On reconnect, inspect even without a new
  // notification. Only the bounded tool invocation polls, never the model.
  watchFile(snapshot, { interval: 25 }, inspect);
  timer = setTimeout(() => check(true), Number(timeout));
  inspect();
});
console.log(JSON.stringify(result));

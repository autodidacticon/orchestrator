// The caller starts this short-lived process with the graph's parent directory as cwd.
// The kernel pins that directory across renames. Validate its physical location here,
// then open only a basename relative to cwd, refusing a symlink at the final component.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';

const [repo, name, limitText] = process.argv.slice(2);
const limit = Number(limitText);
if (!repo || !name || path.basename(name) !== name || !Number.isSafeInteger(limit) || limit < 1) process.exit(1);
const relative = path.relative(repo, process.cwd());
if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) process.exit(1);
const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
try {
  if (!fstatSync(fd).isFile()) process.exitCode = 1;
  else {
    // An extra byte distinguishes a full-sized graph from a growing or oversized file.
    const bytes = Buffer.alloc(limit + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (count === 0) break;
      used += count;
    }
    if (used > limit) process.exitCode = 2;
    else process.stdout.write(bytes.subarray(0, used));
  }
} finally {
  closeSync(fd);
}

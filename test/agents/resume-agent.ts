/**
 * A command-mode agent for the remote worker loop's tests: it records the commit its clone started at and the content of
 * `work.txt` there (one JSON line in $AGENT_LOG), changes nothing and reports nothing.
 * argv: <brief.json path> <taskId> <launchId>, filled by the loop's template substitution.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const [, taskId, launchId] = process.argv.slice(2) as [string, string, string];
const cwd = process.cwd();
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
const file = path.join(cwd, 'work.txt');
appendFileSync(process.env['AGENT_LOG']!, `${JSON.stringify({ taskId, launchId, head, work: existsSync(file) ? readFileSync(file, 'utf8') : null })}\n`);

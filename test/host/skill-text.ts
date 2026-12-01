import { readFileSync } from 'node:fs';
import path from 'node:path';

/** Read the entry point and the reference documents reachable from it for host contract checks. */
export function skillText(file: string): string {
  const entry = readFileSync(file, 'utf8');
  const references = new Set([...entry.matchAll(/\]\((references\/[^)]+\.md)\)/g)].map(match => match[1]!));
  return [entry, ...[...references].map(ref => readFileSync(path.join(path.dirname(file), ref), 'utf8'))].join('\n\n');
}

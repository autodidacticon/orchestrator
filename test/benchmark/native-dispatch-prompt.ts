import { readFileSync } from 'node:fs';
import path from 'node:path';

/** Copy a complete level-two section, including its heading, from the installed skill. */
function skillSection(skill: string, title: string): string {
  const headings = [...skill.matchAll(/^## ([^\r\n]+)\r?$/gm)];
  const matches = headings.filter(heading => heading[1] === title);
  if (matches.length !== 1) throw new Error(`Expected one installed work skill section named "${title}"`);
  const start = matches[0]!.index!;
  const end = headings.find(heading => heading.index! > start)?.index ?? skill.length;
  return skill.slice(start, end);
}

/** Inputs available to the this-session dispatcher after the host selects the destination. */
export function nativeDispatchPrompt(installedRoot: string, repo: string, capacity: number): string {
  const skill = readFileSync(path.join(installedRoot, 'skills/work/SKILL.md'), 'utf8');
  return [
    'The host selected this-session. Make the direct batch call below once with these exact arguments:',
    JSON.stringify({ repo, capacity, waitMs: 30_000 }),
    'Use these values in place of the example arguments. Spawn one fresh child per entry as instructed.',
    'End your turn after dispatch. The benchmark waits for publication and grades the automatic milestone.',
    skillSection(skill, 'Direct batch invocation'),
    skillSection(skill, 'Fresh child prompt'),
  ].join('\n\n');
}

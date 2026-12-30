import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { agyScratchPaths, composeAgyCommand } from '../../src/runner/agy.js';
import { composeCodexCommand } from '../../src/runner/codex.js';
import { ALLOWED_TOOLS_SLOT, DEFAULT_CLAUDE_COMMAND, DEFAULT_CODEX_COMMAND, DEFAULT_OPENCODE_COMMAND, fixedSlots, hasAllowedToolsSlot, hasEffortSlot, hasModelSlot, quoteRules, shellWord } from '../../src/runner/command.js';
import { composeOpenCodeCommand } from '../../src/runner/opencode.js';
import { SubprocessRunner, substitute } from '../../src/runner/subprocess.js';
import type { Launch } from '../../src/state/store.js';
import { detectToolchain } from '../../src/toolchain/detect.js';
import { BASE_RULES, rulesFor } from '../../src/toolchain/tools.js';

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/toolchains');
let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/**
 * The file's text once the command has written its line. The shell creates the file for `>` before `echo` writes,
 * so a file that exists can still be empty (openspec/changes/suite-flake-causes): wait for the newline `echo` ends with.
 */
async function waitForFile(file: string): Promise<string> {
  const deadline = Date.now() + 5000;
  const written = () => existsSync(file) && readFileSync(file, 'utf8').endsWith('\n');
  while (!written() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
  return readFileSync(file, 'utf8').trim();
}

/**
 * ORCH_TEST_REPRO=compose-partial-read holds `echo` 300ms after the shell has created the output file, the window
 * the old wait (file exists) read an empty file in.
 */
const slowWrite = (cmd: string) => (process.env['ORCH_TEST_REPRO'] === 'compose-partial-read' ? cmd.replace(/^echo (.*) > (\S+)$/, '{ sleep 0.3; echo $1; } > $2') : cmd);

// See specs/toolchain-discovery "Runner command composition".
describe('runner command composition', () => {
  it('fills the default template with the Node list in order, each rule double-quoted', async () => {
    const rules = [...BASE_RULES, ...rulesFor(await detectToolchain(path.join(fixtures, 'node-npm')))];
    const cmd = substitute(DEFAULT_CLAUDE_COMMAND, { mcpConfig: '/m.json', brief: '/b.md', allowedTools: quoteRules(rules), model: 'claude-opus-5-5', effort: 'medium' });
    expect(cmd).toBe(
      'claude -p --output-format json --mcp-config /m.json --strict-mcp-config --permission-mode acceptEdits --allowedTools "Bash(git:*)" "mcp__orchestrator__heartbeat" "mcp__orchestrator__report" "mcp__orchestrator__block" "mcp__orchestrator__prerequisite" "mcp__orchestrator__inbox" "mcp__orchestrator__log" "Bash(npm test:*)" "Bash(npm run:*)" "Bash(npm install:*)" "Bash(npm exec:*)" "Bash(node:*)" "Bash(npm ci:*)" "Bash(npx:*)" --model claude-opus-5-5 --effort medium --no-session-persistence < /b.md',
    );
    expect(cmd).not.toContain(ALLOWED_TOOLS_SLOT);
    expect(cmd).not.toMatch(/\{model\}|\{effort\}/);
  });

  it('quotes rules and recognises the slot', () => {
    expect(quoteRules(['a', 'b c'])).toBe('"a" "b c"');
    expect(quoteRules([])).toBe('');
    expect(hasAllowedToolsSlot(DEFAULT_CLAUDE_COMMAND)).toBe(true);
    expect(hasAllowedToolsSlot('claude -p --allowedTools "Bash(git:*)" < {brief}')).toBe(false);
    // See specs/model-selection "Runners and workers receive the values".
    expect(hasModelSlot(DEFAULT_CLAUDE_COMMAND)).toBe(true);
    expect(hasEffortSlot(DEFAULT_CLAUDE_COMMAND)).toBe(true);
    expect(hasModelSlot('claude -p {allowedTools} < {brief}')).toBe(false);
  });

  it('the subprocess runner fills the slot from its getter at spawn and runs a slot-less command verbatim', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-compose-'));
    dirs.push(dir);
    const worktree = path.join(dir, 'wt');
    mkdirSync(path.join(worktree, '.orchestrator'), { recursive: true });
    const launch = { launchId: 'L1', taskId: 'T1', attempt: 1, launchNo: 1, status: 'launching', token: 't', branch: 'task/T1/l1', worktree, baseSha: 'b', graphRev: 'r', createdAt: 1 } as unknown as Launch;
    let rules = ['Bash(git:*)', 'Bash(npm test:*)'];
    const withSlot = new SubprocessRunner({ command: () => slowWrite('echo {allowedTools} > {worktree}/.orchestrator/tools.txt'), allowedTools: () => rules, logDir: path.join(dir, 'logs') });
    await withSlot.spawn(launch, {});
    expect(await waitForFile(path.join(worktree, '.orchestrator', 'tools.txt'))).toBe('Bash(git:*) Bash(npm test:*)');
    rules = ['Bash(docker:*)'];
    const again = { ...launch, launchId: 'L2', worktree: path.join(dir, 'wt2') } as Launch;
    mkdirSync(path.join(again.worktree, '.orchestrator'), { recursive: true });
    await withSlot.spawn(again, {});
    expect(await waitForFile(path.join(again.worktree, '.orchestrator', 'tools.txt'))).toBe('Bash(docker:*)');
    const verbatim = new SubprocessRunner({ command: slowWrite('echo verbatim "{launchId}" > {worktree}/.orchestrator/out.txt'), allowedTools: () => rules, logDir: path.join(dir, 'logs') });
    const third = { ...launch, launchId: 'L3', worktree: path.join(dir, 'wt3') } as Launch;
    mkdirSync(path.join(third.worktree, '.orchestrator'), { recursive: true });
    await verbatim.spawn(third, {});
    expect(await waitForFile(path.join(third.worktree, '.orchestrator', 'out.txt'))).toBe('verbatim L3');
  });

  // One template per kind; the Codex one has no allow list. See specs/worker-runners "Codex runner command composition".
  it('fills the Codex template slots and has no allow-list slot', () => {
    expect(hasAllowedToolsSlot(DEFAULT_CODEX_COMMAND)).toBe(false);
    expect(hasModelSlot(DEFAULT_CODEX_COMMAND)).toBe(true);
    expect(hasEffortSlot(DEFAULT_CODEX_COMMAND)).toBe(true);
    const cmd = substitute(DEFAULT_CODEX_COMMAND, { worktree: '/wt', brief: '/wt/b.md', model: 'gpt-6-astra', effort: 'high', sandbox: 'workspace-write', ephemeral: '--ephemeral', ignoreUserConfig: '--ignore-user-config', codexOverrides: '-c x=1' });
    expect(cmd).toBe(`codex exec --json --ephemeral --ignore-user-config -C /wt -m gpt-6-astra -c model_reasoning_effort='"high"' -s workspace-write -c x=1 -o /wt/.orchestrator/last-message.txt - < /wt/b.md`);
    expect(cmd).not.toMatch(/\{\w+\}/);
  });

  // The third template: the effort travels in {variant}, the permissions in the per-launch config. See specs/worker-runners "OpenCode runner command composition".
  it('fills the OpenCode template slots and has no allow-list slot', () => {
    expect(hasAllowedToolsSlot(DEFAULT_OPENCODE_COMMAND)).toBe(false);
    expect(DEFAULT_OPENCODE_COMMAND).not.toContain(ALLOWED_TOOLS_SLOT);
    expect(hasModelSlot(DEFAULT_OPENCODE_COMMAND)).toBe(true);
    expect(hasEffortSlot(DEFAULT_OPENCODE_COMMAND)).toBe(true);
    const cmd = substitute(DEFAULT_OPENCODE_COMMAND, { brief: '/wt/b.md', model: 'opencode/big-pickle', pure: '--pure', variant: '--variant high' });
    expect(cmd).toBe('opencode run --format json --pure --print-logs --log-level WARN -m opencode/big-pickle --variant high < /wt/b.md');
    expect(cmd).not.toMatch(/\{\w+\}/);
  });

  it('every kind has its own template: only the Claude one carries the allow list', () => {
    expect([DEFAULT_CLAUDE_COMMAND, DEFAULT_CODEX_COMMAND, DEFAULT_OPENCODE_COMMAND].map(hasAllowedToolsSlot)).toEqual([true, false, false]);
    expect([DEFAULT_CLAUDE_COMMAND, DEFAULT_CODEX_COMMAND, DEFAULT_OPENCODE_COMMAND].every((t) => hasModelSlot(t) && hasEffortSlot(t))).toBe(true);
  });
});

/**
 * What `/bin/sh -c` hands the command's program: each argument, and what it reads on stdin. A shell function of the
 * program's name stands in for it, so the words are the shell's own parse of the composed command.
 */
function shellArgs(cmd: string, cwd: string, shell = '/bin/sh', env: Readonly<Record<string, string | undefined>> = {}): { args: string[]; stdin: string } {
  const program = /^(?:#[^\n]*\n)*(\S+)/.exec(cmd)![1]!;
  const childEnv = Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([, value]) => value !== undefined));
  const out = execFileSync(shell, ['-c', `${program}() { printf '%s\\000' "$@"; printf 'STDIN='; cat; }\n${cmd}`], { cwd, env: childEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const parts = out.split('\0');
  return { args: parts.slice(0, -1), stdin: parts.at(-1)!.replace(/^STDIN=/, '') };
}

/** The word after `flag` in `args`. */
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

// See specs/toolchain-discovery "Path slots reach the shell as one word". The defect: a daemon whose data directory lies
// under a path with a space composed `--mcp-config /Users/someone/My Projects/app/...`, which the shell split, so no
// launch started its agent.
describe('path slots reach the shell as one word', () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-slots-')));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const worktree = path.join(dir, 'My Projects', "owner's app", '.orchestrator-run', 'worktrees', 'L1');
  const orch = path.join(worktree, '.orchestrator');
  mkdirSync(orch, { recursive: true });
  writeFileSync(path.join(orch, 'brief.md'), 'the brief');
  writeFileSync(path.join(orch, 'work-prompt.md'), 'the loop prompt');
  const launch = { worktree, launchId: 'L1', taskId: 'T1', model: 'some-model', effort: 'high' as const };
  const agyPaths = agyScratchPaths(worktree, 'L1');
  mkdirSync(path.dirname(agyPaths.briefFile), { recursive: true });
  writeFileSync(agyPaths.briefFile, '{"event":"user"}');

  it('the Claude Code template, as the subprocess runner fills it, passes the MCP config and the brief whole', () => {
    const { args, stdin } = shellArgs(substitute(DEFAULT_CLAUDE_COMMAND, { ...fixedSlots(launch), allowedTools: quoteRules(['Bash(git:*)']) }), worktree);
    expect(args).toEqual(['-p', '--output-format', 'json', '--mcp-config', path.join(orch, 'mcp.json'), '--strict-mcp-config', '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash(git:*)', '--model', 'some-model', '--effort', 'high', '--no-session-persistence']);
    expect(stdin).toBe('the brief');
  });

  it('the Codex template passes the worktree, the last-message file and the brief whole, also with the work loop prompt', () => {
    const settings = { sandbox: 'workspace-write' as const, ephemeral: true, ignoreUserConfig: true };
    const shim = { command: 'node', args: ['/opt/orch/dist/agent/mcp-shim.js'] };
    const spawned = shellArgs(composeCodexCommand(launch, { settings, maxWaitMs: 60_000, shim }), worktree);
    expect(after(spawned.args, '-C')).toBe(worktree);
    expect(after(spawned.args, '-o')).toBe(path.join(orch, 'last-message.txt'));
    expect(spawned.args.at(-1)).toBe('-');
    expect(spawned.stdin).toBe('the brief');
    expect(shellArgs(composeCodexCommand(launch, { settings, maxWaitMs: 60_000, shim, brief: path.join(orch, 'work-prompt.md') }), worktree).stdin).toBe('the loop prompt');
  });

  it('the OpenCode template reads the brief whole, also with the work loop prompt', () => {
    const spawned = shellArgs(composeOpenCodeCommand(launch, { settings: { pure: true } }), worktree);
    expect(spawned.args).toEqual(['run', '--format', 'json', '--pure', '--print-logs', '--log-level', 'WARN', '-m', 'some-model', '--variant', 'high']);
    expect(spawned.stdin).toBe('the brief');
    expect(shellArgs(composeOpenCodeCommand(launch, { settings: { pure: true }, brief: path.join(orch, 'work-prompt.md') }), worktree).stdin).toBe('the loop prompt');
  });

  it('the agy template passes its own add-dir, settings and brief slots whole', () => {
    const settingsJson = JSON.stringify({ permissions: { allow: [`read_file(${worktree}/)`], deny: [] } });
    const { args, stdin } = shellArgs(composeAgyCommand(launch, { paths: agyPaths, settingsJson }), worktree);
    expect(after(args, '--add-dir')).toBe(agyPaths.addDir);
    expect(after(args, '--settings')).toBe(settingsJson);
    expect(stdin).toBe('{"event":"user"}');
  });

  it('a template that quotes a slot itself, or joins it to other text, gets the path with no quote added', () => {
    const odd = path.join(dir, 'odd "dir" $HOME `id` back\\slash');
    const template = `# the agent's command\nprog {worktree} "{worktree}" '{worktree}' {worktree}/x "{worktree}"/y --dir={worktree} "--brief={briefJson}" \\"{worktree}`;
    for (const wt of [worktree, odd]) {
      const json = path.join(wt, '.orchestrator', 'brief.json');
      expect(shellArgs(substitute(template, fixedSlots({ ...launch, worktree: wt })), dir).args).toEqual([wt, wt, wt, `${wt}/x`, `${wt}/y`, `--dir=${wt}`, `--brief=${json}`, `"${wt}`]);
    }
  });

  it('a slot after an escaped space, a line continuation, an empty slot, a here document or arithmetic, and one in a command substitution or a here document body, gets the quotes the shell reads there', () => {
    const odd = path.join(dir, 'odd "dir" $HOME `id` back\\slash');
    mkdirSync(path.join(odd, '.orchestrator'), { recursive: true });
    writeFileSync(path.join(odd, '.orchestrator', 'brief.md'), 'the brief');
    const template = [
      "# the agent's command",
      'prog <<EOF >&2',
      'say "it\'s',
      'EOF',
      ": {none}#c it's",
      'prog --label=run\\ #1 \\ #2 --tag=a\\',
      '#b "$(cat "{brief}")" "`cat "{brief}"`" $((1 << 2',
      ')) "$(echo $((1 << 2',
      ')))" {worktree} <<EOF \\',
      "#c it's",
      '{worktree} costs \\$1',
      'EOF',
    ].join('\n');
    const quotedDelimiter = "prog {worktree} <<'EOF'\n{worktree} costs $1\nEOF";
    for (const wt of [worktree, odd]) {
      const slots = { ...fixedSlots({ ...launch, worktree: wt }), none: '' };
      expect(shellArgs(substitute(template, slots), dir)).toEqual({ args: ['--label=run #1', ' #2', '--tag=a#b', 'the brief', 'the brief', '4', '4', wt], stdin: `${wt} costs $1\n` });
      expect(shellArgs(substitute(quotedDelimiter, slots), dir)).toEqual({ args: [wt], stdin: `${wt} costs $1\n` });
    }
  });

  it('a slot after a command substitution holding a quoted command substitution, or a redirection to or from a file named `case`, gets the quotes the shell reads there', () => {
    const odd = path.join(dir, 'odd "dir" $HOME `id` back\\slash');
    const template = [
      'prog "$(printf %s "$(printf %s "a)b")"; printf %s "{worktree}")" "$(printf %s "`printf %s "a)b"`"; printf %s "{worktree}")"',
      '"$(<case cat; printf %s "{worktree}")" "$(>|case :; printf %s "{worktree}")" {worktree}',
    ].join(' ');
    for (const wt of [worktree, odd]) {
      writeFileSync(path.join(dir, 'case'), 'in');
      expect(shellArgs(substitute(template, fixedSlots({ ...launch, worktree: wt })), dir).args).toEqual([`a)b${wt}`, `a)b${wt}`, `in${wt}`, wt, wt]);
    }
  });

  // EXTERNAL: macOS /bin/sh (bash 3.2) itself ends `$(` at a case pattern's `)`, so these two run under dash, the Debian and Ubuntu /bin/sh.
  it.skipIf(!existsSync('/bin/dash'))('a slot in a here document delimiter, or after a command substitution holding a case pattern, a comment, a here document or a case argument, gets the quotes the shell reads there', () => {
    const odd = path.join(dir, 'odd "dir" $HOME `id` back\\slash');
    const template = [
      "prog <<'{taskId}' >&2",
      'it\'s "{worktree}"',
      '{taskId}',
      'prog <<{tag} >&2',
      '{tag}',
      "prog <<'' >&2",
      'say "it\'s',
      '',
      `prog {worktree} "$(case run in run) printf '%s' "{brief}";; esac)" "$(printf %s "{worktree}" # a ) say "hi`,
      ')" "$(cat <<EOF',
      '{worktree}) "q',
      'EOF',
      ')" "$(printf %s case)" "{worktree}"',
    ].join('\n');
    for (const wt of [worktree, odd]) {
      expect(shellArgs(substitute(template, { ...fixedSlots({ ...launch, worktree: wt }), tag: shellWord('end$1') }), dir, '/bin/dash').args).toEqual([wt, path.join(wt, '.orchestrator', 'brief.md'), wt, `${wt}) "q`, 'case', wt]);
    }
  });

  it.skipIf(!existsSync('/bin/dash'))('a slot after a case with the word `case` or `esac` as its subject, a pattern or an argument, with a parenthesized pattern before a nested case, or with no patterns, gets the quotes the shell reads there', () => {
    const odd = path.join(dir, 'odd "dir" $HOME `id` back\\slash');
    const template = [
      'prog "$(case esac in other) printf esac;; *) printf %s "{worktree}";; esac)"',
      '"$(case run in x|esac) :;; run) printf %s "{worktree}";; esac)"',
      '"$(case run in x) :;; case) :;; run) printf %s "{worktree}";; esac)" {worktree}',
      '"$(case run in (x) case y in y) :;; esac;; run) printf %s "{worktree}";; esac)"',
      '"$(case run in esac)" {worktree}',
    ].join(' ');
    for (const wt of [worktree, odd]) {
      expect(shellArgs(substitute(template, fixedSlots({ ...launch, worktree: wt })), dir, '/bin/dash').args).toEqual([wt, wt, wt, wt, wt, '', wt]);
    }
  });

  it('a slot after a `#` in a parameter default or a here document whose delimiter continues on the next line, in a parameter default bare, quoted or in a here document with its variable unset or set, in a here document body closed by a delimiter holding a slot, unquoted in a quoted command substitution, or after text that is not ASCII, gets the quotes the shell reads there', () => {
    const odd = path.join(dir, 'odd "dir" $HOME `id` back\\slash');
    const bothQuotes = path.join(odd, "owner's app");
    const braces = path.join(bothQuotes, 'My } {x} Projects', 'L1');
    for (const wt of [odd, bothQuotes, braces]) {
      mkdirSync(path.join(wt, '.orchestrator'), { recursive: true });
      writeFileSync(path.join(wt, '.orchestrator', 'brief.md'), 'the brief');
    }
    const parameterSlots = 'prog ${OVERRIDE:-{worktree}} "${OVERRIDE:-{worktree}}" "${OVERRIDE:-\'{worktree}\'}" "${OVERRIDE:-"{worktree}"}" <<E\n${OVERRIDE:-{worktree}} ${OVERRIDE:-"{worktree}"} ${OVERRIDE:-\'{worktree}\'}\nE';
    const parameterDefault = 'prog >/dev/null ${LABEL:-release #1}; prog < "{brief}" "{worktree}" {worktree}';
    const continuedDelimiter = 'prog >/dev/null <<EO\\\nF\nbody "\nEOF\nprog < {brief} {worktree}';
    const notAscii = "# the agent's café ☕\nprog \"{worktree}\" {worktree} 'é {worktree}'";
    const delimiterSlot = 'prog {worktree} <<{tag}\n{worktree} costs \\$1\n{tag}';
    const strippedDelimiterSlot = 'prog {worktree} <<-{tag}\n\t{worktree} costs \\$1\n\t{tag}';
    for (const shell of ['/bin/sh', ...(existsSync('/bin/dash') ? ['/bin/dash'] : [])]) {
      for (const wt of [worktree, odd, bothQuotes, braces]) {
        const slots = { ...fixedSlots({ ...launch, worktree: wt }), tag: shellWord('end$1') };
        expect(shellArgs(substitute(parameterSlots, slots), dir, shell, { OVERRIDE: undefined })).toEqual({ args: [wt, wt, `'${wt}'`, wt], stdin: `${wt} ${wt} '${wt}'\n` });
        expect(shellArgs(substitute(parameterSlots, slots), dir, shell, { OVERRIDE: 'set' })).toEqual({ args: ['set', 'set', 'set', 'set'], stdin: 'set set set\n' });
        expect(shellArgs(substitute(parameterDefault, slots), dir, shell)).toEqual({ args: [wt, wt], stdin: 'the brief' });
        expect(shellArgs(substitute(continuedDelimiter, slots), dir, shell)).toEqual({ args: [wt], stdin: 'the brief' });
        expect(shellArgs(substitute(delimiterSlot, slots), dir, shell)).toEqual({ args: [wt], stdin: `${wt} costs $1\n` });
        expect(shellArgs(substitute(strippedDelimiterSlot, slots), dir, shell)).toEqual({ args: [wt], stdin: `${wt} costs $1\n` });
        expect(shellArgs(substitute('prog "$(printf %s {worktree})"', slots), dir, shell).args).toEqual([wt]);
        expect(shellArgs(substitute(notAscii, slots), dir, shell).args).toEqual([wt, wt, `é ${wt}`]);
      }
    }
  });

  it("a slot in `$'...'` gets the quotes /bin/sh reads there, a template with bash-only syntax gets the quotes bash reads, and one neither POSIX sh nor bash reads gets every value as written", () => {
    const escapes = path.join(dir, 'odd "dir" $HOME `id` back\\new', "owner's app");
    const dollarQuotes = execFileSync('/bin/sh', ['-c', "printf %s $'\\101'"], { encoding: 'utf8' }) === 'A';
    for (const wt of [worktree, escapes]) {
      const slots = fixedSlots({ ...launch, worktree: wt });
      expect(shellArgs(substitute("prog $'{worktree}'", slots), dir).args).toEqual([dollarQuotes ? wt : `$${wt}`]);
      expect(shellArgs(substitute('prog {worktree} $\'{worktree}\' <<< "{brief}"', slots), dir, '/bin/bash')).toEqual({ args: [wt, wt], stdin: `${path.join(wt, '.orchestrator', 'brief.md')}\n` });
      expect(substitute('prog "{worktree}" {worktree} (', slots)).toBe(`prog "${wt}" ${wt} (`);
    }
  });

  it('a path of shell-safe characters is filled as written', () => {
    const plain = { ...launch, worktree: '/srv/orch-run/worktrees/L1' };
    expect(substitute('prog --mcp-config {mcpConfig} -C "{worktree}" < {brief}', fixedSlots(plain))).toBe('prog --mcp-config /srv/orch-run/worktrees/L1/.orchestrator/mcp.json -C "/srv/orch-run/worktrees/L1" < /srv/orch-run/worktrees/L1/.orchestrator/brief.md');
  });
});

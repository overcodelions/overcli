// Runs the real shells on a real PTY: what these scripts have to get right is
// how bash and zsh behave, which a fake would only repeat back.

import { spawn as ptySpawn } from 'node-pty';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BlockTracker } from './terminalBlocks';
import { PtyManager, type PtySpawn } from '../main/ptyManager';
import { markedEnvironment, writeShellIntegration } from '../main/shellIntegration';

let root: string;
let manager: PtyManager | null;
let exited: boolean;
let screen: () => string[];
let folders: string[];
let tracker: BlockTracker;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli shell-'));
  fs.mkdirSync(path.join(root, 'home'));
  writeShellIntegration(path.join(root, 'integration'));
  manager = null;
  exited = true;
});

afterEach(async () => {
  manager?.closeAll();
  // A shell writes its history as it goes, into the folder about to be removed.
  await until(() => exited, () => 'the shell to exit');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const home = (name: string, text: string) => fs.writeFileSync(path.join(root, 'home', name), text);

async function until(check: () => boolean, what: () => string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what()}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/// Types each entry at a fresh prompt and returns the blocks that came of it.
async function run(shell: string, inputs: string[], env: NodeJS.ProcessEnv = {}) {
  const term = new Terminal({ cols: 60, rows: 20, allowProposedApi: true });
  screen = () => {
    const { active } = term.buffer;
    return Array.from({ length: term.rows }, (_, i) => active.getLine(active.baseY + i)?.translateToString(true).trimEnd() ?? '');
  };
  let raw = '';
  manager = new PtyManager({
    spawn: ptySpawn as unknown as PtySpawn,
    integrationDir: path.join(root, 'integration'),
    env: { PATH: process.env.PATH, HOME: path.join(root, 'home'), SHELL: shell, LANG: 'en_US.UTF-8', ...env },
    emit: (e) => {
      if (e.type === 'terminalExit') exited = true;
      if (e.type !== 'terminalData') return;
      raw += e.data;
      term.write(e.data);
    },
  });
  exited = false;
  const session = manager.create({ cwd: root, cols: 60, rows: 20 });
  tracker = new BlockTracker(term, session.markKey!);
  const prompts = () => raw.split(`6973;${session.markKey};P`).length - 1;
  for (const [i, input] of [...inputs, null].entries()) {
    await until(
      () => prompts() > i,
      () => JSON.stringify(raw),
    );
    // The mark comes just before the prompt; typing waits for it to be drawn.
    await new Promise((r) => setTimeout(r, 120));
    if (input !== null) manager.write(session.id, `${input}\r`);
  }
  await new Promise<void>((r) => term.write('', r));
  folders = tracker.rows().map(({ block }) => block.folder);
  return tracker.rows().map(({ block }) => ({
    command: tracker.text(block.id, 'command'),
    output: tracker.text(block.id, 'output'),
    exitCode: block.exitCode,
  }));
}


const shells = ['/bin/bash', '/bin/zsh'].filter((s) => process.platform !== 'win32' && fs.existsSync(s));

describe.each(shells)('%s', (shell) => {
  it('gives each command its own block, with its output and exit code', async () => {
    const blocks = await run(shell, ['echo one', '', 'printf "a\\nb\\n" | cat', 'false', 'true']);
    expect(blocks).toEqual([
      { command: 'echo one', output: 'one', exitCode: 0 },
      { command: 'printf "a\\nb\\n" | cat', output: 'a\nb', exitCode: 0 },
      { command: 'false', output: '', exitCode: 1 },
      { command: 'true', output: '', exitCode: 0 },
    ]);
  }, 20_000);

  it('handles subshells, wrapped output and output with no newline', async () => {
    const long = 'x'.repeat(150);
    const blocks = await run(shell, ['( echo sub )', `echo ${long}`, 'printf partial', 'echo after']);
    expect(blocks).toEqual([
      { command: '( echo sub )', output: 'sub', exitCode: 0 },
      { command: `echo ${long}`, output: long, exitCode: 0 },
      { command: 'printf partial', output: 'partial', exitCode: 0 },
      { command: 'echo after', output: 'after', exitCode: 0 },
    ]);
  }, 20_000);

  it('leaves one blank line either side of the output, but not after an empty one or a clear', async () => {
    await run(shell, ['echo one', '', 'clear', 'echo two']);
    // What is on screen after the clear.
    expect(screen()[0]).toMatch(/echo two$/);
    expect(screen().slice(1, 4)).toEqual(['', 'two', '']);
    expect(screen()[4]).not.toBe('');
  }, 20_000);

  it('says which folder each command ran in', async () => {
    fs.mkdirSync(path.join(root, 'two words'));
    await run(shell, ['cd "two words"', 'cd', 'true']);
    expect(folders).toEqual([path.basename(root), 'two words', '~']);
  }, 20_000);

  it('can read back what is being typed, and that a clear line is empty', async () => {
    home('.zshrc', "PROMPT='acme> '\n");
    await run(shell, ['echo one']);
    const { id } = manager!.list()[0]!;
    const typed = () => JSON.stringify(tracker.typed());
    manager!.write(id, 'echo  two w');
    await until(() => typed() === '{"text":"echo  two w","after":""}', typed);
    manager!.write(id, '\x1b[D\x1b[D');
    await until(() => typed() === '{"text":"echo  two","after":" w"}', typed);
    manager!.write(id, '\x05\x15');
    await until(() => typed() === '{"text":"","after":""}', typed);
    // A history search takes the line over; it isn't a command being typed.
    manager!.write(id, '\x12one');
    await until(() => tracker.typed() === null || !tracker.typed()!.text.startsWith('one'), typed);
    // Long enough to wrap.
    manager!.write(id, `\x07\x05\x15echo ${'y'.repeat(90)}`);
    await until(() => tracker.typed()?.text === `echo ${'y'.repeat(90)}`, typed);
  }, 20_000);

  it('keeps a command typed over several lines together', async () => {
    const blocks = await run(shell, ['echo a \\\r  b']);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.command.replace(/\\\n/g, '').replace(/\s+/g, ' ')).toBe('echo a b');
    expect(blocks[0]!.output).toBe('a b');
  }, 20_000);

  it('never writes a mark into a redirected file, or hands the key to a program', async () => {
    const blocks = await run(shell, ['{ echo in; echo file; } > out.txt', 'env | grep -c OVERCLI_']);
    expect(fs.readFileSync(path.join(root, 'out.txt'), 'utf8')).toBe('in\nfile\n');
    expect(blocks[1]!.output).toBe('0');
  }, 20_000);
});

/// Whether the machine's own startup files make PROMPT_COMMAND a list, which is
/// then lost to any shell started from this one.
function promptCommandIsList(): boolean {
  // The system script does nothing without a real TERM, so match the terminal's.
  const env = {
    PATH: process.env.PATH,
    HOME: os.tmpdir(),
    TERM: 'xterm-256color',
    PROMPT_COMMAND: ':',
  };
  const res = spawnSync('/bin/bash', ['-lic', 'declare -p PROMPT_COMMAND'], { env, encoding: 'utf8' });
  return /^declare -a/m.test(res.stdout ?? '');
}

describe.skipIf(!shells.includes('/bin/bash'))('bash startup files', () => {
  it('loads the login profile and leaves its prompt hooks and DEBUG trap working', async () => {
    home(
      '.bash_profile',
      `export FROM_PROFILE=yes\nPS1='acme$ '\nPROMPT_COMMAND="seen=\\$?; $PROMPT_COMMAND"\ntrap 'last=$BASH_COMMAND' DEBUG\n`,
    );
    const blocks = await run('/bin/bash', ['echo $FROM_PROFILE', 'false', 'echo $seen', '', 'echo "$last"']);
    expect(blocks.map((b) => b.output)).toEqual(['yes', '', '1', 'echo "$last"']);
  }, 20_000);

  it.each([
    ['', ''],
    [', and PROMPT_COMMAND is a list', 'theirs_too() { :; }\nPROMPT_COMMAND+=(theirs_too)\n'],
  ])('works through bash-preexec when the profile loads it, without breaking it%s', async (_name, first) => {
    // The parts of bash-preexec that matter: it takes the DEBUG trap at the
    // first prompt, and gives up on a command if anything in PROMPT_COMMAND
    // runs after its own last step.
    home(
      '.bash_profile',
      `${first}__bp_on=
__bp_precmd_invoke_cmd() { local s=$? f; for f in "\${precmd_functions[@]}"; do (exit $s); $f; done; }
__bp_interactive_mode() { __bp_on=1; }
__bp_preexec_invoke_exec() {
  __last=$1
  [[ -n $__bp_on ]] || return 0
  __bp_on=
  [[ $'\\n'"$PROMPT_COMMAND"$'\\n' == *$'\\n'"$BASH_COMMAND"$'\\n'* ]] && return 0
  local f; for f in "\${preexec_functions[@]}"; do $f "$BASH_COMMAND"; done
}
__bp_install() {
  [[ $PROMPT_COMMAND == *__bp_precmd_invoke_cmd* ]] && return 1
  trap '__bp_preexec_invoke_exec "$_"' DEBUG
  PROMPT_COMMAND=$'__bp_precmd_invoke_cmd\\n__bp_interactive_mode'
  __bp_precmd_invoke_cmd
  __bp_interactive_mode
}
PROMPT_COMMAND+=$'\\ntrap - DEBUG\\n__bp_install\\ntrap - DEBUG\\n__bp_install' # loaded twice
theirs() { [[ $1 == trap* ]] || seen="$seen<$1>"; }
fussy() { : "\${__last:?}"; } # as Kiro's is, about an empty $_
preexec_functions=(fussy theirs)
:
`,
    );
    const blocks = await run('/bin/bash', ['echo one', 'false', '( echo sub )', '', 'x=1', 'echo "$seen"']);
    expect(blocks).toEqual([
      { command: 'echo one', output: 'one', exitCode: 0 },
      { command: 'false', output: '', exitCode: 1 },
      { command: '( echo sub )', output: 'sub', exitCode: 0 },
      { command: 'x=1', output: '', exitCode: 0 },
      { command: 'echo "$seen"', output: '<echo one><false><x=1><echo "$seen">', exitCode: 0 },
    ]);
  }, 20_000);

  it.skipIf(shells.includes('/bin/bash') && promptCommandIsList())('is still a login shell, and works when the profile swaps itself for another one', async () => {
    home('.bash_profile', `if [ -z "$WRAPPED" ]; then export WRAPPED=1; exec /bin/bash --login; fi\n`);
    const blocks = await run('/bin/bash', ['shopt -q login_shell && echo login', 'echo two']);
    expect(blocks.map((b) => b.output)).toEqual(['login', 'two']);
  }, 20_000);

  it('blocks the first command even when the profile adds prompt hooks of its own', async () => {
    home('.bash_profile', `mine() { n=$((n + 1)); }\nPROMPT_COMMAND="mine; $PROMPT_COMMAND; mine"\n`);
    const blocks = await run('/bin/bash', ['echo one', '', 'echo $n']);
    expect(blocks.map((b) => [b.command, b.output])).toEqual([['echo one', 'one'], ['echo $n', '6']]);
  }, 20_000);

  it('survives something being added after its own prompt hook', async () => {
    const blocks = await run('/bin/bash', ['PROMPT_COMMAND="$PROMPT_COMMAND; :"', 'echo skipped', '', 'echo back']);
    expect(blocks[blocks.length - 1]).toEqual({ command: 'echo back', output: 'back', exitCode: 0 });
    expect(blocks.some((b) => b.command === '' || b.command === ':')).toBe(false);
  }, 20_000);

  it('reads the screen for a command kept out of history, rather than reporting the one before', async () => {
    home('.bash_profile', 'HISTCONTROL=ignoreboth\n');
    const blocks = await run('/bin/bash', ['echo one', ' echo two && echo three', 'echo one']);
    expect(blocks.map((b) => b.command)).toEqual(['echo one', 'echo two && echo three', 'echo one']);
  }, 20_000);
});

describe.skipIf(!shells.includes('/bin/zsh'))('zsh startup files', () => {
  it('reads the user files in order, from their own ZDOTDIR when set', async () => {
    const dir = path.join(root, 'zfiles');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '.zshenv'), 'order=env\n');
    fs.writeFileSync(path.join(dir, '.zprofile'), 'order+=,profile\n');
    fs.writeFileSync(path.join(dir, '.zshrc'), 'order+=,rc\nprecmd() { seen=$? }\n');
    const blocks = await run(
      '/bin/zsh',
      ['echo $order', 'false', 'echo $seen', '[[ $ZDOTDIR == */zfiles ]] && echo same'],
      { ZDOTDIR: dir },
    );
    expect(blocks.map((b) => b.output)).toEqual(['env,profile,rc', '', '1', 'same']);
  }, 20_000);
});

describe('markedEnvironment', () => {
  const opts = { dir: '/data/si', key: 'k', platform: 'darwin' as const };
  it('leaves shells it has no script for alone', () => {
    expect(markedEnvironment('fish', {}, opts)).toBeNull();
    expect(markedEnvironment('bash', {}, { ...opts, platform: 'win32' })).toBeNull();
  });
});

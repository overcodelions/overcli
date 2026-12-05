// Codex, held to a worker's limits call by call, the way Claude is.
//
// Claude asks overcli about each tool call it isn't already allowed to make
// (its permission prompt tool), so overcli's rules decide. Codex has no such
// prompt, only its own operating-system sandbox, which in a container needs
// user namespaces Docker refuses: with it, Codex ran no shell command there.
// Codex does have hooks: a PreToolUse hook sees every shell command and MCP
// call before it runs, and can refuse it. Set as a managed hook in
// /etc/codex/requirements.toml (the server image ships one, deploy/codex/),
// it runs for every Codex run without anyone trusting it first, and no user
// or repo can turn it off.
//
// So on a host with that hook, overcli runs Codex without its sandbox, and
// the hook asks overcli's permission broker about each call: the same broker
// and the same rules Claude's calls go through (runner.ts). The hook's
// wrapper refuses any call it couldn't get an answer for, since Codex itself
// lets a call through when a hook crashes or times out (checked).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isReadOnlyBashCommand, ruleCovers, splitCommands, words } from './permissionPolicy';
import type { PermissionMode } from '../shared/types';

export const CODEX_GATE_REQUIREMENTS = '/etc/codex/requirements.toml';
export const CODEX_GATE_HOOK = '/opt/overcli/codex-hook';
/// In the managed requirements file, so a requirements file someone else
/// wrote isn't taken for ours.
export const CODEX_GATE_MARKER = 'overcli-codex-gate';

let installed: boolean | undefined;

/// Whether this host's Codex runs overcli's gate hook: the managed
/// requirements file names it and the hook is there to run. Checked once.
/// `OVERCLI_CODEX_GATE=off` turns the gate off (Codex then keeps its sandbox).
export function codexGateInstalled(
  paths: { requirements: string; hook: string } = { requirements: CODEX_GATE_REQUIREMENTS, hook: CODEX_GATE_HOOK },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.OVERCLI_CODEX_GATE?.trim().toLowerCase() === 'off') return false;
  const cached = paths.requirements === CODEX_GATE_REQUIREMENTS && paths.hook === CODEX_GATE_HOOK ? installed : undefined;
  if (cached !== undefined) return cached;
  let ok = false;
  try {
    ok = fs.readFileSync(paths.requirements, 'utf-8').includes(CODEX_GATE_MARKER);
    if (ok) fs.accessSync(paths.hook, fs.constants.X_OK);
  } catch {
    ok = false;
  }
  if (paths.requirements === CODEX_GATE_REQUIREMENTS && paths.hook === CODEX_GATE_HOOK) installed = ok;
  return ok;
}

/// A call as overcli's rules name it: Claude's tool names and inputs.
export interface GateCall {
  toolName: string;
  input: Record<string, unknown>;
}

/// Codex's own tools that act on nothing outside the conversation: its plan,
/// questions to the person, images it was given, its goals, MCP resource
/// reads, and sub-agents (whose own calls come through this gate too).
const CODEX_INTERNAL_TOOLS = new Set([
  'update_plan',
  'request_user_input',
  'view_image',
  'get_goal',
  'create_goal',
  'update_goal',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'spawn_agent',
  'Agent',
  'send_input',
  'wait',
  'close_agent',
  'resume_agent',
  'multi_agent_v1',
]);

/// The files an `apply_patch` touches, from its patch text.
export function patchTargets(patch: string): Array<{ op: 'add' | 'update' | 'delete' | 'move'; path: string }> {
  const out: Array<{ op: 'add' | 'update' | 'delete' | 'move'; path: string }> = [];
  for (const line of patch.split('\n')) {
    const m = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+?)\s*$/.exec(line);
    if (!m) continue;
    const op = m[1] === 'Add File' ? 'add' : m[1] === 'Update File' ? 'update' : m[1] === 'Delete File' ? 'delete' : 'move';
    out.push({ op, path: m[2] });
  }
  return out;
}

/// A Codex hook call as the calls overcli's rules decide: a shell command is
/// Bash, an edit is Edit/Write per file (a delete is the `rm` it amounts to),
/// an MCP call keeps its `mcp__server__tool` name. 'internal' for Codex's own
/// tools; anything else goes on by its own name, to be asked about.
export function codexHookCalls(toolName: string, toolInput: unknown, cwd: string): GateCall[] | 'internal' {
  const input = (toolInput && typeof toolInput === 'object' ? toolInput : {}) as Record<string, unknown>;
  if (CODEX_INTERNAL_TOOLS.has(toolName)) return 'internal';
  if (toolName === 'Bash') return [{ toolName: 'Bash', input: { command: String(input.command ?? '') } }];
  if (toolName === 'apply_patch' || toolName === 'Edit' || toolName === 'Write') {
    const targets = patchTargets(String(input.command ?? ''));
    if (!targets.length) return [{ toolName: 'apply_patch', input }];
    return targets.map((t) => {
      const file = path.resolve(cwd, t.path);
      if (t.op === 'delete') return { toolName: 'Bash', input: { command: `rm -- ${JSON.stringify(file)}` } };
      return { toolName: t.op === 'update' ? 'Edit' : 'Write', input: { file_path: file } };
    });
  }
  return [{ toolName, input }];
}

export type GateVerdict = 'allow' | 'deny' | 'ask';

/// Programs that run commands they read from their input. Codex's shell can
/// keep a command running and type into it later (`write_stdin`), and no
/// hook sees what it types: so a program that would take those keystrokes as
/// commands mustn't start. One given its own script or command is fine, and
/// so is one whose input is a file (`psql < q.sql`): it reads to the end and
/// stops, and nothing typed later reaches it.
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'csh', 'tcsh', 'ash', 'busybox']);
const INTERPRETERS = /^(python\d*(\.\d+)?|node(js)?|deno|bun|ruby|irb|perl|php|lua(jit)?|julia|ghci|scala|clojure|guile|tclsh|wish|R|jshell|groovysh|erl|iex|elixir|ocaml|swift|osascript)$/;
const DB_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'redis-cli', 'mongo', 'mongosh', 'cqlsh', 'clickhouse-client', 'sqlcmd', 'duckdb']);
/// Never: a remote or raised session takes whatever is typed into it.
const ALWAYS_INTERACTIVE = new Set(['ssh', 'telnet', 'nc', 'ncat', 'netcat', 'socat', 'ftp', 'sftp', 'lftp', 'sudo', 'su', 'doas', 'gdb', 'lldb', 'expect', 'script', 'screen', 'tmux']);
const WRAPPERS = new Set(['env', 'exec', 'nohup', 'time', 'command', 'builtin', 'nice', 'ionice', 'stdbuf', 'timeout', 'setsid', 'unbuffer']);
/// How deep the check follows a command that runs another one (`bash -c`,
/// `eval`, `xargs`, `find -exec`). Deeper than this is refused: real
/// commands don't nest that far, and each level is another pass.
const NESTING_CAP = 3;

/// Programs that run what they read on their input as commands, given no
/// input of their own (a pipe or a `<`): typed-in lines would run unchecked.
const STDIN_RUNNERS = new Set(['xargs', 'parallel']);
/// What xargs may run on lines it reads from the terminal: programs that only
/// read, whatever arguments are typed after them. Not `sort` (`-o` writes),
/// `rg` (`--pre` runs a program), `sed`, `awk` or `file` (`-C` writes).
const XARGS_READERS = new Set(['cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'ls', 'stat', 'du', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'shasum', 'cksum', 'basename', 'dirname', 'realpath', 'readlink', 'echo', 'nl', 'diff', 'cmp']);
/// xargs's options whose value is the next word, unless it's in the same one
/// (`-I {}`, `-n1`).
const XARGS_VALUED = 'IJLnsPdEaRS';
const XARGS_VALUED_LONG = /^--(arg-file|delimiter|max-args|max-lines|max-chars|max-procs|process-slot-var)$/;
const AWKS = new Set(['awk', 'gawk', 'mawk', 'nawk']);
/// An awk program that runs commands: `system()`, a pipe from one, a
/// two-way one. A print into one is `awkPrintsToCommand`.
const AWK_RUNS = /\bsystem\s*\(|\|\s*getline|\|&/;
/// The longest shell script, and the most variables `read` fills, the check
/// below looks through. It runs in the main process on every shell call, so
/// what it does is bounded; a script past either is taken to run what it
/// reads, and refused.
const SCRIPT_CAP = 16_384;
const READ_VARS_CAP = 64;
/// A script's words and its separators, quotes kept whole. Each alternative
/// starts on a different character, so matching is linear.
const SCRIPT_TOKENS = /'[^']*'|"(?:[^"\\]|\\.)*"|[;&|(){}\n]|[^\s;&|(){}'"]+/g;
const SCRIPT_SEPARATOR = /^[;&|(){}\n]$/;
const NAME = /^[A-Za-z_]\w*$/;

/// A shell script that runs what it reads: `read` then `eval`, `source` or a
/// shell, or a variable a `read` may fill run as a command (`read x; $x`).
function shellRunsWhatItReads(script: string): boolean {
  if (!/\bread\b/.test(script)) return false;
  if (script.length > SCRIPT_CAP) return true;
  if (/\b(eval|source)\b|(^|[\s;|&(])\.\s|\b(ba|z|k|da)?sh\b/.test(script)) return true;
  // Every name after a `read`, up to the end of its command, is taken as a
  // variable it fills, an option's value included: more than it fills, never
  // less. One pass over the tokens, where following each `read`'s options
  // from where it stood took one pass per `read` (RRW-perf-gate-scan-quadratic).
  // `REPLY` too, which a `read` given no names fills.
  const vars = new Set<string>(['REPLY']);
  let inRead = false;
  for (const token of script.match(SCRIPT_TOKENS) ?? []) {
    if (token === 'read') inRead = true;
    else if (SCRIPT_SEPARATOR.test(token)) inRead = false;
    else if (inRead && NAME.test(token)) vars.add(token);
    if (vars.size > READ_VARS_CAP) return true;
  }
  // One pattern for every name, so the script is searched once.
  return new RegExp(`(^|[;&|({]|\\bdo|\\bthen|\\belse)\\s*"?\\$\\{?(?:${[...vars].join('|')})\\b`).test(script);
}

/// Whether an awk program prints into a command (`print … | "sh"`): a `|`
/// after a print within one statement. Looked for statement by statement, so
/// the program is read once, not once from each `print`.
function awkPrintsToCommand(script: string): boolean {
  for (const statement of script.split(/[;}]/)) {
    const m = /\bprintf?\b/.exec(statement);
    if (m && statement.includes('|', m.index + m[0].length)) return true;
  }
  return false;
}

const LINE_BREAK = /[\n\r\u2028\u2029]/;
const SED_FLAG = /[gpiImM0-9]/;
/// GNU sed's `e`, which runs the pattern space as a command: on its own, or a
/// flag on an `s` (`s/x/y/e`). For each `s`, where its delimiter comes next
/// (twice, on the same line) is read from a table built right to left, not
/// searched for forward from every `s`: one pass over the script.
function sedRuns(script: string): boolean {
  if (/(^|[;\n}])\s*e(\s|;|$)/.test(script)) return true;
  const n = script.length;
  // Where the run of flags starting at each place ends.
  const flagsEnd = new Int32Array(n + 1);
  flagsEnd[n] = n;
  for (let p = n - 1; p >= 0; p--) flagsEnd[p] = SED_FLAG.test(script[p]) ? flagsEnd[p + 1] : p;
  // The three nearest places right of here each character is at.
  const nearest = new Map<string, number[]>();
  let lineEnd = n;
  for (let i = n - 1; i >= 0; i--) {
    const c = script[i];
    if (c === 's' && i + 1 < n && !LINE_BREAK.test(script[i + 1])) {
      const [, close] = (nearest.get(script[i + 1]) ?? []).filter((p) => p > i + 1);
      if (close !== undefined && close < lineEnd && script[flagsEnd[close + 1]] === 'e') return true;
    }
    if (LINE_BREAK.test(c)) lineEnd = i;
    const at = nearest.get(c) ?? [];
    at.unshift(i);
    if (at.length > 3) at.pop();
    nearest.set(c, at);
  }
  return false;
}

const STDIN_PATHS = new Set(['-', '/dev/stdin', '/dev/fd/0', '/proc/self/fd/0', '/dev/tty']);
/// An operand that is the program's own input, or a process substitution
/// whose input is (`<(cat)`): not a file of its own.
const isStdinOperand = (a: string) => STDIN_PATHS.has(a) || a.startsWith('<(');
/// A `<` target that may be the terminal, not a file: another descriptor
/// (`<&0`), a device (`/dev/pts/0`, `/proc/1/fd/0`), or a path only known
/// when the line runs (`< $TTY`).
const mayBeTerminal = (target: string) =>
  target.startsWith('(') || isStdinOperand(target) || (target.startsWith('&') && target !== '&-') ||
  (/^\/(dev|proc)\//.test(target) && target !== '/dev/null' && target !== '/dev/zero') || /[$`]/.test(target);

/// Interpreter code given on the command line (`-c`, `-e`) that reads its
/// input and runs what it read.
const CODE_READS_STDIN = /\bsys\.stdin\b|<STDIN>|<>|\bprocess\.stdin\b|\$stdin\b|\bSTDIN\b|\bARGF\b|\bgets\b|\binput\s*\(|\breadline\b|\bio\.read\b|\/dev\/stdin|readFileSync\(\s*0\b|\bfileinput\b/;
/// More ways code names its own input: descriptor 0 (`open(0)`,
/// `os.read(0, …)`, `fdopen(0)`), the terminal, or `stdin` under any name
/// (`Deno.stdin`, `io.stdin`, `php://stdin`).
const CODE_READS_FD0 = /\bstdin\b|\b(open|fdopen|os\.read|IO\.new|IO\.sysopen|readSync)\s*\(\s*0\b|\/dev\/(tty|fd\/0)\b|\/proc\/self\/fd\/0\b|\braw_input\b/i;
/// Code that starts a prompt of its own, which runs what's typed into it
/// (`code.interact()`, `pdb`, `breakpoint()`, `binding.irb`, `repl.start()`).
const CODE_PROMPTS = /\bcode\.interact\b|\bInteractive(Console|Interpreter)\b|\bi?pdb\b|\bbreakpoint\s*\(|\bIPython\b|\brepl\b["')\s]*\.start\b|\bbinding\.(irb|pry)\b|\b(IRB|Pry)\.start\b|\bdebug\.debug\b/;
const CODE_RUNS = /\b(exec|eval|system|popen|spawn|spawnSync|execSync|execFileSync|subprocess|Function|load|loadstring|dofile|passthru|shell_exec|proc_open|instance_eval|class_eval)\b|`|%x\{|\bopen\s*\(\s*["']?\|/;

/// How an interpreter is given its program, so an option's value isn't taken
/// for one: `node -r fs` and `python3 -W ignore` start a prompt. `valued`:
/// options whose value is the next word. `code`: options that give the
/// program (code or its file). `module`: python's `-m`, a program unless it's
/// one that prompts. `prompts`: a first operand that starts a prompt anyway.
interface Lang { valued?: RegExp; code: RegExp; module?: RegExp; prompts?: Set<string> }
const PYTHON_PROMPTS = new Set(['code', 'pdb', 'ipdb', 'asyncio', 'IPython', 'ptpython', 'bpython', 'idlelib', 'idlelib.idle', 'sqlite3']);
const LANGS: Array<[RegExp, Lang]> = [
  [/^python/, { valued: /^(-[WXQ]|--check-hash-based-pycs)$/, code: /^-c/, module: /^-m/ }],
  [/^(node(js)?|bun|deno)$/, {
    valued: /^(-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--title|--input-type|--env-file|--inspect-port|--redirect-warnings|--icu-data-dir|--openssl-config|--disable-warning|--watch-path|--stack-trace-limit)$/,
    code: /^(-e|--eval|-p|--print)$|^--(eval|print)=/,
    prompts: new Set(['repl']),
  }],
  [/^ruby$/, { valued: /^-[rICEF]$/, code: /^-[a-zA-Z]*e$/ }],
  [/^perl$/, { valued: /^-[IMm]$/, code: /^-[a-zA-Z]*[eE]$/ }],
  [/^php$/, { valued: /^-[dcz]$/, code: /^-[rRFf]$/ }],
  [/^lua(jit)?$/, { valued: /^-l$/, code: /^-e/ }],
  [/^julia$/, { valued: /^(-L|--load|-J|--sysimage|-C|--cpu-target|-t|--threads|-p|--procs|-O|--project)$/, code: /^(-e|-E|--eval|--print)$/ }],
];
const DEFAULT_LANG: Lang = { code: /^(-c|-e|--eval|-p|--print|-r)$/ };

/// Whether an interpreter's words give it a program, rather than leaving it
/// to read one from its input.
function givesProgram(prog: string, args: string[]): boolean {
  const lang = LANGS.find(([re]) => re.test(prog))?.[1] ?? DEFAULT_LANG;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') return args[i + 1] !== undefined && args[i + 1] !== '-' && !lang.prompts?.has(args[i + 1]);
    if (a === '-' || !a.startsWith('-')) return a !== '-' && !lang.prompts?.has(a);
    if (lang.code.test(a)) return true;
    if (lang.module?.test(a)) {
      const name = a.length > 2 ? a.slice(2) : args[i + 1];
      return name !== undefined && !PYTHON_PROMPTS.has(name);
    }
    if (lang.valued?.test(a)) i++;
  }
  return false;
}

/// A shell's `-c` command, and whether it was given a script file: past its
/// options (`-o vi`, `+O extglob` and `--rcfile f` take a value).
function shellProgram(args: string[]): { command?: string; script: boolean } {
  const at = args.findIndex((a) => a === '-c' || /^-[a-zA-Z]*c$/.test(a));
  if (at >= 0) return { command: args[at + 1] ?? '', script: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') return { script: args[i + 1] !== undefined && args[i + 1] !== '-' };
    if (a === '-' || !/^[-+]./.test(a)) return { script: a !== '-' };
    if (/^[-+][oO]$|^--(rcfile|init-file)$/.test(a)) i++;
  }
  return { script: false };
}

/// What xargs runs, past its own options, and whether that command keeps a
/// way to the terminal for its input: `-o` reopens it, and with `-a` (its
/// list from a file) the command reads xargs's own input. Otherwise xargs
/// gives it nothing to read.
function xargsCommand(args: string[]): { command: string[]; keepsInput: boolean; listFile?: string } {
  let keepsInput = false;
  let listFile: string | undefined;
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { i++; break; }
    if (!a.startsWith('-') || a === '-') break;
    if (a.startsWith('--')) {
      if (a === '--open-tty' || a.startsWith('--arg-file')) keepsInput = true;
      if (a.startsWith('--arg-file=')) listFile = a.slice('--arg-file='.length);
      else if (a === '--arg-file') listFile = args[i + 1];
      if (XARGS_VALUED_LONG.test(a)) i++;
      continue;
    }
    for (let k = 1; k < a.length; k++) {
      if (a[k] === 'o' || a[k] === 'a') keepsInput = true;
      if (XARGS_VALUED.includes(a[k])) {
        if (a[k] === 'a') listFile = k === a.length - 1 ? args[i + 1] : a.slice(k + 1);
        if (k === a.length - 1) i++;
        break;
      }
    }
  }
  return { command: args.slice(i), keepsInput, ...(listFile !== undefined ? { listFile } : {}) };
}

/// The commands a `find` runs for what it finds (`-exec … ;`, `-ok … +`).
/// They read find's own input.
function findCommands(args: string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < args.length; i++) {
    if (!/^-(exec|execdir|ok|okdir)$/.test(args[i])) continue;
    let j = i + 1;
    while (j < args.length && args[j] !== ';' && args[j] !== '\\;' && args[j] !== '+') j++;
    out.push(args.slice(i + 1, j));
    i = j;
  }
  return out;
}

/// Programs that pass on what they read when given no file of their own:
/// typed into them, it comes out the other end of a pipe.
const FILTERS = new Set(['cat', 'tac', 'tee', 'head', 'tail', 'sort', 'uniq', 'tr', 'cut', 'nl', 'rev', 'paste', 'fold', 'fmt', 'column', 'iconv', 'base64', 'xxd', 'od', 'dd', 'pv', 'strings', 'stdbuf', 'buffer', 'mbuffer', 'sponge']);
/// Filters whose first operand is a pattern or program, not a file.
const PATTERN_FILTERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'sed', 'gsed', 'awk', 'gawk', 'mawk', 'nawk', 'jq', 'yq']);

/// Whether a program would run, as commands, lines it reads from its input
/// (whose input isn't otherwise given: no pipe into it, no `<`).
function runsWhatItReads(prog: string, args: string[], operands: string[], listed = false): boolean {
  // Reached only when its list isn't a file or a pipe nothing typed comes
  // through. A program that only reads runs nothing, but typed lines become
  // the paths it prints, past the credential guard (`xargs cat`, then
  // `~/.ssh/id_rsa` typed): so only with its list from a file of its own
  // (`-a files.txt`), or from a grep or rg that prints names, not the lines
  // it reads (`rg -l foo | xargs grep -n bar`).
  if (prog === 'xargs') {
    const { command: run, listFile } = xargsCommand(args);
    if (!run.length) return false;
    return !(XARGS_READERS.has(path.basename(run[0])) && (listed || (listFile !== undefined && !isStdinOperand(listFile))));
  }
  if (STDIN_RUNNERS.has(prog)) return true;
  // Scripts past the cap aren't searched: they're taken to run what they read.
  if (AWKS.has(prog)) {
    const script = operands[0] ?? '';
    return (script.length > SCRIPT_CAP || AWK_RUNS.test(script) || awkPrintsToCommand(script)) && (operands.length <= 1 || operands.slice(1).some(isStdinOperand));
  }
  // Code on the command line that reads its input and runs it.
  if (INTERPRETERS.test(prog)) {
    const code = args.filter((a, i) => i > 0 && /^(-[a-zA-Z]*[ceE]|--eval|--command)$/.test(args[i - 1])).join('\n');
    if (code && (CODE_PROMPTS.test(code) || ((CODE_READS_STDIN.test(code) || CODE_READS_FD0.test(code)) && CODE_RUNS.test(code)))) return true;
  }
  if (prog === 'perl' || prog === 'ruby') {
    // `-n`/`-p` loop over input lines; with no file, that is stdin.
    const loops = args.some((a) => /^-[a-zA-Z]*[np][a-zA-Z]*$/.test(a) && !a.startsWith('--'));
    const scripts = args.filter((a, i) => i > 0 && /^-[a-zA-Z]*[eE]$/.test(args[i - 1])).length;
    return loops && operands.filter((a) => !isStdinOperand(a)).length - scripts <= 0;
  }
  if (prog === 'sed' || prog === 'gsed') {
    const script = operands[0] ?? '';
    return (script.length > SCRIPT_CAP || sedRuns(script)) && operands.length <= 1;
  }
  if (SHELLS.has(prog)) {
    const { command } = shellProgram(args);
    return command !== undefined && shellRunsWhatItReads(command);
  }
  return false;
}

type InputFrom = 'file' | 'typed';

/// One command's words with its redirections taken out, and where its input
/// comes from: 'file' (a `<` from a file, a heredoc or here-string), 'typed'
/// (`<` from what may be the terminal, or a process substitution), or
/// nothing said.
function parseCommand(command: string): { w: string[]; input?: InputFrom } {
  const out: string[] = [];
  let input: InputFrom | undefined;
  // As `words`, but a quoted word is never a redirection: `'<'` is an argument.
  const all: Array<{ t: string; quoted: boolean }> = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  for (let m: RegExpExecArray | null; (m = re.exec(command)); ) all.push({ t: m[1] ?? m[2] ?? m[3], quoted: m[3] === undefined });
  for (let i = 0; i < all.length; i++) {
    const { t, quoted } = all[i];
    if (quoted) { out.push(t); continue; }
    if (/^0?<<<?-?/.test(t)) { input = 'file'; if (/^0?<<<?-?$/.test(t)) i++; continue; }
    const lt = /^0?<(?!\()(.*)$/.exec(t);
    if (lt) {
      const target = lt[1] || all[++i]?.t || '';
      input = mayBeTerminal(target) ? 'typed' : 'file';
      continue;
    }
    // Output redirections and their targets say nothing about input.
    const gt = /^(\d*|&)>>?(&?)(.*)$/.exec(t);
    if (gt) { if (!gt[3]) i++; continue; }
    out.push(t);
  }
  return { w: out, ...(input ? { input } : {}) };
}

/// A grep or rg told to print file names or a count, not the lines: no line
/// typed into it comes out (`rg -l foo`, `grep -c x`). Read up to an option
/// that takes a value, so `-el` (the pattern `l`) isn't taken for `-l`.
function onlyListsOrCounts(command: string): boolean {
  const { w } = parseCommand(command);
  if (!w.length) return false;
  const prog = path.basename(w[0]);
  const args = w.slice(1);
  const rg = prog === 'rg';
  if (!rg && prog !== 'grep' && prog !== 'egrep' && prog !== 'fgrep') return false;
  const valued = rg ? 'efgtTmABCjMErd' : 'efmABCdD';
  const quiet = rg ? 'lcq' : 'lLcq';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') return false;
    if (/^--(files-with-matches|files-without-match|count|count-matches|quiet|silent|files)$/.test(a)) return true;
    if (!a.startsWith('-') || a.startsWith('--')) continue;
    for (let k = 1; k < a.length; k++) {
      if (valued.includes(a[k])) { if (k === a.length - 1) i++; break; }
      if (quiet.includes(a[k])) return true;
    }
  }
  return false;
}

/// The commands inside a line's `$(…)`, backticks and `<(…)`: the outermost
/// ones the line's own shell runs, so none inside single quotes. One pass.
function substitutions(line: string): string[] {
  const out: string[] = [];
  let single = false;
  let double = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && !single) { i++; continue; }
    if (c === "'" && !double) { single = !single; continue; }
    if (single) continue;
    if (c === '"') { double = !double; continue; }
    if (c === '`') {
      let k = i + 1;
      while (k < line.length && line[k] !== '`') k += line[k] === '\\' ? 2 : 1;
      out.push(line.slice(i + 1, k));
      i = k;
      continue;
    }
    const opens = (c === '$' && line[i + 1] === '(' && line[i + 2] !== '(') || (!double && (c === '<' || c === '>') && line[i + 1] === '(');
    if (!opens) continue;
    // To its closing bracket, past brackets and quotes inside it.
    let depth = 0;
    let quote = '';
    let k = i + 1;
    for (; k < line.length; k++) {
      const x = line[k];
      if (x === '\\' && quote !== "'") { k++; continue; }
      if (quote) { if (x === quote) quote = ''; continue; }
      if (x === "'" || x === '"') quote = x;
      else if (x === '(') depth++;
      else if (x === ')' && !--depth) break;
    }
    out.push(line.slice(i + 2, k));
    i = k;
  }
  return out;
}

/// Each command of a line with whether its input is a pipe nothing typed
/// comes through, whether what's typed into it comes out of it, and
/// (`listed`) whether its input is a pipe from a grep or rg that prints
/// only names or counts, whatever is typed into that.
function pipeline(line: string): Array<{ c: string; fed: boolean; typedOut: boolean; listed: boolean }> {
  const { commands } = splitCommands(line);
  const out: Array<{ c: string; fed: boolean; typedOut: boolean; listed: boolean }> = [];
  let from = 0;
  let namesOnly = false;
  // Fed through a pipe only when nothing upstream passes on what's typed:
  // `cat | xargs sh -c` is typed input all the way down.
  let typedOut = false;
  for (const c of commands) {
    const at = line.indexOf(c, from);
    // Piped when the text before it ends in a lone `|`. Looked for back from
    // here, not by copying everything before: one pass over the line.
    let k = at - 1;
    while (k >= 0 && /\s/.test(line[k])) k--;
    const piped = at >= 0 && line[k] === '|' && line[k - 1] !== '|';
    if (at >= 0) from = at + c.length;
    const fed = piped && !typedOut;
    typedOut = passesTypedInput(c, fed);
    out.push({ c, fed, typedOut, listed: piped && namesOnly });
    namesOnly = onlyListsOrCounts(c);
  }
  return out;
}

/// A command's words past its assignments and wrappers (`FOO=1 env timeout
/// 5 python3`), and past busybox naming the program it is.
function pastWrappers(words: string[]): string[] {
  // Walked by index and cut once: a copy per word skipped made a long run
  // of options cost the square of its length.
  let i = 0;
  for (;;) {
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
    if (i >= words.length) return [];
    const head = path.basename(words[i]);
    if (head !== 'busybox' && !WRAPPERS.has(head) && !RUNNERS.has(head)) return i ? words.slice(i) : words;
    i++;
    while (i < words.length && (words[i].startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(words[i]))) {
      // Options that take a value: env's (`env -u NAME prog`), and a
      // runner's package (`npx -p overcli overcli tokens`).
      const valued = (head === 'env' && /^(-u|--unset|-C|--chdir)$/.test(words[i])) || (RUNNERS.has(head) && /^(-p|--package)$/.test(words[i]));
      i += valued ? 2 : 1;
    }
  }
}

/// overcli's own commands that decide who may call the server and what its
/// org is: making or revoking tokens, reading or replacing the org. A run
/// has no business with them, and the credential guard's paths can't hold
/// them: `overcli tokens create --state-dir /data` names a state folder,
/// not the token file. Looked for where a command stands, so a search
/// for the words (`rg "overcli tokens"`) is not one.
const ORG_ADMIN_COMMANDS = new Set(['tokens', 'org']);
/// Programs that run the package named after them (`npx overcli tokens`).
const RUNNERS = new Set(['npx', 'pnpx', 'bunx']);
const OVERCLI_ENTRY = /(^|\/)cli\/index\.(c|m)?js$/;
/// Package managers that run a package's program: by a subcommand (`npm
/// exec overcli`, `npm x`, `pnpm exec`, `pnpm dlx`, `yarn dlx`, `bun x`),
/// and for the ones marked `bare`, by its name alone (`yarn overcli`).
const PACKAGE_RUNS = new Map<string, { subs: Set<string>; bare: boolean }>([
  ['npm', { subs: new Set(['exec', 'x']), bare: false }],
  ['pnpm', { subs: new Set(['exec', 'dlx']), bare: true }],
  ['yarn', { subs: new Set(['exec', 'dlx', 'run']), bare: true }],
  ['bun', { subs: new Set(['x', 'run']), bare: false }],
]);
const PACKAGE_RUN_VALUED = /^(-p|--package|-w|--workspace|--prefix|-C|--dir|--cwd|--filter|-F)$/;

/// A command's words past its wrappers and past a package manager running
/// a program (`npm exec -- overcli tokens` is `overcli tokens`), and past
/// corepack standing in front of one (`corepack pnpm exec overcli tokens`).
function pastPackageRunners(words: string[]): string[] {
  let w = pastWrappers(words);
  for (let n = 0; n < 8; n++) {
    const head = w.length ? path.basename(w[0]) : '';
    let i = 1;
    const options = () => {
      while (i < w.length && w[i].startsWith('-')) i += PACKAGE_RUN_VALUED.test(w[i]) ? 2 : 1;
    };
    if (head === 'corepack') {
      options();
      w = pastWrappers(w.slice(i));
      continue;
    }
    const pm = PACKAGE_RUNS.get(head);
    if (!pm) return w;
    options();
    if (i < w.length && pm.subs.has(w[i])) {
      i++;
      options();
    } else if (!pm.bare) return w;
    w = pastWrappers(w.slice(i));
  }
  return w;
}

/// The longest line read for these commands. A line that names overcli and
/// is longer is refused unread: no command a run has cause to make is this
/// long, and the reading is done in the server's own process.
const ORG_ADMIN_LINE_CAP = 100_000;

/// A line as the shell would read its words where it spells them out of
/// pieces: `$'…'` with its escapes decoded, a backslash before an ordinary
/// character dropped (`over\cli`), and quotes inside a word joined to it
/// (`over"cli"`, `ov''ercli`). Whole quoted words are left as they are, so a
/// search for the words still reads as a search.
function plainSpelling(line: string): string {
  const PATHISH = '[\\w/.-]';
  return line
    .replace(/\$'((?:\\.|[^'\\])*)'/g, (_m, body: string) => {
      const text = body
        .replace(/\\x([0-9a-fA-F]{1,2})|\\u([0-9a-fA-F]{1,4})|\\([0-7]{1,3})/g, (_e, hex?: string, uni?: string, oct?: string) => String.fromCharCode(parseInt(hex ?? uni ?? oct!, hex || uni ? 16 : 8)))
        .replace(/\\(.)/g, '$1')
        .replace(/'/g, '');
      return `'${text}'`;
    })
    .replace(/\\([A-Za-z0-9_/.-])/g, '$1')
    .replace(new RegExp(`(?<=${PATHISH})(["'])(${PATHISH}*)\\1`, 'g'), '$2')
    .replace(new RegExp(`(["'])(${PATHISH}+)\\1(?=${PATHISH})`, 'g'), '$2');
}

export function runsOrgAdmin(line: string, depth = 0): boolean {
  if (readsAsOrgAdmin(line, depth)) return true;
  // The same command spelled out of pieces.
  if (!/[\\'"]/.test(line)) return false;
  const plain = plainSpelling(line);
  return plain !== line && readsAsOrgAdmin(plain, depth);
}

function readsAsOrgAdmin(line: string, depth: number): boolean {
  if (!/overcli|cli\/index\./.test(line)) return false;
  // Deeper than real commands nest, or longer than one is, and it names
  // overcli: refused.
  if (depth > NESTING_CAP || line.length > ORG_ADMIN_LINE_CAP) return true;
  return pipeline(line).some(({ c }) => {
    if (substitutions(c).some((x) => readsAsOrgAdmin(x, depth + 1))) return true;
    return wordsRunOrgAdmin(parseCommand(c).w, depth);
  });
}

function wordsRunOrgAdmin(words: string[], depth: number): boolean {
  // A runner handed a line to run (`npx -c "overcli tokens create"`, `npm
  // exec --call "…"`): the string is read as the line it is.
  const runner = words.findIndex((x) => RUNNERS.has(path.basename(x)) || PACKAGE_RUNS.has(path.basename(x)));
  // Nested as deep as lines are read, and handed one more line to run: it
  // names overcli (or it wouldn't be here) and isn't read further. Refused.
  if (runner >= 0 && depth >= NESTING_CAP && words.slice(runner + 1).some((x) => /^(?:-c|--call)(?:=|$)/.test(x))) return true;
  if (runner >= 0 && depth < NESTING_CAP) {
    for (let i = runner + 1; i < words.length; i++) {
      const call = /^(?:-c|--call)(?:=([\s\S]*))?$/.exec(words[i]);
      if (!call) continue;
      // `--call="a b"` reaches here as the words `--call="a`, `b"`: the
      // rest of the words are read as its line, which reads more, never
      // less. Read once: that rest holds every later `--call` too, so it is
      // cut at each of them and every piece read as a line of its own.
      // Reading the whole rest again from each was the square of the line.
      if (call[1] !== undefined && /^["']/.test(call[1])) {
        const rest = [call[1], ...words.slice(i + 1)].join(' ').replace(/["']/g, '');
        if (rest.split(/\s(?:-c|--call)(?:=|\s)/).some((piece) => runsOrgAdmin(piece, depth + 1))) return true;
        break;
      }
      if (runsOrgAdmin(call[1] ?? words[i + 1] ?? '', depth + 1)) return true;
    }
  }
  const w = pastPackageRunners(words);
  if (!w.length) return false;
  const prog = path.basename(w[0]);
  const args = w.slice(1);
  if (prog === 'eval') return runsOrgAdmin(args.join(' '), depth + 1);
  if (SHELLS.has(prog)) {
    const { command } = shellProgram(args);
    return command !== undefined && runsOrgAdmin(command, depth + 1);
  }
  // Past the depth lines are read to, what these would run isn't read: refused.
  if (prog === 'xargs') return depth >= NESTING_CAP || wordsRunOrgAdmin(xargsCommand(args).command, depth + 1);
  if (prog === 'find') return depth >= NESTING_CAP ? /-exec|-ok/.test(args.join(' ')) : findCommands(args).some((c) => wordsRunOrgAdmin(c, depth + 1));
  // overcli by name or by its entry file, run directly or by an interpreter.
  let rest: string[] | null = null;
  if (prog === 'overcli' || OVERCLI_ENTRY.test(w[0])) rest = args;
  else if (INTERPRETERS.test(prog)) {
    const at = args.findIndex((a) => !a.startsWith('-'));
    if (at >= 0 && (OVERCLI_ENTRY.test(args[at]) || path.basename(args[at]) === 'overcli')) rest = args.slice(at + 1);
  }
  return rest !== null && ORG_ADMIN_COMMANDS.has(rest[0] ?? '');
}

/// A command whose words are run again as code: what a substitution puts
/// among them runs (`eval "$(cat)"`, `sh -c "$(cat)"`, `source <(cat)`,
/// `python3 <(cat)`), and so does one standing as the command (`$(cat)`).
function runsItsWords(words: string[]): boolean {
  const w = pastWrappers(words);
  if (!w.length) return false;
  if (/^(\$\(|`)/.test(w[0])) return true;
  const prog = path.basename(w[0]);
  return prog === 'eval' || prog === 'source' || prog === '.' || SHELLS.has(prog) || INTERPRETERS.test(prog);
}

/// Whether what's typed into a command can come out of it: it reads its
/// own input (a filter with no file of its own, or told to read it) and that
/// input is the terminal's. `fed`: its input is a pipe from a command that
/// can't pass on what's typed.
function passesTypedInput(command: string, fed: boolean): boolean {
  const { w, input } = parseCommand(command);
  if (input === 'file' || (fed && input !== 'typed')) return false;
  if (input === 'typed') return true;
  if (!w.length) return false;
  const prog = path.basename(w[0]);
  const operands = w.slice(1).filter((a) => !a.startsWith('-'));
  if (operands.some(isStdinOperand)) return true;
  // tee's files are where it writes: what it reads always comes through.
  if (prog === 'tee') return true;
  if (FILTERS.has(prog)) return operands.length === 0;
  if (PATTERN_FILTERS.has(prog)) return operands.length <= 1;
  // Anything that runs what it reads, or reads its input, passes it on too.
  return STDIN_RUNNERS.has(prog) || INTERPRETERS.test(prog) || SHELLS.has(prog);
}

/// Whether one command (no pipes or `&&`) starts a program that would read
/// commands from its input. `piped`: its input is a pipe from a command that
/// can't pass on what's typed, so nothing typed later reaches it.
function commandOpensInput(command: string, piped = false, depth = 0, listed = false): boolean {
  const { w, input } = parseCommand(command);
  if (wordsOpenInput(w, input, piped, depth, listed)) return true;
  // What its substitutions run has the same input: a program there that
  // takes typed commands (`echo $(bash)`), or, where the command runs its
  // own words again, one that passes on what's typed (`eval "$(cat)"`).
  const inner = /[`]|[$<>]\(/.test(command) ? substitutions(command) : [];
  if (!inner.length) return false;
  if (depth >= NESTING_CAP) return true;
  if (inner.some((x) => opensInput(x, depth + 1))) return true;
  return runsItsWords(w) && inner.some((x) => pipeline(x).some((p) => p.typedOut));
}

/// `commandOpensInput` on a command's words, its redirections already taken
/// out. Also what xargs and `find -exec` run, which have no redirections of
/// their own.
function wordsOpenInput(words: string[], input: InputFrom | undefined, piped: boolean, depth: number, listed = false): boolean {
  if (depth > NESTING_CAP) return true;
  let w = words;
  // Past assignments and wrappers (`FOO=1 env timeout 5 python3`), and
  // busybox naming the program it is (`busybox sh`).
  for (;;) {
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1);
    if (!w.length) return false;
    const head = path.basename(w[0]);
    if (head === 'busybox' && w.length > 1) { w = w.slice(1); continue; }
    if (!WRAPPERS.has(head)) break;
    w = w.slice(1);
    while (w.length && (w[0].startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(w[0]))) w = w.slice(1);
  }
  const prog = path.basename(w[0]);
  const args = w.slice(1);
  const operands = args.filter((a) => !a.startsWith('-'));
  if (ALWAYS_INTERACTIVE.has(prog)) return true;
  // What eval runs is its words, read as a line again.
  if (prog === 'eval') return opensInput(args.join(' '), depth + 1);
  if ((prog === 'source' || prog === '.') && args.some((a) => STDIN_PATHS.has(a))) return true;
  const fed = input === 'file' || (piped && input !== 'typed');
  if (!fed && runsWhatItReads(prog, args, operands, listed)) return true;
  // What xargs runs reads nothing, unless xargs leaves it a way to the
  // terminal; what find runs reads find's own input.
  if (prog === 'xargs') {
    const { command, keepsInput } = xargsCommand(args);
    if (command.length && wordsOpenInput(command, undefined, !keepsInput, depth + 1)) return true;
  }
  if (prog === 'find' && findCommands(args).some((c) => c.length > 0 && wordsOpenInput(c, undefined, fed, depth + 1))) return true;
  if ((prog === 'docker' || prog === 'podman' || prog === 'kubectl' || prog === 'nerdctl') && args.some((a) => /^-[a-zA-Z]*[it][a-zA-Z]*$/.test(a) || a === '--interactive' || a === '--stdin' || a === '--tty')) return true;
  // Told to prompt (`-i`), it prompts whatever its input is. Otherwise a
  // program with no program of its own reads one from its input, which is
  // only safe when that's a file.
  const prompts = args.some((a) => a === '-i' || a === '--interactive' || (SHELLS.has(prog) && /^-[a-zA-Z]*i[a-zA-Z]*$/.test(a)) || (prog === 'php' && a === '-a'));
  const readsStdin = prompts || args.some((a) => a === '-' || a === '/dev/stdin');
  if (SHELLS.has(prog)) {
    const { command, script } = shellProgram(args);
    if (command !== undefined && opensInput(command, depth + 1)) return true;
    if (input === 'file') return prompts;
    return readsStdin || args.includes('-s') || (command === undefined && !script);
  }
  if (INTERPRETERS.test(prog)) return input === 'file' ? prompts : readsStdin || !givesProgram(prog, args);
  if (DB_CLIENTS.has(prog)) {
    if (input === 'file') return prompts;
    return readsStdin || !args.some((a) => a === '-c' || a === '-e' || a === '-f' || a === '--command' || a === '--execute' || a === '--file' || a.startsWith('--command=') || a.startsWith('--execute=') || a.startsWith('--file=') || a === '--eval');
  }
  return false;
}

/// Whether a shell line starts anything that would take typed-in commands.
export function opensInteractiveInput(line: string): boolean {
  return opensInput(line, 0);
}

function opensInput(line: string, depth: number): boolean {
  if (depth > NESTING_CAP) return true;
  return pipeline(line).some((p) => commandOpensInput(p.c, p.fed, depth, p.listed)) || commandOpensInput(line, false, depth);
}

/// Whether an allow rule names this call. As `ruleCovers`, and an explicit
/// `Bash(p:*)` also covers a line whose every command starts with `p`, reads
/// included: Claude runs `git log` on `Bash(git log:*)` without asking, and
/// `ruleCovers` leaves reads to the read policy, which Codex can't skip to.
function allowRuleCovers(rule: string, call: GateCall): boolean {
  if (ruleCovers(rule, call.toolName, call.input)) return true;
  const m = /^Bash\((.*)\)$/.exec(rule);
  if (!m || call.toolName !== 'Bash') return false;
  const prefix = m[1].endsWith(':*') ? m[1].slice(0, -2) : m[1];
  const { commands, opaque } = splitCommands(String(call.input.command ?? ''));
  if (opaque || !commands.length) return false;
  return commands.every((c) => {
    const normalized = words(c).join(' ');
    return normalized === prefix || normalized.startsWith(prefix + ' ');
  });
}

const insideAny = (file: string, roots: string[]) =>
  roots.some((r) => {
    const root = path.resolve(r);
    const f = path.resolve(file);
    return f === root || f.startsWith(root + path.sep);
  });

/// A guarded path pattern two ways: as a regex for a plain path, and as
/// tokens to set against a path with wildcards of its own (`~/.ss*/id_rsa`).
/// Patterns are the guard's own, few and short, and paths are capped, so
/// both stay cheap.
interface Guard { re: RegExp; shapes: Tok[][] }
/// One place in a path pattern: a character, any one character, or any run
/// of them (`star`). `slash`: it may stand for a `/`. `dotless`: a wildcard
/// opening a name, which bash won't let match a name's leading dot.
interface Tok { lit?: string; star?: boolean; slash?: boolean; dotless?: boolean }

const guards = new Map<string, Guard>();
/// A path rule's pattern (`~/…` under home, `//…` from the root, `*` within a
/// folder, `**` across them).
function guardFor(pattern: string, home: string): Guard {
  const key = `${home}\n${pattern}`;
  let g = guards.get(key);
  if (!g) {
    const abs = pattern.startsWith('~/') ? path.join(home, pattern.slice(2)) : pattern.startsWith('//') ? pattern.slice(1) : pattern;
    const body = abs.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\/\*\*$/, '\u0001').replace(/\*\*/g, '\u0002').replace(/\*/g, '[^/]*');
    const tokens = (s: string): Tok[] => {
      const out: Tok[] = [];
      for (let i = 0; i < s.length; i++) {
        if (s[i] !== '*') out.push({ lit: s[i] });
        else if (s[i + 1] === '*') { out.push({ star: true, slash: true }); i++; }
        else out.push({ star: true });
      }
      return out;
    };
    // `dir/**` is the folder itself and everything in it.
    const shapes = abs.endsWith('/**') ? [tokens(abs.slice(0, -3)), tokens(abs.slice(0, -3) + '/**')] : [tokens(abs)];
    g = { re: new RegExp(`^${body.replace('\u0001', '(?:/.*)?').replace(/\u0002/g, '.*')}$`), shapes };
    guards.set(key, g);
  }
  return g;
}

/// A shell word's wildcards once its quoting is gone, as characters a path
/// can't hold: `*`, `?`, a `[…]` class, `**`, and an extglob `@(…)`.
const STAR = '\uE000';
const ONE = '\uE001';
const CLASS = '\uE002';
const GLOBSTAR = '\uE003';
const EXTGLOB = '\uE004';
const WILDCARD = /[\uE000-\uE004]/;
/// The most work one line's path check does (words, expansions, steps
/// setting a wildcard path against a guard); past it the line is refused.
/// It runs in the main process on every shell call. About a megabyte of
/// shell, well past what Codex can hand its shell as one argument.
const PATH_WORK_CAP = 2_000_000;
/// The most folders a line may move between (`cd`, `-C`) before it's
/// refused: each word is read against each of them.
const PATH_BASES_CAP = 32;
const BRACE_CAP = 256;

/// Whether some path both patterns match: a walk over pairs of places in
/// each. `nd`: at the start of a name a leading-wildcard pattern opened, so
/// the next character can't be a dot.
function overlaps(a: Tok[], b: Tok[], work: { left: number }): boolean {
  const width = b.length + 1;
  const seen = new Set<number>();
  const stack = [0];
  const push = (i: number, j: number, nd: number) => stack.push(((i * width) + j) * 2 + nd);
  const takes = (t: Tok, ch: string, nd: number) =>
    (t.lit !== undefined ? t.lit === ch : ch !== '/' || !!t.slash) && !(nd && ch === '.');
  while (stack.length) {
    if (--work.left < 0) return true;
    const s = stack.pop()!;
    if (seen.has(s)) continue;
    seen.add(s);
    const nd = s & 1;
    const i = Math.floor((s >> 1) / width);
    const j = (s >> 1) % width;
    if (i === a.length && j === b.length) return true;
    const ta = a[i];
    const tb = b[j];
    if (ta?.star) push(i + 1, j, nd);
    if (tb?.star) push(i, j + 1, nd);
    if (!ta || !tb) continue;
    // A character both can take: the literal one if either has one, else
    // any name character, or a `/` if both can stand for one.
    const chars = ta.lit !== undefined ? [ta.lit] : tb.lit !== undefined ? [tb.lit] : ta.slash && tb.slash ? ['x', '/'] : ['x'];
    for (const ch of chars) {
      if (!takes(ta, ch, nd) || !takes(tb, ch, nd)) continue;
      const ni = ta.star ? i : i + 1;
      const nj = tb.star ? j : j + 1;
      push(ni, nj, ch === '/' && a[ni]?.dotless ? 1 : 0);
    }
  }
  return false;
}

/// A path with wildcards (from `globPattern`, resolved) as tokens.
function pathTokens(p: string): Tok[] {
  const out: Tok[] = [];
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    const opens = i === 0 || p[i - 1] === '/';
    if (c === STAR) out.push({ star: true, dotless: opens });
    else if (c === ONE) out.push({ dotless: opens });
    else if (c === CLASS) out.push({});
    else if (c === GLOBSTAR) out.push({ star: true, slash: true });
    else if (c === EXTGLOB) out.push({ star: true });
    else out.push({ lit: c });
  }
  return out;
}

/// One character of a shell word, and whether it was left unquoted: only
/// those glob or brace-expand.
interface Ch { c: string; bare: boolean }
const textOf = (w: Ch[]) => w.map((x) => x.c).join('');
const ANSI_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };

/// A shell line's words as bash reads them: quotes and backslashes taken
/// out, `$'…'` decoded, `$HOME` put in, so `~/".ssh"/id_rsa` and
/// `~/.\ssh/id_rsa` are the path they name. A quoted word holding more shell
/// (`bash -c 'cat ~/.ssh/id_rsa'`) is read again as a line of its own.
function shellWords(line: string, home: string, out: Ch[][], work: { left: number }, depth = 0): void {
  let cur: Ch[] = [];
  let started = false;
  const push = (c: string, bare: boolean) => { cur.push({ c, bare }); };
  const homeAt = (i: number) => /^\$(?:HOME(?![A-Za-z0-9_])|\{HOME\})/.exec(line.slice(i, i + 8))?.[0].length ?? 0;
  const flush = () => {
    if (started) {
      out.push(cur);
      work.left -= cur.length + 1;
      if (depth < NESTING_CAP && cur.some((x) => !x.bare && /[\s'"\\;&|$`]/.test(x.c))) shellWords(textOf(cur), home, out, work, depth + 1);
    }
    cur = [];
    started = false;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (/\s/.test(c)) { flush(); continue; }
    started = true;
    if (c === '\\') {
      if (line[i + 1] === '\n') i++;
      else if (i + 1 < line.length) push(line[++i], false);
      continue;
    }
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      const stop = end < 0 ? line.length : end;
      for (let k = i + 1; k < stop; k++) push(line[k], false);
      i = stop;
      continue;
    }
    if (c === '$' && line[i + 1] === "'") {
      let k = i + 2;
      for (; k < line.length && line[k] !== "'"; k++) {
        if (line[k] !== '\\' || k + 1 >= line.length) { push(line[k], false); continue; }
        const rest = line.slice(k + 1, k + 10);
        const m = /^x([0-9a-fA-F]{1,2})|^u([0-9a-fA-F]{1,4})|^U([0-9a-fA-F]{1,8})|^([0-7]{1,3})/.exec(rest);
        if (m) {
          const code = m[4] !== undefined ? parseInt(m[4], 8) : parseInt(m[1] ?? m[2] ?? m[3], 16);
          push(code <= 0x10ffff ? String.fromCodePoint(code) : '', false);
          k += m[0].length;
        } else {
          push(ANSI_ESCAPES[line[k + 1]] ?? '\\' + line[k + 1], false);
          k++;
        }
      }
      i = k;
      continue;
    }
    if (c === '"') {
      let k = i + 1;
      for (; k < line.length && line[k] !== '"'; k++) {
        if (line[k] === '\\' && /[$`"\\\n]/.test(line[k + 1] ?? '')) { push(line[++k], false); continue; }
        const h = line[k] === '$' ? homeAt(k) : 0;
        if (h) { for (const x of home) push(x, false); k += h - 1; continue; }
        // `$` and a backtick still expand in double quotes: kept bare, so a
        // folder named by one is known to be unknown.
        push(line[k], line[k] === '$' || line[k] === '`');
      }
      i = k;
      continue;
    }
    const h = c === '$' ? homeAt(i) : 0;
    if (h) { for (const x of home) push(x, false); i += h - 1; continue; }
    push(c, true);
  }
  flush();
}

/// `{a,b}` and `{1..3}` as bash expands them, unquoted braces only, at most
/// `BRACE_CAP` words. False when there'd be more.
function braceExpand(w: Ch[], from: number, out: Ch[][], left: { n: number }): boolean {
  for (let i = from; i < w.length; i++) {
    if (!w[i].bare || w[i].c !== '{' || (i > 0 && w[i - 1].bare && w[i - 1].c === '$')) continue;
    let depth = 0;
    let end = -1;
    const commas: number[] = [];
    for (let k = i + 1; k < w.length; k++) {
      const x = w[k];
      if (!x.bare) continue;
      if (x.c === '{') depth++;
      else if (x.c === '}') { if (!depth) { end = k; break; } depth--; }
      else if (x.c === ',' && !depth) commas.push(k);
    }
    if (end < 0) continue;
    let parts: Ch[][] | null;
    if (commas.length) {
      parts = [];
      let start = i + 1;
      for (const k of [...commas, end]) { parts.push(w.slice(start, k)); start = k + 1; }
    } else {
      const seq = braceSequence(textOf(w.slice(i + 1, end)));
      if (seq === 'too many') return false;
      parts = seq && seq.map((s) => [...s].map((c) => ({ c, bare: true })));
    }
    if (!parts) continue;
    const before = w.slice(0, i);
    const after = w.slice(end + 1);
    for (const p of parts) if (!braceExpand([...before, ...p, ...after], i, out, left)) return false;
    return true;
  }
  if (--left.n < 0) return false;
  out.push(w);
  return true;
}

/// A `{x..y[..step]}` sequence's words, numbers or single characters.
function braceSequence(s: string): string[] | 'too many' | null {
  const num = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(s);
  const chr = /^([^\d])\.\.([^\d])(?:\.\.(-?\d+))?$/u.exec(s);
  if (!num && !chr) return null;
  const m = (num ?? chr)!;
  const a = num ? parseInt(m[1], 10) : m[1].codePointAt(0)!;
  const b = num ? parseInt(m[2], 10) : m[2].codePointAt(0)!;
  const step = Math.abs(parseInt(m[3] ?? '1', 10)) || 1;
  // Past 2^53 a number plus one is itself, so a loop that steps to its end
  // never gets there: such a sequence isn't counted, it's refused.
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || !Number.isSafeInteger(step)) return 'too many';
  // How many words, worked out before any is made; the loop below runs
  // that many times whatever the numbers are.
  const count = Math.floor(Math.abs(b - a) / step) + 1;
  if (!(count <= BRACE_CAP)) return 'too many';
  const by = a <= b ? step : -step;
  const width = num && /^-?0\d/.test(m[1] + ' ' + m[2]) ? Math.max(m[1].length, m[2].length) : 0;
  const out: string[] = [];
  for (let n = 0; n < count; n++) {
    const v = a + n * by;
    out.push(num ? String(v).padStart(width, '0') : String.fromCodePoint(v));
  }
  return out;
}

/// A word, its expansions done, as a path pattern: `~` (or `~user`) as home,
/// unquoted wildcards as the characters above.
function globPattern(w: Ch[], home: string): string {
  let out = '';
  let i = 0;
  if (w[0]?.c === '~') {
    let k = 1;
    while (k < w.length && w[k].c !== '/') k++;
    const name = textOf(w.slice(1, k));
    // `~+` and `~-` are folders the line was in; `~user`, someone's home,
    // is taken for this one's.
    out = name === '+' || name === '-' ? '.' : home;
    i = k;
  }
  for (; i < w.length; i++) {
    const { c, bare } = w[i];
    if (!bare) { out += c; continue; }
    if (c === '*') {
      if (w[i + 1]?.bare && w[i + 1].c === '*') {
        out += GLOBSTAR;
        while (w[i + 1]?.bare && w[i + 1].c === '*') i++;
      } else out += STAR;
    } else if (c === '?') out += ONE;
    else if (c === '[') {
      // A class ends at its `]` (one straight after the `[` or `[!` is a
      // member); none on this name within reach, and the rest of the name is
      // taken as a wildcard.
      let k = i + 1;
      if (w[k]?.c === '!' || w[k]?.c === '^') k++;
      if (w[k]?.c === ']') k++;
      const limit = Math.min(w.length, k + 256);
      while (k < limit && w[k].c !== ']' && w[k].c !== '/') k++;
      if (w[k]?.c === ']') { out += CLASS; i = k; continue; }
      out += STAR;
      while (i + 1 < w.length && w[i + 1].c !== '/') i++;
    } else out += c;
  }
  return out;
}

/// A word's pieces that may be paths: split where a path ends (`--f=x`,
/// `a:b`, `>x`, `a,b`), an extglob made one wildcard, braces expanded.
const PATH_SEPARATORS = /[;|&()<>=`:]/;
function wordPaths(word: Ch[], home: string, work: { left: number }): string[] {
  // `@(…)` and its like, before `(` splits it. Where each `(` closes is
  // worked out once for the word: looked for from every opener, a word of
  // openers that never close was read over and over.
  let closes: Int32Array | null = null;
  const closeOf = (open: number): number => {
    if (!closes) {
      closes = new Int32Array(word.length).fill(-1);
      const opened: number[] = [];
      for (let k = 0; k < word.length; k++) {
        if (!word[k].bare) continue;
        if (word[k].c === '(') opened.push(k);
        else if (word[k].c === ')' && opened.length) closes[opened.pop()!] = k;
      }
      work.left -= 1 + (word.length >> 4);
    }
    return closes[open];
  };
  const w: Ch[] = [];
  for (let i = 0; i < word.length; i++) {
    const x = word[i];
    if (x.bare && '@!+*?'.includes(x.c) && word[i + 1]?.bare && word[i + 1].c === '(') {
      const k = closeOf(i + 1);
      if (k >= 0) { w.push({ c: EXTGLOB, bare: false }); i = k; continue; }
    }
    w.push(x);
  }
  const pieces: Ch[][] = [];
  let cur: Ch[] = [];
  for (const x of w) {
    if (PATH_SEPARATORS.test(x.c)) { pieces.push(cur); cur = []; } else cur.push(x);
  }
  pieces.push(cur);
  const out: string[] = [];
  for (const piece of pieces) {
    if (!piece.length) continue;
    // Its comma-separated parts too (`--files=a,~/.ssh/x`).
    const parts = [piece];
    if (piece.some((x) => x.c === ',')) {
      let part: Ch[] = [];
      for (const x of piece) { if (x.c === ',') { parts.push(part); part = []; } else part.push(x); }
      parts.push(part);
    }
    for (const part of parts) {
      if (!part.length) continue;
      const expanded: Ch[][] = [];
      work.left -= part.length;
      const at = part.findIndex((x) => x.bare && x.c === '{');
      // Longer than a path can be, with no brace that could expand to
      // something shorter: nothing to open.
      if (part.length > 4096 && at < 0) continue;
      // Too many to expand, too long, or too much to look for braces in:
      // not expanded, and read as whatever it could come to. With a `/`, a
      // `~` or a `..` among its alternatives one of them can be a path of its
      // own (`{a,…,/data/org.json}`), and with a `..` after it the path can
      // climb out of where it stands, so it is any path at all. Without
      // (`out/{1..300}/logs`), it is names under what stands before the brace.
      const braces = at < 0 ? 0 : part.filter((x) => x.bare && x.c === '{').length;
      if (part.length > 4096 || braces > 64 || !braceExpand(part, 0, expanded, { n: BRACE_CAP })) {
        const rest = part.slice(at);
        // Inside the braces (one never closed runs to the end), and after them.
        let inside = '';
        let after = '';
        let open = 0;
        for (const x of rest) {
          if (x.bare && x.c === '{') open++;
          if (open > 0) inside += x.c;
          else after += x.c;
          if (x.bare && x.c === '}' && open > 0) open--;
        }
        const anywhere = /[/~]/.test(inside) || /(^|[{,])\.\.?([,}]|$)/.test(inside) || /(^|\/)\.\.(\/|$)/.test(after);
        expanded.length = 0;
        expanded.push(anywhere ? [{ c: '/', bare: false }, { c: GLOBSTAR, bare: false }] : [...part.slice(0, at), { c: GLOBSTAR, bare: false }]);
      }
      // Each expansion is charged for its length, and none is made once the
      // budget is spent (the caller refuses the line then).
      for (const e of expanded) {
        work.left -= 1 + (e.length >> 4);
        if (work.left < 0) return out;
        out.push(globPattern(e, home));
      }
    }
  }
  return out;
}

/// Whether a shell line names a path a guard covers, however it's spelled:
/// quoted in pieces, escaped, with `$HOME`, a glob or a brace that could
/// expand into one, or relative to a folder it changes to (`cd ~ && cat
/// .ssh/id_rsa`, `git -C ~ …`). Every word is read against every folder
/// the line may be in, which reads more than bash would, never less.
function lineNamesGuarded(command: string, found: Guard[], cwd: string, home: string): boolean {
  const work = { left: PATH_WORK_CAP };
  const all: Ch[][] = [];
  shellWords(command, home, all, work);
  if (work.left < 0) return true;
  // The folders: where it runs, where `cd`/`pushd` go, a `-C` or
  // `--directory` folder. One only known when the line runs could be home
  // or the root, which is where the guarded files are.
  const bases = new Set([path.resolve(cwd)]);
  const addBase = (target: Ch[] | undefined) => {
    if (!target) return;
    const t = target.findIndex((x) => PATH_SEPARATORS.test(x.c));
    const first = t < 0 ? target : target.slice(0, t);
    if (first.some((x) => x.bare && (x.c === '$' || x.c === '`'))) {
      bases.add(home);
      bases.add('/');
      return;
    }
    const now = [...bases];
    for (const p of wordPaths(first, home, work)) {
      for (const b of now) {
        // Charged like any other resolve, before it's made, and no more are
        // made once there are too many folders (the caller refuses the line).
        work.left -= 1 + ((p.length + b.length) >> 4);
        if (work.left < 0 || bases.size > PATH_BASES_CAP) return;
        const folder = path.resolve(b, p);
        // Longer than a path can be: no folder to be in.
        if (folder.length <= 4096) bases.add(folder);
      }
    }
  };
  for (let n = 0; n < all.length; n++) {
    const t = textOf(all[n]);
    const cd = /^(cd|pushd)(?=$|[;&|])/.exec(t);
    if (cd) {
      // Past its options (`cd -P x`); with no folder (`cd`, `cd;`), home.
      let at = n + 1;
      while (at < all.length && /^-[A-Za-z@]+$/.test(textOf(all[at]))) at++;
      const target = all[at];
      if (t !== cd[0] || !target || /^[;&|]/.test(textOf(target))) bases.add(home);
      else addBase(target);
    } else if (t === '-C' || t === '--directory' || t === '--cwd') addBase(all[n + 1]);
    else if (/^--(directory|cwd)=/.test(t)) addBase(all[n].slice(t.indexOf('=') + 1));
    if (bases.size > PATH_BASES_CAP || work.left < 0) return true;
  }
  // Every guard in one pattern, so a plain path is one test.
  const anyGuard = new RegExp(found.map((g) => g.re.source).join('|'));
  for (const word of all) {
    for (const p of wordPaths(word, home, work)) {
      const absolute = p.startsWith('/');
      for (const base of absolute ? [''] : bases) {
        // A resolve walks the whole path: charged for its length, before it's made.
        work.left -= 1 + ((p.length + base.length) >> 4);
        if (work.left < 0) return true;
        const file = absolute ? path.resolve(p) : path.resolve(base, p);
        // Longer than a path can be: nothing to open.
        if (file.length > 4096) continue;
        if (!WILDCARD.test(file)) {
          if (anyGuard.test(file)) return true;
          continue;
        }
        const shape = pathTokens(file);
        if (found.some((g) => g.shapes.some((s) => overlaps(shape, s, work)))) return true;
      }
      if (work.left < 0) return true;
    }
  }
  return work.left < 0;
}

/// Whether a call names a file the deny rules' paths guard (the credential
/// guard: credentialGuard.ts). An edit is held to the `Edit(…)` rules; a shell
/// line to `Read(…)` and `Edit(…)` both, since it can do either. A guard, not
/// a wall: a path a shell line builds at run time isn't seen.
export function namesGuardedPath(call: GateCall, denyRules: string[] | undefined, cwd: string, home = os.homedir()): boolean {
  const kinds = call.toolName === 'Bash' ? ['Read', 'Edit'] : call.toolName === 'Edit' || call.toolName === 'Write' ? ['Edit'] : [];
  if (!kinds.length || !denyRules?.length) return false;
  const found = denyRules.flatMap((r) => {
    const m = /^(\w+)\((.+)\)$/.exec(r);
    return m && kinds.includes(m[1]) && (m[2].startsWith('~/') || m[2].startsWith('//')) ? [guardFor(m[2], home)] : [];
  });
  if (!found.length) return false;
  if (call.toolName !== 'Bash') {
    if (typeof call.input.file_path !== 'string') return false;
    const file = path.resolve(cwd, call.input.file_path);
    return found.some((g) => g.re.test(file));
  }
  return lineNamesGuarded(String(call.input.command ?? ''), found, cwd, home);
}

/// What overcli says about one call before anyone is asked, by the rules a
/// Claude run with the same arguments has: its deny list refuses, a program
/// that would take typed-in commands is refused, a read-only turn refuses
/// anything but reads, an ask rule
/// asks, bypassPermissions allows, its allowlist allows, acceptEdits allows
/// edits in its folders, plan mode refuses edits. Everything else is asked:
/// the per-call check, a flow step's policy, or a person's card.
export function codexGateVerdict(
  call: GateCall,
  ctx: {
    permissionMode: PermissionMode;
    allowRules?: string[];
    denyRules?: string[];
    askRules?: string[];
    cwd: string;
    allowedDirs?: string[];
    /// A turn held to reading (`codexReadsOnly`): Codex's read-only sandbox
    /// stood in for its allowlist, and the gate runs Codex without one, so
    /// here only reads may run, whatever the allowlist's shell entries say.
    readOnly?: boolean;
  },
): GateVerdict {
  const covers = (rules: string[] | undefined) => (rules ?? []).some((r) => ruleCovers(r, call.toolName, call.input));
  if (covers(ctx.denyRules)) return 'deny';
  // The credential guard's files, in every mode, bypass included.
  if (namesGuardedPath(call, ctx.denyRules, ctx.cwd)) return 'deny';
  // Before bypass too: what is typed into such a program skips every rule.
  if (call.toolName === 'Bash' && opensInteractiveInput(String(call.input.command ?? ''))) return 'deny';
  // And overcli's own token and org commands, which name no guarded path.
  if (call.toolName === 'Bash' && runsOrgAdmin(String(call.input.command ?? ''))) return 'deny';
  if (ctx.readOnly) {
    if (call.toolName === 'Edit' || call.toolName === 'Write' || call.toolName === 'apply_patch') return 'deny';
    if (call.toolName === 'Bash' && !isReadOnlyBashCommand(String(call.input.command ?? ''))) return 'deny';
  }
  if (ctx.permissionMode === 'bypassPermissions') return 'allow';
  if (covers(ctx.askRules)) return 'ask';
  if ((ctx.allowRules ?? []).some((r) => allowRuleCovers(r, call))) return 'allow';
  const edit = call.toolName === 'Edit' || call.toolName === 'Write';
  if (edit && ctx.permissionMode === 'plan') return 'deny';
  if (edit && ctx.permissionMode === 'acceptEdits' && typeof call.input.file_path === 'string' && insideAny(call.input.file_path, [ctx.cwd, ...(ctx.allowedDirs ?? [])])) {
    return 'allow';
  }
  return 'ask';
}

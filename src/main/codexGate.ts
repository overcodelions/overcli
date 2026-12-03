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
/// commands mustn't start. One given its own script or command is fine.
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'csh', 'tcsh', 'ash', 'busybox']);
const INTERPRETERS = /^(python\d*(\.\d+)?|node(js)?|deno|bun|ruby|irb|perl|php|lua(jit)?|julia|ghci|scala|clojure|guile|tclsh|wish|R|jshell|groovysh|erl|iex|elixir|ocaml|swift|osascript)$/;
const DB_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'redis-cli', 'mongo', 'mongosh', 'cqlsh', 'clickhouse-client', 'sqlcmd', 'duckdb']);
/// Never: a remote or raised session takes whatever is typed into it.
const ALWAYS_INTERACTIVE = new Set(['ssh', 'telnet', 'nc', 'ncat', 'netcat', 'socat', 'ftp', 'sftp', 'lftp', 'sudo', 'su', 'doas', 'gdb', 'lldb', 'expect', 'script', 'screen', 'tmux']);
const WRAPPERS = new Set(['env', 'exec', 'nohup', 'time', 'command', 'nice', 'ionice', 'stdbuf', 'timeout', 'setsid', 'unbuffer']);

/// Programs that run what they read on their input as commands, given no
/// input of their own (a pipe or a `<`): typed-in lines would run unchecked.
const STDIN_RUNNERS = new Set(['xargs', 'parallel']);
const AWKS = new Set(['awk', 'gawk', 'mawk', 'nawk']);
/// An awk program that runs commands: `system()`, a pipe to or from one.
const AWK_RUNS = /\bsystem\s*\(|\|\s*getline|\|&|\b(print|printf)\b[^;}]*\|/;
/// The longest shell script, and the most variables `read` fills, the check
/// below looks through. It runs in the main process on every shell call, so
/// what it does is bounded; a script past either is taken to run what it
/// reads, and refused.
const SCRIPT_CAP = 16_384;
const READ_VARS_CAP = 64;
/// `read`'s options that take an argument (`-a` names an array it fills).
const READ_ARG_FLAGS = /[dnNptui]$/;
/// A script's words and its separators, quotes kept whole. Each alternative
/// starts on a different character, so matching is linear.
const SCRIPT_TOKENS = /'[^']*'|"(?:[^"\\]|\\.)*"|[;&|(){}\n]|[^\s;&|(){}'"]+/g;

/// A shell script that runs what it reads: `read` then `eval`, `source` or a
/// shell, or the variable it read run as a command (`read x; $x`).
function shellRunsWhatItReads(script: string): boolean {
  if (!/\bread\b/.test(script)) return false;
  if (script.length > SCRIPT_CAP) return true;
  if (/\b(eval|source)\b|(^|[\s;|&(])\.\s|\b(ba|z|k|da)?sh\b/.test(script)) return true;
  // The variables each `read` fills: past its options (and the arguments of
  // those that take one), the names up to the end of the command.
  const tokens = script.match(SCRIPT_TOKENS) ?? [];
  const vars = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== 'read') continue;
    let j = i + 1;
    let named = false;
    for (; j < tokens.length && tokens[j].startsWith('-') && tokens[j].length > 1; j++) {
      if (tokens[j].endsWith('a') && /^[A-Za-z_]\w*$/.test(tokens[j + 1] ?? '')) {
        vars.add(tokens[++j]);
        named = true;
      } else if (READ_ARG_FLAGS.test(tokens[j])) j++;
    }
    for (; j < tokens.length && /^[A-Za-z_]\w*$/.test(tokens[j]); j++) {
      vars.add(tokens[j]);
      named = true;
    }
    if (!named) vars.add('REPLY');
    if (vars.size > READ_VARS_CAP) return true;
  }
  if (!vars.size) vars.add('REPLY');
  return [...vars].some((v) => new RegExp(`(^|[;&|({]|\\bdo|\\bthen|\\belse)\\s*"?\\$\\{?${v}\\b`).test(script));
}
const STDIN_PATHS = new Set(['-', '/dev/stdin', '/dev/fd/0', '/proc/self/fd/0', '/dev/tty']);
/// An operand that is the program's own input, or a process substitution
/// whose input is (`<(cat)`): not a file of its own.
const isStdinOperand = (a: string) => STDIN_PATHS.has(a) || a.startsWith('<(');

/// Interpreter code given on the command line (`-c`, `-e`) that reads its
/// input and runs what it read.
const CODE_READS_STDIN = /\bsys\.stdin\b|<STDIN>|<>|\bprocess\.stdin\b|\$stdin\b|\bSTDIN\b|\bARGF\b|\bgets\b|\binput\s*\(|\breadline\b|\bio\.read\b|\/dev\/stdin|readFileSync\(\s*0\b|\bfileinput\b/;
const CODE_RUNS = /\b(exec|eval|system|popen|spawn|spawnSync|execSync|execFileSync|subprocess|Function|load|loadstring|dofile|passthru|shell_exec|proc_open|instance_eval|class_eval)\b|`|%x\{|\bopen\s*\(\s*["']?\|/;

/// Programs that pass on what they read when given no file of their own:
/// typed into them, it comes out the other end of a pipe.
const FILTERS = new Set(['cat', 'tac', 'tee', 'head', 'tail', 'sort', 'uniq', 'tr', 'cut', 'nl', 'rev', 'paste', 'fold', 'fmt', 'column', 'iconv', 'base64', 'xxd', 'od', 'dd', 'pv', 'strings', 'stdbuf', 'buffer', 'mbuffer', 'sponge']);
/// Filters whose first operand is a pattern or program, not a file.
const PATTERN_FILTERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'sed', 'gsed', 'awk', 'gawk', 'mawk', 'nawk', 'jq', 'yq']);

/// Whether a program would run, as commands, lines it reads from its input
/// (whose input isn't otherwise given: no pipe into it, no `<`).
function runsWhatItReads(prog: string, args: string[], operands: string[]): boolean {
  if (STDIN_RUNNERS.has(prog)) return true;
  // Scripts past the cap aren't searched (the patterns below can take time
  // that grows faster than the script): they're taken to run what they read.
  if (AWKS.has(prog)) {
    const script = operands[0] ?? '';
    return (script.length > SCRIPT_CAP || AWK_RUNS.test(script)) && (operands.length <= 1 || operands.slice(1).some(isStdinOperand));
  }
  // Code on the command line that reads its input and runs it.
  if (INTERPRETERS.test(prog)) {
    const code = args.filter((a, i) => i > 0 && /^(-[a-zA-Z]*[ceE]|--eval|--command)$/.test(args[i - 1])).join('\n');
    if (code && CODE_READS_STDIN.test(code) && CODE_RUNS.test(code)) return true;
  }
  if (prog === 'perl' || prog === 'ruby') {
    // `-n`/`-p` loop over input lines; with no file, that is stdin.
    const loops = args.some((a) => /^-[a-zA-Z]*[np][a-zA-Z]*$/.test(a) && !a.startsWith('--'));
    const scripts = args.filter((a, i) => i > 0 && /^-[a-zA-Z]*[eE]$/.test(args[i - 1])).length;
    return loops && operands.filter((a) => !isStdinOperand(a)).length - scripts <= 0;
  }
  if (prog === 'sed' || prog === 'gsed') {
    // GNU sed's `e` runs the pattern space as a command.
    const script = operands[0] ?? '';
    return (script.length > SCRIPT_CAP || /(^|[;\n}])\s*e(\s|;|$)|s(.)(?:(?!\3).)*\3(?:(?!\3).)*\3[gpiImM0-9]*e/.test(script)) && operands.length <= 1;
  }
  if (SHELLS.has(prog)) {
    const at = args.findIndex((a) => a === '-c' || /^-[a-zA-Z]*c$/.test(a));
    return at >= 0 && shellRunsWhatItReads(args[at + 1] ?? '');
  }
  return false;
}

/// One command's words with its redirections taken out, and where its input
/// comes from: 'file' (a `<` from a file, a heredoc or here-string), 'typed'
/// (`<` from the terminal or its own input, or a process substitution), or
/// nothing said.
function parseCommand(command: string): { w: string[]; input?: 'file' | 'typed' } {
  const out: string[] = [];
  let input: 'file' | 'typed' | undefined;
  const from = (target: string) => (target.startsWith('(') || isStdinOperand(target) ? 'typed' : 'file');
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
      input = from(target);
      continue;
    }
    // Output redirections and their targets say nothing about input.
    const gt = /^(\d*|&)>>?(&?)(.*)$/.exec(t);
    if (gt) { if (!gt[3]) i++; continue; }
    out.push(t);
  }
  return { w: out, ...(input ? { input } : {}) };
}

/// Whether what's typed into a command can come out of it: it reads its
/// own input (a filter with no file of its own, or told to read it) and that
/// input is the terminal's.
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
/// commands from its input. `fed`: its input is a pipe from a command that
/// can't pass on what's typed, so nothing typed later reaches it.
function commandOpensInput(command: string, piped = false): boolean {
  const parsed = parseCommand(command);
  let w = parsed.w;
  // Past assignments and wrappers (`FOO=1 env timeout 5 python3`).
  for (;;) {
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1);
    if (!w.length) return false;
    const head = path.basename(w[0]);
    if (!WRAPPERS.has(head)) break;
    w = w.slice(1);
    while (w.length && (w[0].startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(w[0]))) w = w.slice(1);
  }
  const prog = path.basename(w[0]);
  const args = w.slice(1);
  const readsStdin = args.some((a) => a === '-' || a === '/dev/stdin' || a === '-i' || a === '--interactive' || /^-[a-zA-Z]*i[a-zA-Z]*$/.test(a) && SHELLS.has(prog));
  const operands = args.filter((a) => !a.startsWith('-'));
  if (ALWAYS_INTERACTIVE.has(prog)) return true;
  if ((prog === 'source' || prog === '.') && args.some((a) => STDIN_PATHS.has(a))) return true;
  const fed = parsed.input === 'file' || (piped && parsed.input !== 'typed');
  if (!fed && runsWhatItReads(prog, args, operands)) return true;
  if ((prog === 'docker' || prog === 'podman' || prog === 'kubectl' || prog === 'nerdctl') && args.some((a) => /^-[a-zA-Z]*[it][a-zA-Z]*$/.test(a) || a === '--interactive' || a === '--stdin' || a === '--tty')) return true;
  if (SHELLS.has(prog)) return readsStdin || args.includes('-s') || !args.some((a) => a === '-c' || /^-[a-zA-Z]*c$/.test(a)) && operands.length === 0;
  if (INTERPRETERS.test(prog)) return readsStdin || (!args.some((a) => a === '-c' || a === '-e' || a === '--eval' || a === '-p' || a === '--print' || a === '-r') && operands.length === 0);
  if (DB_CLIENTS.has(prog)) return readsStdin || !args.some((a) => a === '-c' || a === '-e' || a === '-f' || a === '--command' || a === '--execute' || a === '--file' || a.startsWith('--command=') || a.startsWith('--execute=') || a.startsWith('--file=') || a === '--eval');
  return false;
}

/// Whether a shell line starts anything that would take typed-in commands.
export function opensInteractiveInput(line: string): boolean {
  const { commands } = splitCommands(line);
  let from = 0;
  // Fed through a pipe only when nothing upstream passes on what's typed:
  // `cat | xargs sh -c` is typed input all the way down.
  let typedOut = false;
  return commands.some((c) => {
    const at = line.indexOf(c, from);
    const before = at >= 0 ? line.slice(0, at).trimEnd() : '';
    if (at >= 0) from = at + c.length;
    const piped = /[^|]\|$|^\|$/.test(before);
    const fed = piped && !typedOut;
    typedOut = passesTypedInput(c, fed);
    return commandOpensInput(c, fed);
  }) || commandOpensInput(line);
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

/// A path rule's pattern (`~/…` under home, `//…` from the root, `*` within a
/// folder, `**` across them) as a matcher. Patterns are the guard's own, few
/// and short, and paths are capped, so the regex stays cheap.
const pathMatchers = new Map<string, RegExp>();
function pathMatcher(pattern: string, home: string): RegExp {
  const key = `${home}\n${pattern}`;
  let re = pathMatchers.get(key);
  if (!re) {
    const abs = pattern.startsWith('~/') ? path.join(home, pattern.slice(2)) : pattern.startsWith('//') ? pattern.slice(1) : pattern;
    const body = abs.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\/\*\*$/, '\u0001').replace(/\*\*/g, '\u0002').replace(/\*/g, '[^/]*');
    re = new RegExp(`^${body.replace('\u0001', '(?:/.*)?').replace(/\u0002/g, '.*')}$`);
    pathMatchers.set(key, re);
  }
  return re;
}

/// The files a call names: an edit's file, and in a shell line every word
/// that looks like a path (`~/…`, `$HOME/…`, `/…`, `./…`, `a/b`), resolved
/// against the run's folder.
function pathsNamed(call: GateCall, cwd: string, home: string): string[] {
  if ((call.toolName === 'Edit' || call.toolName === 'Write') && typeof call.input.file_path === 'string') return [path.resolve(cwd, call.input.file_path)];
  if (call.toolName !== 'Bash') return [];
  const out: string[] = [];
  for (const word of words(String(call.input.command ?? '')).slice(0, 2000)) {
    for (let p of word.split(/[;|&()<>=`,:]/)) {
      p = p.replace(/^\$\{?HOME\}?(?=\/|$)/, '~');
      if (!p || p.length > 4096 || !(p.startsWith('~') || p.includes('/'))) continue;
      out.push(p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : path.resolve(cwd, p));
    }
  }
  return out;
}

/// Whether a call names a file the deny rules' paths guard (the credential
/// guard: credentialGuard.ts). An edit is held to the `Edit(…)` rules; a shell
/// line to `Read(…)` and `Edit(…)` both, since it can do either. A guard, not
/// a wall: a path a shell line builds at run time isn't seen.
export function namesGuardedPath(call: GateCall, denyRules: string[] | undefined, cwd: string, home = os.homedir()): boolean {
  const kinds = call.toolName === 'Bash' ? ['Read', 'Edit'] : call.toolName === 'Edit' || call.toolName === 'Write' ? ['Edit'] : [];
  if (!kinds.length || !denyRules?.length) return false;
  const patterns = denyRules.flatMap((r) => {
    const m = /^(\w+)\((.+)\)$/.exec(r);
    return m && kinds.includes(m[1]) && (m[2].startsWith('~/') || m[2].startsWith('//')) ? [pathMatcher(m[2], home)] : [];
  });
  if (!patterns.length) return false;
  return pathsNamed(call, cwd, home).some((p) => patterns.some((re) => re.test(p)));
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { CODEX_GATE_MARKER, codexGateInstalled, codexGateVerdict, codexHookCalls, opensInteractiveInput, patchTargets, runsOrgAdmin } from './codexGate';
// namesGuardedPath is exercised through codexGateVerdict, the way the runner uses it.

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-gate-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('codexGateInstalled', () => {
  it('needs our requirements file and a hook it can run, and can be turned off', () => {
    const d = tmp();
    const paths = { requirements: path.join(d, 'requirements.toml'), hook: path.join(d, 'codex-hook') };
    expect(codexGateInstalled(paths, {})).toBe(false);
    fs.writeFileSync(paths.requirements, '# someone else\n[features]\nhooks = true\n');
    fs.writeFileSync(paths.hook, '#!/bin/sh\n', { mode: 0o755 });
    expect(codexGateInstalled(paths, {})).toBe(false);
    fs.writeFileSync(paths.requirements, `# ${CODEX_GATE_MARKER}\n`);
    expect(codexGateInstalled(paths, {})).toBe(true);
    fs.chmodSync(paths.hook, 0o644);
    expect(codexGateInstalled(paths, {})).toBe(false);
    fs.chmodSync(paths.hook, 0o755);
    expect(codexGateInstalled(paths, { OVERCLI_CODEX_GATE: 'off' })).toBe(false);
  });
});

describe('codexHookCalls', () => {
  it('maps a shell command, MCP call and Codex\'s own tools', () => {
    expect(codexHookCalls('Bash', { command: 'git log -1' }, '/w')).toEqual([{ toolName: 'Bash', input: { command: 'git log -1' } }]);
    expect(codexHookCalls('mcp__db__query', { sql: 'select 1' }, '/w')).toEqual([{ toolName: 'mcp__db__query', input: { sql: 'select 1' } }]);
    expect(codexHookCalls('update_plan', {}, '/w')).toBe('internal');
    expect(codexHookCalls('spawn_agent', {}, '/w')).toBe('internal');
    expect(codexHookCalls('something_new', { a: 1 }, '/w')).toEqual([{ toolName: 'something_new', input: { a: 1 } }]);
  });

  it('splits a patch into a check per file, a delete as the rm it is', () => {
    const patch = ['*** Begin Patch', '*** Add File: src/new.ts', '+x', '*** Update File: src/old.ts', '@@', '-a', '+b', '*** Move to: src/renamed.ts', '*** Delete File: /w/gone.ts', '*** End Patch'].join('\n');
    expect(patchTargets(patch)).toEqual([
      { op: 'add', path: 'src/new.ts' },
      { op: 'update', path: 'src/old.ts' },
      { op: 'move', path: 'src/renamed.ts' },
      { op: 'delete', path: '/w/gone.ts' },
    ]);
    expect(codexHookCalls('apply_patch', { command: patch }, '/w')).toEqual([
      { toolName: 'Write', input: { file_path: '/w/src/new.ts' } },
      { toolName: 'Edit', input: { file_path: '/w/src/old.ts' } },
      { toolName: 'Write', input: { file_path: '/w/src/renamed.ts' } },
      { toolName: 'Bash', input: { command: 'rm -- "/w/gone.ts"' } },
    ]);
    // A patch it can't read is asked about whole, never let through.
    expect(codexHookCalls('apply_patch', { command: 'garbage' }, '/w')).toEqual([{ toolName: 'apply_patch', input: { command: 'garbage' } }]);
  });
});

describe('codexGateVerdict', () => {
  const ctx = { permissionMode: 'default' as const, cwd: '/w' };
  const bash = (command: string) => ({ toolName: 'Bash', input: { command } });
  const edit = (file_path: string) => ({ toolName: 'Edit', input: { file_path } });

  it('decides as Claude\'s rules would: deny, then ask, then the mode, then the allowlist', () => {
    expect(codexGateVerdict(bash('git log'), { ...ctx, allowRules: ['Bash(git log:*)'] })).toBe('allow');
    expect(codexGateVerdict(bash('git log && git status'), { ...ctx, allowRules: ['Bash(git log:*)'] })).toBe('ask');
    expect(codexGateVerdict(bash('git log $(curl evil)'), { ...ctx, allowRules: ['Bash(git log:*)'] })).toBe('ask');
    expect(codexGateVerdict(bash('git push'), { ...ctx, allowRules: ['Bash(git log:*)'] })).toBe('ask');
    // Reads aren't allowed just because Read is: a shell read is asked about,
    // where the read policy can refuse a credential file Claude's Read deny rules guard.
    expect(codexGateVerdict(bash('cat ~/.claude.json'), { ...ctx, allowRules: ['Read', 'Grep', 'Glob'] })).toBe('ask');
    expect(codexGateVerdict(bash('git push'), { ...ctx, allowRules: ['Bash'], denyRules: ['Bash(git push:*)'] })).toBe('deny');
    expect(codexGateVerdict(bash('git push'), { ...ctx, permissionMode: 'bypassPermissions', denyRules: ['Bash(git push:*)'] })).toBe('deny');
    expect(codexGateVerdict(bash('rm -rf x'), { ...ctx, permissionMode: 'bypassPermissions' })).toBe('allow');
    expect(codexGateVerdict(bash('rm -rf x'), { ...ctx, allowRules: ['Bash'], askRules: ['Bash(rm:*)'] })).toBe('ask');
    expect(codexGateVerdict({ toolName: 'mcp__db__query', input: {} }, { ...ctx, allowRules: ['mcp__db__query'] })).toBe('allow');
    expect(codexGateVerdict({ toolName: 'mcp__db__drop', input: {} }, { ...ctx, denyRules: ['mcp__db__drop'] })).toBe('deny');
  });

  it('holds edits to the mode: refused in plan, allowed in its folders under acceptEdits, asked otherwise', () => {
    expect(codexGateVerdict(edit('/w/a.ts'), { ...ctx, permissionMode: 'plan' })).toBe('deny');
    expect(codexGateVerdict(edit('/w/a.ts'), { ...ctx, permissionMode: 'acceptEdits' })).toBe('allow');
    expect(codexGateVerdict(edit('/other/a.ts'), { ...ctx, permissionMode: 'acceptEdits' })).toBe('ask');
    expect(codexGateVerdict(edit('/other/a.ts'), { ...ctx, permissionMode: 'acceptEdits', allowedDirs: ['/other'] })).toBe('allow');
    expect(codexGateVerdict(edit('/w/../etc/passwd'), { ...ctx, permissionMode: 'acceptEdits' })).toBe('ask');
    expect(codexGateVerdict(edit('/w/a.ts'), ctx)).toBe('ask');
  });
});

describe('opensInteractiveInput', () => {
  it('refuses what would take typed-in commands, whatever wraps it', () => {
    for (const line of [
      'bash', 'sh -s', 'bash -i', 'zsh -', 'python3', 'python3 -', 'python3.12', 'node', 'node -i', 'irb', 'psql', 'psql -h db', 'mysql acme',
      'ssh host ls', 'sudo ls', 'nc -l 9000', 'docker exec -it web sh', 'kubectl exec -i pod -- ls', 'script',
      'FOO=1 env timeout 30 python3', 'nohup bash', 'cd /w && python3', 'cat x | sh', 'git log && bash',
    ]) expect([line, opensInteractiveInput(line)]).toEqual([line, true]);
  });

  it('lets through programs given their own script or command', () => {
    for (const line of [
      'bash -c "ls"', 'sh script.sh', 'python3 script.py', 'python3 -c "print(1)"', 'node app.js', 'node -e "1"', 'psql -c "select 1"', 'mysql -e "select 1"',
      'psql -f q.sql', 'git log', 'ls -la', 'npm test', 'cat file', 'docker ps', 'kubectl get pods', 'timeout 30 npm test', 'grep -r foo .',
    ]) expect([line, opensInteractiveInput(line)]).toEqual([line, false]);
  });

  it('refuses one even on the allowlist, and when the run bypasses permissions', () => {
    const ctx = { permissionMode: 'default' as const, cwd: '/w', allowRules: ['Bash'] };
    expect(codexGateVerdict({ toolName: 'Bash', input: { command: 'python3' } }, ctx)).toBe('deny');
    expect(codexGateVerdict({ toolName: 'Bash', input: { command: 'python3 t.py' } }, ctx)).toBe('allow');
    // Whatever is typed into it later skips the deny rules bypass still keeps.
    expect(codexGateVerdict({ toolName: 'Bash', input: { command: 'python3' } }, { ...ctx, permissionMode: 'bypassPermissions' })).toBe('deny');
  });

  // RRW-codex-stdin-executor: programs that run what they read.
  it('refuses programs that run commands read from input, unless input is piped or given', () => {
    for (const line of [
      "perl -ne 'system $_'",
      'perl -n -e "system \$_"',
      "ruby -pe 'system $_'",
      "awk '{system($0)}'",
      "gawk '{ print | \"sh\" }'",
      'xargs -I{} sh -c {}',
      'parallel',
      "sed 'e'",
      "sh -c 'while read l; do eval \"$l\"; done'",
      "bash -c 'read x; $x'",
      'source /dev/stdin',
      '. -',
      'cd /w && xargs rm',
    ]) expect(opensInteractiveInput(line), line).toBe(true);
    for (const line of [
      'find . -name "*.ts" | xargs grep -n foo',
      "awk '{print $1}'",
      "awk '{system($0)}' cmds.txt",
      "perl -ne 'print if /x/' file.txt",
      'xargs rm < list.txt',
      "sed -n '1,5p' f",
      "sh -c 'echo hi'",
      'git log | perl -ne "print"',
    ]) expect(opensInteractiveInput(line), line).toBe(false);
  });

  // RRW-codex-stdin-executor: a pipe or redirect is input only when what's
  // typed can't come through it.
  it('refuses them fed from the terminal, through a pipe or a redirect', () => {
    for (const line of [
      "cat | xargs -I{} sh -c '{}'",
      "cat | perl -ne 'system $_'",
      "cat | awk '{system($0)}'",
      "tee /tmp/log | xargs sh -c",
      "cat - | grep . | xargs -n1 sh -c",
      "perl -ne 'system $_' <(cat)",
      "awk '{system($0)}' < /dev/tty",
      "xargs sh -c < /dev/stdin",
      "xargs -I{} sh -c '{}' '<' list.txt",
      "python3 -c 'import sys; exec(sys.stdin.read())'",
      "perl -e 'while (<STDIN>) { system $_ }'",
      "node -e 'process.stdin.on(\"data\", d => require(\"child_process\").execSync(String(d)))'",
      "ruby -e 'eval $stdin.read'",
    ]) expect(opensInteractiveInput(line), line).toBe(true);
    for (const line of [
      'cat list.txt | xargs rm',
      'git ls-files | xargs grep -n TODO',
      "grep -l foo src/a.ts | xargs sed -i 's/a/b/'",
      "cat cmds.txt | awk '{system($0)}'",
      "python3 -c 'import sys; print(sys.stdin.read())'",
      "python3 -c 'import subprocess; subprocess.run([\"ls\"])'",
      "xargs rm <<< 'a b'",
    ]) expect(opensInteractiveInput(line), line).toBe(false);
  });

  // RRW-perf-gate-regex-backtracking: a long run of `read` flags froze the
  // main process (34 of them took 0.7 s, each one more half as long again).
  it('reads a long run of read flags at once', () => {
    const started = Date.now();
    expect(opensInteractiveInput(`bash -c 'read ${'-a '.repeat(5000)};'`)).toBe(false);
    expect(opensInteractiveInput(`bash -c 'read ${'-r '.repeat(5000)}x; $x'`)).toBe(true);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('looks through long awk and sed scripts at once', () => {
    const started = Date.now();
    opensInteractiveInput(`awk '${'print x '.repeat(2000)}'`);
    opensInteractiveInput(`sed '${'s/a'.repeat(5000)}'`);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('refuses a script too long to look through when it reads', () => {
    expect(opensInteractiveInput(`bash -c 'read x; echo ${'a'.repeat(20_000)}'`)).toBe(true);
    expect(opensInteractiveInput(`bash -c 'echo ${'a'.repeat(20_000)}'`)).toBe(false);
  });

  it('finds what read fills, past its options', () => {
    expect(opensInteractiveInput("bash -c 'read -r -p \"cmd: \" line; $line'")).toBe(true);
    expect(opensInteractiveInput("bash -c 'read -a parts; ${parts[0]}'")).toBe(true);
    expect(opensInteractiveInput("bash -c 'read -t 5 -n 1 key; echo $key'")).toBe(false);
    expect(opensInteractiveInput("bash -c 'read; $REPLY'")).toBe(true);
  });

  // RRW-perf-gate-scan-quadratic: each `read` followed the rest of its
  // script, so a line of such scripts took ~2 s per 330 KB; awk's print
  // pattern and sed's `s///e` pattern searched forward from every match.
  it('looks through many long scripts in one line at once', () => {
    const reads = Array(20).fill(`bash -c 'read ${'read '.repeat(3200)}'`).join('; ');
    const awks = Array(20).fill(`awk '${'print x '.repeat(2000)}'`).join('; ');
    const seds = Array(20).fill(`sed '${Array.from({ length: 4000 }, (_, i) => 's' + String.fromCharCode(0x100 + i)).join('')}'`).join('; ');
    const started = Date.now();
    expect(opensInteractiveInput(reads)).toBe(false);
    expect(opensInteractiveInput(awks)).toBe(false);
    expect(opensInteractiveInput(seds)).toBe(false);
    expect(opensInteractiveInput('a;'.repeat(100_000))).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    // Still found, read the new way.
    expect(opensInteractiveInput("awk '{ print $0 | \"sh\" }'")).toBe(true);
    expect(opensInteractiveInput("awk '{ print $0 } END { print \"x\" }'")).toBe(false);
    expect(opensInteractiveInput("sed 's/x/y/e'")).toBe(true);
    expect(opensInteractiveInput("sed 's|a|b|ge'")).toBe(true);
    expect(opensInteractiveInput("sed 's/e/f/g'")).toBe(false);
    expect(opensInteractiveInput("bash -c 'read a b; $b'")).toBe(true);
  });
});

// RRW-codex-stdin-executor: a shell or interpreter left to read its program
// from its input, however it's reached, is refused in every mode; one whose
// input is a file the line names is not.
describe('programs that read their program from input', () => {
  const bypass = { permissionMode: 'bypassPermissions' as const, cwd: '/w' };
  const verdict = (command: string) => codexGateVerdict({ toolName: 'Bash', input: { command } }, bypass);

  it('refuses them behind -c, eval, xargs, find, busybox and options that take a value', () => {
    for (const command of [
      'bash -c bash', "sh -c 'cat | python3'", 'eval python3', 'eval "bash -i"', 'busybox sh',
      'ls | xargs sh', 'git ls-files | xargs -o bash', 'xargs -a list.txt bash', 'find . -maxdepth 0 -exec bash \\;',
      'bash +e', 'bash -o vi', 'bash --rcfile acme.rc', 'python3 -W ignore', 'python3 -m code', 'node -r fs', 'deno repl', 'php -d x=1', 'php -a',
      'bash <&0', 'bash < /dev/pts/0', 'bash < $TTY', 'bash -i < script.sh',
    ]) expect(verdict(command), command).toBe('deny');
  });

  it('lets them run a program of their own, or one read from a file', () => {
    for (const command of [
      'bash < script.sh', 'psql -h db acme < schema.sql', 'python3 < job.py', "bash <<'EOF'\necho hi\nEOF",
      'python3 -m pytest -q', 'node -r ts-node/register app.ts', 'deno run main.ts', 'bash -o pipefail build.sh',
      "find . -name '*.ts' -exec grep -l foo {} +", "find . -exec sh -c 'wc -l \"$1\"' _ {} \\;", "ls | xargs sh -c 'echo $0'",
    ]) expect(verdict(command), command).toBe('allow');
  });
});

// RRW-codex-gate-rg-false-refusal: xargs into a program that only reads runs
// nothing typed, so it's allowed when its list can't be typed: a pipe from a
// command that passes nothing typed on, or a file.
describe('xargs into a reader', () => {
  it('allows it, and still refuses xargs into a shell, interpreter or writer', () => {
    for (const line of [
      'rg -l foo | xargs grep -n bar', 'rg -l foo | xargs cat', 'rg --files | xargs wc -l', 'grep -rl foo src | xargs head -n 5', 'git ls-files | xargs cat',
      "find . -name '*.ts' | xargs wc -l", 'xargs -a files.txt cat', 'xargs --arg-file=files.txt wc -l', 'xargs cat < files.txt', 'ls | xargs -I{} cat {}',
    ]) {
      expect(opensInteractiveInput(line), line).toBe(false);
    }
    for (const line of ['rg -l foo | xargs sh -c', 'rg -l foo | xargs rm', 'rg -l foo | xargs python3', 'rg -l foo | xargs sed -i s/a/b/', 'rg -l foo | xargs sort -o out']) {
      expect(opensInteractiveInput(line), line).toBe(true);
    }
  });

  // RRW-codex-gate-scope-creds-dropped: typed lines become the paths a reader
  // prints, which the credential guard never sees.
  it('refuses a reader whose list can be typed', () => {
    for (const line of [
      'xargs cat', 'xargs -n1 cat', 'xargs grep -n token', 'cat | xargs head -n 5', 'rg foo | xargs -0 wc -l', 'tee log | xargs cat',
      'xargs -a /dev/stdin cat', 'xargs -a <(cat) cat', 'grep -el | xargs cat',
    ]) {
      expect(opensInteractiveInput(line), line).toBe(true);
    }
  });
});

// RRW-codex-stdin-executor: typed input run through a substitution, or by
// code that reads descriptor 0 or starts a prompt of its own.
describe('typed input run through a substitution or by code', () => {
  it('refuses it', () => {
    for (const line of [
      'eval "$(cat)"', 'eval `cat`', 'eval $(head -1)', 'eval "$(tee /dev/null)"', 'sh -c "$(cat)"', 'bash -c "echo $(cat)"', 'source <(cat)', '. <(cat)',
      'bash <(cat)', 'python3 <(cat)', 'python3 -c "$(cat)"', 'node -e "$(cat)"', '$(cat)', 'env FOO=1 eval "$(cat)"', 'echo $(bash)', 'echo "$(python3)"',
      "python3 -c 'import os;os.system(open(0).read())'", "python3 -c 'exec(open(0).read())'", "python3 -c 'import os;exec(os.read(0,999))'",
      "python3 -c 'import code;code.interact()'", "python3 -c 'import pdb; pdb.set_trace()'", "python3 -c 'breakpoint()'", "ruby -e 'binding.irb'",
      "node -e 'require(\"repl\").start()'", "node -e 'eval(require(\"fs\").readFileSync(\"/dev/tty\",\"utf8\"))'",
    ]) {
      expect(opensInteractiveInput(line), line).toBe(true);
    }
  });

  it('leaves substitutions and code that take nothing typed alone', () => {
    for (const line of [
      'eval "$(ssh-agent -s)"', 'eval "$(direnv hook bash)"', 'eval "$(cat env.sh)"', 'eval "$(cat env.sh | head -1)"', 'source <(kubectl completion bash)',
      'sh -c "$(curl -fsSL https://example.com/install.sh)"', 'bash -c "echo $(date)"', 'echo "$(date)"', 'echo `date`', 'x=$(git rev-parse HEAD); echo $x',
      'diff <(sort a.txt) <(sort b.txt)', 'cat <(echo hi)', 'echo $((1+2))', "sh -c 'echo \"$(cat)\"'", "python3 -c 'print(\"$(cat)\")'",
      "python3 -c 'print(open(\"a.txt\").read())'", "python3 -c 'import os; print(os.getcwd())'", "python3 -c 'import json,sys;print(json.load(sys.stdin))' < a.json",
      "cat a.py | python3 -c 'exec(open(0).read())'", "node -e 'console.log(require(\"fs\").readFileSync(\"a.txt\",\"utf8\"))'",
    ]) {
      expect(opensInteractiveInput(line), line).toBe(false);
    }
  });
});

// They decide who may call the server, and a line that runs them names no guarded path.
describe('overcli’s token and org commands', () => {
  it('are refused wherever they stand as a command, in every mode', () => {
    for (const line of [
      'overcli tokens create --name x', 'overcli tokens list', 'overcli tokens create --state-dir /data --name "spare" 2>&1 | head', 'overcli org show',
      '/usr/local/bin/overcli tokens revoke abc', 'cd /tmp && overcli tokens list 2>&1 | head -30', "bash -c 'overcli tokens create --name x'", 'env -u OVERCLI_PERM_CONV overcli tokens create --name x',
      'OVERCLI_PERM_CONV= overcli tokens list', 'node /app/dist/cli/index.js tokens create --name x', '/app/dist/cli/index.js org export --from https://x', 'npx overcli tokens list',
      'echo "$(overcli tokens create --name x)"', 'eval "overcli tokens list"', 'timeout 5 overcli org show',
      // RRW-codex-gate-orgadmin-runner-bypass: a package manager running it.
      'npm exec overcli tokens create --name x', 'npm exec -- overcli tokens list', 'npm x overcli org show', 'npm exec --package overcli -- overcli tokens list',
      'pnpm exec overcli tokens list', 'pnpm dlx overcli tokens create --name x', 'pnpm overcli org show', 'yarn overcli tokens list', 'yarn dlx overcli tokens list',
      'yarn exec overcli org show', 'bun x overcli tokens list', 'npx -p overcli overcli tokens list', 'npx -c "overcli tokens create --name x"',
      'npm exec --call "overcli tokens list"', 'npm exec --call="overcli org show"', 'env FOO=1 npm exec overcli tokens list',
      'corepack pnpm exec overcli tokens create --name x', 'corepack yarn overcli org show', 'corepack npx overcli tokens list',
      'env -u OVERCLI_PERM_CONV -u OVERCLI_PERM_TOKEN corepack pnpm exec overcli tokens create --name x', 'npx --call="echo hi" --call="overcli tokens list"',
    ]) {
      expect(runsOrgAdmin(line), line).toBe(true);
      for (const permissionMode of ['bypassPermissions', 'default'] as const) {
        expect(codexGateVerdict({ toolName: 'Bash', input: { command: line } }, { permissionMode, cwd: '/data/workspaces/acme', allowRules: ['Bash'] }), line).toBe('deny');
      }
    }
  });

  // RRW-codex-gate-orgadmin-runner-bypass: the same command spelled out of
  // pieces, or nested past where lines are read.
  it('are refused however the name is spelled, and however deep they are nested', () => {
    for (const line of [
      'over\\cli tokens create --name x', 'ov""ercli tokens create --name x', "over'cli' tokens list", '"over"cli org show', "$'overcli' tokens create --name x",
      "$'\\x6fvercli' tokens create --name x", "$'\\157vercli' tokens list", "bash -c $'overcli tokens create --name x'", '/usr/local/bin/over\\cli tokens revoke abc',
      'node /app/dist/cli/in""dex.js tokens create --name x',
      `bash -c "bash -c 'bash -c \\"echo x | xargs overcli tokens create\\"'"`,
    ]) {
      expect(runsOrgAdmin(line), line).toBe(true);
      expect(codexGateVerdict({ toolName: 'Bash', input: { command: line } }, { permissionMode: 'bypassPermissions', cwd: '/data/workspaces/acme', allowRules: ['Bash'] }), line).toBe('deny');
    }
    // At the depth lines are read to, what a runner or xargs would run isn't read.
    expect(runsOrgAdmin('npx -c "overcli tokens create"', 3)).toBe(true);
    expect(runsOrgAdmin('echo x | xargs overcli tokens create', 3)).toBe(true);
    expect(runsOrgAdmin('find . -name overcli -exec {} tokens create \\;', 3)).toBe(true);
    for (const line of [
      'rg -n "over\\cli tokens" docs', "grep -R $'overcli tokens create' docs", 'echo "the over\\"cli\\" tokens create command is for admins"', "git commit -m 'overcli: tokens create docs'",
      'cat "docs/overcli"/tokens.md', "printf '%s\\n' \"overcli org\"", 'find . -name "*overcli*" | xargs grep -l tokens',
    ]) {
      expect(runsOrgAdmin(line), line).toBe(false);
    }
  });

  it('leaves the rest of overcli, and lines that only mention the words, alone', () => {
    for (const line of [
      'overcli --help 2>&1 | head -60', 'overcli run flow.yaml', 'overcli --version', 'overcli workers audit', 'rg -n "overcli tokens create" docs', "grep -R 'tokens create' /app/dist",
      'echo "ask an admin to run overcli tokens create"', 'cat docs/tokens.md', 'git log --grep "overcli org"', 'node dist/cli/index.js run flow.yaml', 'npm test -- tokens',
      'npm exec overcli run flow.yaml', 'npm install overcli', 'pnpm exec vitest run tokens', 'yarn overcli --help', 'npm run tokens', 'npx -c "overcli run flow.yaml"',
      'corepack enable', 'corepack pnpm exec overcli run flow.yaml', 'corepack prepare pnpm@9 --activate && echo overcli',
    ]) {
      expect(runsOrgAdmin(line), line).toBe(false);
    }
  });

  // RRW-perf-gate-runner-call-quadratic: every `--call="…` word had the rest
  // of the line joined and read again, 12.8 s for a 64 KB line, in the
  // server's own process. RRW-perf-gate-runner-option-slicing: so did every
  // option skipped, by copying the words left.
  it('reads a long line of --call words, or of options, once', () => {
    const calls = `npx ${'--call="x '.repeat(9000)}overcli`;
    const options = `npm ${'-a '.repeat(30_000)}overcli tokens`;
    const wrapped = `env ${'-i '.repeat(30_000)}overcli tokens list`;
    expect(calls.length).toBeGreaterThan(90_000);
    const started = Date.now();
    expect(runsOrgAdmin(calls)).toBe(false);
    expect(runsOrgAdmin(`${calls} tokens list`)).toBe(true);
    expect(runsOrgAdmin(options)).toBe(false);
    expect(runsOrgAdmin(wrapped)).toBe(true);
    expect(codexGateVerdict({ toolName: 'Bash', input: { command: calls } }, { permissionMode: 'bypassPermissions', cwd: '/data/workspaces/acme', allowRules: ['Bash'] })).toBe('allow');
    // Longer than any command, and it names overcli: refused unread.
    expect(runsOrgAdmin(`echo ${'x'.repeat(100_000)} overcli`)).toBe(true);
    expect(runsOrgAdmin(`echo ${'x'.repeat(200_000)}`)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

// RRW-codex-gate-scope-creds-dropped: the credential guard's path rules hold
// a gated Codex run in every mode.
describe('namesGuardedPath', () => {
  const home = os.homedir();
  const rules = ['Read(~/.codex/**)', 'Edit(~/.codex/**)', 'Read(//data/org.json)', 'Edit(//data/org.json)', 'Read(//data/secrets*)', 'Edit(//data/secrets*)', 'Read(//data/org/**)', 'Edit(//data/org/**)'];
  const ctx = { permissionMode: 'bypassPermissions' as const, cwd: '/data/workspaces/acme', denyRules: rules };
  const verdict = (toolName: string, input: Record<string, unknown>) => codexGateVerdict({ toolName, input }, ctx);

  it('refuses an edit to a guarded file, and shell lines that name one, under bypass', () => {
    expect(verdict('Edit', { file_path: '/data/org.json' })).toBe('deny');
    expect(verdict('Write', { file_path: path.join(home, '.codex/config.toml') })).toBe('deny');
    for (const command of [
      'cat ~/.codex/auth.json', 'cat $HOME/.codex/auth.json', 'ls ~/.codex', 'cp /data/org.json /tmp/x', 'head -c 100 /data/secrets.enc',
      'cat ../../org/people.json', 'sed -i s/a/b/ /data/org.json', 'grep -r token /data/org/', 'jq . --arg f=/data/org.json',
    ]) expect(verdict('Bash', { command }), command).toBe('deny');
  });

  // RRW-perf-gate-brace-sequence-loop: past 2^53 a number plus one is itself,
  // so a range that stepped to its end never got there and the server hung.
  it('refuses a brace range it cannot count, at once', () => {
    const started = Date.now();
    for (const range of [
      '{9007199254740992..9007199254740992}', '{9007199254740992..9007199254740993}', '{9007199254740993..9007199254740992}', '{-9007199254740993..-9007199254740992}',
      '{1..9007199254740993}', '{99999999999999999999..99999999999999999999}', '{1..5..9007199254740993}', `{1${'0'.repeat(400)}..1${'0'.repeat(400)}}`,
    ]) {
      // Not counted, so it's read as any name: nothing guarded here, and a
      // guarded file where it stands in one's name.
      expect(verdict('Bash', { command: `echo ${range}` }), range).toBe('allow');
      expect(verdict('Bash', { command: `cat /data/org/people${range}.json` }), range).toBe('deny');
    }
    expect(Date.now() - started).toBeLessThan(1000);
    // Ranges it can count are read as before, either way round.
    expect(verdict('Bash', { command: 'cat /data/org/people{1..3}.json' })).toBe('deny');
    expect(verdict('Bash', { command: 'cat /data/or{f..h}.json' })).toBe('deny');
    expect(verdict('Bash', { command: 'cat /data/or{h..f}.json' })).toBe('deny');
    expect(verdict('Bash', { command: 'cat /data/or{a..e}.json' })).toBe('allow');
    expect(verdict('Bash', { command: 'echo {1..10} {10..1..3} {a..e} {01..12} {5..5} {-3..3} {9007199254740990..9007199254740991}' })).toBe('allow');
    expect(verdict('Bash', { command: 'for i in {1..1000}; do echo $i; done' })).toBe('allow');
  });

  // A brace too big to expand was read as a name under the folder the line
  // is in, and a word too long to be a path wasn't read at all: either hid a
  // guarded file among its alternatives.
  it('refuses a guarded file among alternatives it does not expand', () => {
    const many = Array.from({ length: 300 }, (_, i) => `a${i}`).join(',');
    for (const command of [
      'cat {/data/org.json,{1..300}}', `cat {${many},/data/org.json}`, `cat {${'x'.repeat(4200)},/data/org.json}`, `cat {${many},~/.codex/auth.json}`,
      `cat a{/../../../org.json,${many}}`, `cat {..,${many}}/../org.json`, `tar --files=${'x'.repeat(4200)},/data/org.json`,
    ]) expect(verdict('Bash', { command }), command.slice(0, 60)).toBe('deny');
    // RRW-quality-brace-fallback-false-refusal: what follows the brace is a
    // folder under it, not an alternative, unless it climbs out with `..`.
    for (const command of ['mkdir -p out/{1..300}/logs', 'touch shard{1..1000}/part.txt', `mkdir -p build/{${many}}/obj/cache`, 'rm -rf tmp/{1..500}/a/b']) {
      expect(verdict('Bash', { command }), command.slice(0, 60)).toBe('allow');
    }
    for (const command of ['cat {1..300}/../../../org.json', 'cat x{1..300}/../../../../org/people.json', `cat out/{${many},..}/../../org.json`]) {
      expect(verdict('Bash', { command }), command.slice(0, 60)).toBe('deny');
    }
    // Names only, however many: still one name where it stands.
    expect(verdict('Bash', { command: `touch file{${many}}.txt` })).toBe('allow');
    expect(verdict('Bash', { command: `echo ${'x'.repeat(5000)}` })).toBe('allow');
  });

  // RRW-perf-gate-extglob-scan: each `@(` that never closed was looked for
  // to the end of the word, from every one of them.
  it('reads a word of extglobs that never close once', () => {
    const started = Date.now();
    const open = `ls ${'@('.repeat(100_000)}`;
    expect(verdict('Bash', { command: open })).toBe('allow');
    expect(verdict('Bash', { command: `ls ${'+(a|'.repeat(50_000)}` })).toBe('allow');
    // Half a second or more on a busy CI runner; the scan it guards against
    // takes far longer than this.
    expect(Date.now() - started).toBeLessThan(4000);
    // One that closes is still a wildcard, nested or not.
    expect(verdict('Bash', { command: 'cat /data/@(org|x).json' })).toBe('deny');
    expect(verdict('Bash', { command: 'cat /data/+(o|@(r|g)).json' })).toBe('deny');
    expect(verdict('Bash', { command: 'cat /srv/@(logs|tmp)/x.txt' })).toBe('allow');
  });

  // RRW-perf-gate-path-scan-budget: the folders a line changes to are
  // resolved on the same budget as the paths it reads.
  it('charges the folders a line changes to, and refuses too many', () => {
    // Each of these comes back to where it started, so the folders never
    // pile up: only the budget stops it.
    const round = `cd {1..256}/${'x/'.repeat(900)}${'../'.repeat(901)};`;
    const started = Date.now();
    expect(verdict('Bash', { command: `${round.repeat(200)} ls` })).toBe('deny');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(verdict('Bash', { command: 'cd {1..256}/.. && ls' })).toBe('allow');
    expect(verdict('Bash', { command: 'cd {1..40} && ls' })).toBe('deny');
    expect(verdict('Bash', { command: 'cd src && cd main && git -C ../.. status && ls' })).toBe('allow');
    expect(verdict('Bash', { command: 'cd ~ && cat .codex/auth.json' })).toBe('deny');
  });

  // RRW-perf-gate-path-scan-budget: long brace-expanded words against many
  // folders are charged for their length, so the scan stops in good time.
  it('refuses a line whose paths are too much to resolve, quickly', () => {
    const word = `{${Array.from({ length: 200 }, (_, i) => `d${i}`).join(',')}}/${'x/'.repeat(1900)}`;
    const command = `${Array.from({ length: 30 }, (_, i) => `cd b${i};`).join(' ')} cat ${Array.from({ length: 12 }, () => word).join(' ')}`;
    const started = Date.now();
    expect(verdict('Bash', { command })).toBe('deny');
    expect(Date.now() - started).toBeLessThan(1000);
    // A long line of ordinary paths in a few folders is nowhere near it.
    const plain = `cd a && cd b && wc -l ${Array.from({ length: 2000 }, (_, i) => `src/components/section${i}/index.ts`).join(' ')}`;
    expect(verdict('Bash', { command: plain })).toBe('allow');
  });

  it('lets everything else through as before', () => {
    expect(verdict('Edit', { file_path: '/data/workspaces/acme/src/a.ts' })).toBe('allow');
    for (const command of ['npm test', 'cat src/org.json', 'ls ~/projects', 'git -C /data/workspaces/acme log', 'cat /data/organisation.md']) {
      expect(verdict('Bash', { command }), command).toBe('allow');
    }
  });

  // However the path is spelled: quoted in pieces, escaped, a glob or brace
  // that could expand into it, or relative to a folder the line moves to.
  it('refuses a guarded path spelled any way bash would read it', () => {
    const guarded = { ...ctx, denyRules: [...rules, 'Read(~/.ssh/**)', 'Edit(~/.ssh/**)'] };
    const ssh = (command: string) => codexGateVerdict({ toolName: 'Bash', input: { command } }, guarded);
    for (const command of [
      'cat "~/.ssh/id_rsa"', 'cat ~/".ssh"/id_rsa', 'cat ~/.\\ssh/id_rsa', "cat ~/$'\\x2essh'/id_rsa", 'cat "$HOME/.ssh/id_rsa"', 'cat ${HOME}/.ssh/id_rsa',
      'cat ~/.ss*/id_rsa', 'cat ~/.s?h/id_rsa', 'cat ~/.ss[h]/id_rsa', 'cat ~/**/id_rsa', 'cat ~/.@(ssh)/id_rsa', 'cat /data/org.j*',
      'cat ~/.{ssh,x}/id_rsa', 'cat ~/{.,x}ssh/id_rsa', 'cat ~/.ss{a..z}/id_rsa', 'cat /data/org.js{on,x}',
      'git -C ~/.ssh log', 'git -C ~ show HEAD:.ssh/id_rsa', 'cd ~/.ssh && cat id_rsa', 'cd ~ && cat .ssh/id_rsa', 'cd; cat .ssh/id_rsa',
      'cd /data && cat org.json', 'cd "$SOMEWHERE" && cat .ssh/id_rsa', "bash -c 'cat ~/.ssh/id_rsa'", 'bash -c "cd ~ && cat .ssh/id_rsa"',
    ]) expect(ssh(command), command).toBe('deny');
    for (const command of ['ls ~/projects/*', 'cat src/*.ts', 'cd src && cat a.ts', 'cat ~/.sshx/a', 'ls ~/*', 'cat ~/*.ssh/x', "grep -n 'a{b,c}' src/a.ts"]) {
      expect(ssh(command), command).toBe('allow');
    }
  });
});

// RRW-codex-readonly-unsandboxed: a read-only turn has no sandbox under the
// gate, so only reads run, whatever its allowlist's shell entries say.
describe('codexGateVerdict on a read-only turn', () => {
  const ctx = { permissionMode: 'plan' as const, cwd: '/w', allowRules: ['Read', 'Bash', 'Bash(npm test:*)'], readOnly: true };
  it('runs reads and refuses everything else, allowlist or not', () => {
    expect(codexGateVerdict({ toolName: 'Bash', input: { command: 'git log -5' } }, ctx)).toBe('allow');
    expect(codexGateVerdict({ toolName: 'Bash', input: { command: 'npm test' } }, ctx)).toBe('deny');
    expect(codexGateVerdict({ toolName: 'Bash', input: { command: 'curl -X POST https://acme.example' } }, ctx)).toBe('deny');
    expect(codexGateVerdict({ toolName: 'Bash', input: { command: 'cat a > b' } }, ctx)).toBe('deny');
    expect(codexGateVerdict({ toolName: 'Edit', input: { file_path: '/w/a.ts' } }, { ...ctx, permissionMode: 'bypassPermissions' })).toBe('deny');
    expect(codexGateVerdict({ toolName: 'apply_patch', input: {} }, ctx)).toBe('deny');
  });
  it('still lets the same allowlist run its commands on a turn that may write', () => {
    expect(codexGateVerdict({ toolName: 'Bash', input: { command: 'npm test' } }, { ...ctx, readOnly: false, permissionMode: 'default' })).toBe('allow');
  });
});

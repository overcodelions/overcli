# Codex in the server image

Codex runs (Ergo, or any Codex model) are held to a worker's limits call by
call, the way Claude's are. The gate is Codex's alone; the one thing here
that reaches Claude too is that `overcli tokens` and `overcli org` refuse to
run inside any run's shell (below).

## How

Claude asks overcli about each tool call it isn't already allowed to make, and
overcli's rules decide: the step's allowlist and deny list, its permission
mode, the per-call check a worker's own turn uses, or a person's card.

Codex has no such prompt. It has hooks: a `PreToolUse` hook sees every shell
command and MCP call before it runs and can refuse it. The image installs one
as a **managed** hook, in `/etc/codex/requirements.toml` (from
`deploy/codex/requirements.toml`), owned by root:

- Codex runs it for every run without anyone trusting it first.
- `allow_managed_hooks_only = true`: no user, repo or plugin hook can replace
  it, and none can turn hooks off.
- It asks overcli's permission broker, the same one Claude's calls go
  through, so the same rules decide (`src/main/codexGate.ts`).

A run overcli starts this way runs without Codex's own sandbox, which a
container can't start anyway (Docker refuses the user namespace it needs).
File edits are checked file by file; a delete counts as the `rm` it is. Codex's
web search, which no hook sees, is off unless the run's allowlist has
WebSearch.

## Programs that take typed-in commands

Codex can keep a command running and type into it later, and no hook sees
what it types. So a command that would start a program reading commands from
its input is refused, whatever the allowlist says, and in
`bypassPermissions` too (what is typed in would skip the deny rules bypass
keeps):

- a shell, interpreter or database client with no script or command of its
  own (`bash`, `python3`, `psql`), or one told to read its input (`-`, `-i`);
- `ssh`, `telnet`, `nc`, `sudo`, `su`, `gdb`, `screen`, `tmux` and the like,
  always;
- `docker`, `podman`, `kubectl` or `nerdctl` with `-i`, `-t` or `--stdin`;
- a program that runs, as commands, the lines it reads, unless its input
  comes from a file: `xargs`, `parallel`, `awk` with `system()` or a pipe,
  `perl` or `ruby` with `-n`/`-p`, `sed`'s `e` command, a `sh -c` script that
  `read`s a line and runs it, `source /dev/stdin`;
- interpreter code given with `-c`/`-e` that reads its input and runs it
  (`sys.stdin`, `open(0)`, `/dev/tty`), or that opens a prompt of its own
  (`code.interact()`, `pdb`, `breakpoint()`, `binding.irb`, `repl.start()`);
- typed input run through a substitution: `eval "$(cat)"`, `sh -c "$(cat)"`,
  `source <(cat)`, `bash <(cat)`, `python3 -c "$(cat)"`, or `$(cat)` standing
  as the command. A substitution that takes nothing typed is fine:
  `eval "$(ssh-agent -s)"`, `source <(kubectl completion bash)`,
  `eval "$(cat env.sh)"`. A program inside any substitution that would take
  typed commands is refused too (`echo $(bash)`).

Input comes from a file when it's redirected from one (`< list.txt`, a
here-document) or piped from a command that can't pass on what's typed
(`git ls-files`, `cat list.txt`). A pipe from something that passes its own
input through (`cat`, `tee`, `grep pattern`, with no file), a redirect from
`/dev/stdin` or `/dev/tty`, and `<(…)` don't count.

`xargs` into a program that only reads (`cat`, `head`, `tail`, `wc`, `grep`,
`ls`, `stat`, `du`, the checksum tools, `diff`, `cmp` and a few like them)
runs nothing typed, but typed lines would become the paths it prints, which
the credential guard below never sees. So it passes only when its list can't
be typed: input from a file as above, `-a list.txt`, or a pipe from a `grep`
or `rg` that prints names or counts, not lines (`rg -l foo | xargs grep -n
bar`). A bare `xargs cat`, or `cat | xargs head`, is refused. `xargs` into
anything else (`sh -c`, `rm`, `sed -i`, `sort -o`) needs its input from a
file, as before.

The same program given its own script, command or input is checked like any
other call: `bash -c "make test"`, `python3 build.py`, `psql -f report.sql`,
`git ls-files | xargs grep -n TODO`. A script the check would take too long
to read through (over 16 KB) that reads its input is refused.

## Read-only turns

A worker's planning turn on Codex is held to reading. Without the gate,
Codex's own read-only sandbox does that. With it, the gate does: such a turn
may run only shell lines that read (the same check that lets Claude run them
without asking), and no file edit, whatever shell entries its allowlist has.

## Tool scope and credentials

The deny rules a Claude run gets are the gate's too, in every permission mode:
the calls a worker's scope refuses (a merge on a read-only GitHub scope), and
the credential files the server keeps from every run. The gate checks those
files against a file edit's path and against every path a shell command
names (`cat ~/.codex/auth.json`, `sed -i … /data/org.json`). A path is
matched quoted, through `$HOME` or `~`, through braces and globs, and relative
to a folder the line moves to (`cd`, `-C`). A line whose paths are too much
to work through is refused: the words, their brace expansions and the
folders the line changes to are all counted against one budget. A brace
that isn't expanded (more than 256 words, more than 64 braces in one word,
a range with a number past 2^53, a word longer than a path can be) is read
as names under what stands before
it (`out/{1..300}/logs` is something under `out/`), and as any path at all
when one of its alternatives could be a path or a `..` follows it. It's a guard,
not a wall: a path a command builds as it runs isn't seen. Running workers
as a user of their own (on in the compose file) is what keeps them out.

## overcli's own token and org commands

`overcli tokens` and `overcli org` decide who may call the server and what
its org is, and a shell line that runs them names none of the guarded files
(`overcli tokens create --state-dir /data`). So the gate refuses a line that
runs either, in every permission mode: by name, by path, through `node`,
`npx`, `npm exec`, `pnpm exec` or `dlx`, `yarn` or `bun x`, with `corepack`
in front, behind `env`, `bash -c`, `eval`, `xargs` or a substitution. A line
over 100,000 characters that names overcli is refused without being read. A line
that only mentions the words (`rg "overcli tokens"`) is not one. The commands
themselves also refuse inside any run's shell, Claude's included, where the
permission broker's variables are set. Like the rest, a guard: running
workers as a user of their own is what keeps them from the token file.

## Failing closed

Codex lets a call through when its hook crashes or times out (checked). So the
hook is a small wrapper (`/opt/overcli/codex-hook`, from
`deploy/codex/codex-hook.sh`) that refuses any call it couldn't get a clear
answer for, well before Codex's own timeout.

The wrapper waits 540 seconds (9 minutes) for an answer, then refuses. That
includes a call waiting on a person's card: a card nobody answers in 540
seconds is a no for that call, and the card then says so, so a late Allow
doesn't look as if it did something.

## Elsewhere

- **The desktop app:** no managed hook, so Codex keeps its own sandbox, as
  before.
- **Your own image or host:** without `/etc/codex/requirements.toml` from this
  repo, overcli leaves Codex's sandbox on (in a container that means no shell
  commands).
- **Turning it off:** `OVERCLI_CODEX_GATE=off` in the server's environment.
  Codex then keeps its sandbox.

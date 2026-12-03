# Codex in the server image

Codex runs (Ergo, or any Codex model) are held to a worker's limits call by
call, the way Claude's are. Claude is not affected by any of this.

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

## Failing closed

Codex lets a call through when its hook crashes or times out (checked). So the
hook is a small wrapper (`/opt/overcli/codex-hook`, from
`deploy/codex/codex-hook.sh`) that refuses any call it couldn't get a clear
answer for, well before Codex's own timeout.

## Elsewhere

- **The desktop app:** no managed hook, so Codex keeps its own sandbox, as
  before.
- **Your own image or host:** without `/etc/codex/requirements.toml` from this
  repo, overcli leaves Codex's sandbox on (in a container that means no shell
  commands).
- **Turning it off:** `OVERCLI_CODEX_GATE=off` in the server's environment.
  Codex then keeps its sandbox.

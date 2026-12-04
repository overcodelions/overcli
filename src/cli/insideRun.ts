// overcli's own commands that a run may not use.
//
// `overcli tokens` and `overcli org` decide who may call the server and what
// its org is. A person runs them from their own shell on the box. A run's
// shell is the model's: one that found no tool for its job once made itself
// a token to call the control plane with instead. So inside a run (its shell
// carries the permission broker's variables) they refuse. A guard, not a
// wall: a run can clear the variables, which is why a gated Codex run is
// also refused the line itself (codexGate.ts `runsOrgAdmin`), and why the
// state they write is kept from a worker running as its own user.

const HELD = new Set(['tokens', 'org']);

/// Why `command` won't run here, or null when it may.
export function refusedInsideRun(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!HELD.has(command)) return null;
  if (!env.OVERCLI_PERM_CONV && !env.OVERCLI_PERM_TOKEN) return null;
  return `overcli ${command} can't be run from inside a run: it decides who may call this server. If your job needs a tool this run doesn't have, say so in your answer; a person runs this from their own shell.`;
}

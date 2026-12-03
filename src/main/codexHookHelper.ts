// Codex's PreToolUse hook, run by the wrapper the server image installs
// (deploy/codex/codex-hook.sh) for each shell command and MCP call. Reads the
// call from stdin, asks overcli's permission broker about it (the same one a
// Claude run asks, codexGate.ts), and prints Codex's allow or deny. Anything
// that goes wrong exits non-zero, and the wrapper turns that into a refusal:
// Codex itself would let the call through.

import { askAboutHookCall } from './codexHookAsk';

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (s += c));
    process.stdin.on('end', () => resolve(s));
    process.stdin.on('error', reject);
  });
}

readStdin()
  .then((stdin) => askAboutHookCall(stdin, process.env))
  .then(
    (line) => {
      process.stdout.write(line + '\n');
      process.exit(0);
    },
    (err) => {
      process.stderr.write(`overcli codex hook: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );

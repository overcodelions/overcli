// Codex's PreToolUse hook, run by the wrapper the server image installs
// (deploy/codex/codex-hook.sh) for each shell command and MCP call. Reads the
// call from stdin, asks overcli's permission broker about it (the same one a
// Claude run asks, codexGate.ts), and prints Codex's allow or deny. Anything
// that goes wrong exits non-zero, and the wrapper turns that into a refusal:
// Codex itself would let the call through.

import net from 'node:net';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.OVERCLI_PERM_PORT || '0');
const TOKEN = process.env.OVERCLI_PERM_TOKEN || '';
const CONV = process.env.OVERCLI_PERM_CONV || '';

function out(decision: 'allow' | 'deny', reason?: string): void {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision,
        ...(decision === 'deny' ? { permissionDecisionReason: reason || 'Refused by overcli.' } : {}),
      },
    }) + '\n',
  );
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (s += c));
    process.stdin.on('end', () => resolve(s));
    process.stdin.on('error', reject);
  });
}

async function main(): Promise<void> {
  if (!PORT || !TOKEN || !CONV) throw new Error('no overcli broker for this run');
  const call = JSON.parse(await readStdin()) as { tool_name?: unknown; tool_input?: unknown; tool_use_id?: unknown };
  const toolName = typeof call.tool_name === 'string' ? call.tool_name : '';
  if (!toolName) throw new Error('no tool name');
  const requestId = randomUUID();
  const decision = await new Promise<{ behavior: string; message?: string }>((resolve, reject) => {
    const s = net.createConnection({ host: '127.0.0.1', port: PORT }, () => {
      s.write(JSON.stringify({ type: 'hello', token: TOKEN, conversationId: CONV }) + '\n');
      s.write(JSON.stringify({ type: 'approval', requestId, toolName, toolInput: call.tool_input ?? {}, toolUseId: String(call.tool_use_id ?? '') }) + '\n');
    });
    s.setEncoding('utf8');
    let buf = '';
    s.on('data', (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'decision' && msg.requestId === requestId) {
            s.end();
            resolve(msg);
          }
        } catch {
          // not ours
        }
      }
    });
    s.on('error', reject);
    s.on('close', () => reject(new Error('the broker closed without a decision')));
  });
  if (decision.behavior === 'allow') out('allow');
  else out('deny', decision.message);
}

main().then(
  () => process.exit(0),
  (err) => {
    process.stderr.write(`overcli codex hook: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);

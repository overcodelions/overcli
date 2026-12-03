// What Codex's gate hook does with one call (codexHookHelper.ts runs it):
// asks overcli's permission broker and gives back Codex's allow or deny as
// the line to print. Throws when it gets no answer; the wrapper
// (deploy/codex/codex-hook.sh) refuses the call then.

import net from 'node:net';
import { randomUUID } from 'node:crypto';

/// Codex's PreToolUse answer, as the hook prints it.
export function hookOutput(decision: 'allow' | 'deny', reason?: string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      ...(decision === 'deny' ? { permissionDecisionReason: reason || 'Refused by overcli.' } : {}),
    },
  });
}

/// Ask the broker named in `env` about the call Codex handed the hook (its
/// stdin, as text), and return the line to print.
export async function askAboutHookCall(stdin: string, env: NodeJS.ProcessEnv): Promise<string> {
  const port = Number(env.OVERCLI_PERM_PORT || '0');
  const token = env.OVERCLI_PERM_TOKEN || '';
  const conv = env.OVERCLI_PERM_CONV || '';
  if (!port || !token || !conv) throw new Error('no overcli broker for this run');
  const call = JSON.parse(stdin) as { tool_name?: unknown; tool_input?: unknown; tool_use_id?: unknown };
  const toolName = typeof call.tool_name === 'string' ? call.tool_name : '';
  if (!toolName) throw new Error('no tool name');
  const requestId = randomUUID();
  const decision = await new Promise<{ behavior: string; message?: string }>((resolve, reject) => {
    const s = net.createConnection({ host: '127.0.0.1', port }, () => {
      s.write(JSON.stringify({ type: 'hello', token, conversationId: conv }) + '\n');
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
  return decision.behavior === 'allow' ? hookOutput('allow') : hookOutput('deny', decision.message);
}

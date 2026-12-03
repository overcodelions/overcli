// TCP loopback broker: receives approval requests from the per-Claude
// MCP helper subprocess, hands them to a caller-provided handler, and
// ships the decision back down the socket. One broker per RunnerManager.

import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { UUID } from '../shared/types';
import { shareWithWorkers } from './org/workerUser';

export interface ApprovalRequest {
  conversationId: UUID;
  requestId: string;
  toolName: string;
  toolInput: unknown;
  toolUseId: string;
}

export type Decision =
  | { behavior: 'allow'; updatedInput?: unknown }
  | { behavior: 'deny'; message?: string };

type Handler = (req: ApprovalRequest) => void;

interface Session {
  conversationId: UUID;
  token: string;
  configPath: string;
  socket?: net.Socket;
}

export class ClaudePermissionBroker {
  private server: net.Server | null = null;
  private port = 0;
  private ready: Promise<void> | null = null;
  private sessionsByToken = new Map<string, Session>();
  private sessionsByConvId = new Map<UUID, Session>();
  /// The connection each pending request came in on, by conversation and
  /// request id. Claude's helper keeps one connection per session, but a
  /// Codex run's gate hook (codexGate.ts) opens one per call, and Codex makes
  /// calls in parallel: an answer must go back on the connection that asked,
  /// not the session's newest, or the asking hook waits for an answer that
  /// went to another and times out.
  private requestSockets = new Map<string, net.Socket>();
  private handler: Handler;
  /// A request whose connection closed before it was answered: a Codex
  /// gate hook that gave up (its wrapper refuses after 540 s), or a helper
  /// that died. Nothing can answer it any more.
  private abandoned?: (conversationId: UUID, requestId: string) => void;

  constructor(handler: Handler, abandoned?: (conversationId: UUID, requestId: string) => void) {
    this.handler = handler;
    this.abandoned = abandoned;
  }

  /// Start (if needed) and return this instance's loopback port.
  private async start(): Promise<number> {
    if (this.ready) {
      await this.ready;
      return this.port;
    }
    this.ready = new Promise<void>((resolve, reject) => {
      const server = net.createServer((sock) => this.handleConnection(sock));
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') this.port = addr.port;
        this.server = server;
        resolve();
      });
    });
    await this.ready;
    return this.port;
  }

  /// Register a Claude launch. Returns the mcp-config path + auth token
  /// the caller should pass to the subprocess via `--mcp-config` and env.
  async registerSession(
    conversationId: UUID,
    helperScript: string,
    helperCommand: string,
    helperExtraEnv: Record<string, string>,
    extraMcpServers: Record<string, unknown> = {},
  ): Promise<{ configPath: string; token: string; launchEnv: Record<string, string> }> {
    const port = await this.start();
    this.unregisterSession(conversationId);
    const token = randomBytes(24).toString('hex');
    const configPath = path.join(
      os.tmpdir(),
      `overcli-perm-${conversationId}-${randomBytes(4).toString('hex')}.json`,
    );
    const config = {
      mcpServers: {
        ...extraMcpServers,
        overcli: {
          command: helperCommand,
          args: [helperScript],
          env: {
            ...helperExtraEnv,
          },
        },
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(config), { encoding: 'utf8', mode: 0o600 });
    // The worker's CLI reads it, as the worker user when there is one.
    shareWithWorkers(configPath);
    const session: Session = { conversationId, token, configPath };
    this.sessionsByToken.set(token, session);
    this.sessionsByConvId.set(conversationId, session);
    return { configPath, token, launchEnv: { OVERCLI_PERM_PORT: String(port), OVERCLI_PERM_TOKEN: token, OVERCLI_PERM_CONV: conversationId } };
  }

  /// Register a Codex run held by overcli's gate hook (codexGate.ts): the
  /// hook connects with this env, like Claude's helper, and asks about each
  /// call. No MCP config: Codex asks through its hook, not a tool.
  async registerHookSession(conversationId: UUID): Promise<{ token: string; launchEnv: Record<string, string> }> {
    const port = await this.start();
    this.unregisterSession(conversationId);
    const token = randomBytes(24).toString('hex');
    const session: Session = { conversationId, token, configPath: '' };
    this.sessionsByToken.set(token, session);
    this.sessionsByConvId.set(conversationId, session);
    return { token, launchEnv: { OVERCLI_PERM_PORT: String(port), OVERCLI_PERM_TOKEN: token, OVERCLI_PERM_CONV: conversationId } };
  }

  unregisterSession(conversationId: UUID): void {
    const s = this.sessionsByConvId.get(conversationId);
    if (!s) return;
    this.sessionsByConvId.delete(conversationId);
    this.sessionsByToken.delete(s.token);
    try {
      s.socket?.end();
    } catch {}
    if (s.configPath) {
      try {
        fs.unlinkSync(s.configPath);
      } catch {}
    }
  }

  /// Send a decision back to a helper that's awaiting it.
  resolve(conversationId: UUID, requestId: string, decision: Decision): boolean {
    const s = this.sessionsByConvId.get(conversationId);
    const key = `${conversationId}\n${requestId}`;
    const asked = this.requestSockets.get(key);
    this.requestSockets.delete(key);
    const socket = asked && !asked.destroyed ? asked : s?.socket;
    if (!s || !socket || socket.destroyed) return false;
    try {
      socket.write(JSON.stringify({ type: 'decision', requestId, ...decision }) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  private handleConnection(sock: net.Socket): void {
    sock.setEncoding('utf8');
    let buf = '';
    let authed: Session | null = null;
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (!authed) {
          if (msg.type === 'hello' && typeof msg.token === 'string') {
            const s = this.sessionsByToken.get(msg.token);
            if (s && s.conversationId === msg.conversationId) {
              authed = s;
              s.socket = sock;
            } else {
              sock.destroy();
              return;
            }
          } else {
            sock.destroy();
            return;
          }
          continue;
        }
        if (msg.type === 'approval') {
          this.requestSockets.set(`${authed.conversationId}\n${String(msg.requestId ?? '')}`, sock);
          this.handler({
            conversationId: authed.conversationId,
            requestId: String(msg.requestId ?? ''),
            toolName: String(msg.toolName ?? 'tool'),
            toolInput: msg.toolInput ?? {},
            toolUseId: String(msg.toolUseId ?? ''),
          });
        }
      }
    });
    sock.on('close', () => {
      if (authed && authed.socket === sock) authed.socket = undefined;
      for (const [key, s] of this.requestSockets) {
        if (s !== sock) continue;
        this.requestSockets.delete(key);
        const [conversationId, requestId] = key.split('\n');
        this.abandoned?.(conversationId as UUID, requestId);
      }
    });
    sock.on('error', () => {});
  }

  shutdown(): void {
    for (const convId of Array.from(this.sessionsByConvId.keys())) this.unregisterSession(convId);
    try {
      this.server?.close();
    } catch {}
    this.server = null;
    this.ready = null;
  }
}

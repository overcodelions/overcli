import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { backendNeedsShell, spawnFailureMessage } from './backendPaths';
import { Attachment, EffortLevel } from '../shared/types';

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: any;
}

interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: any;
}

interface JsonRpcSuccess {
  jsonrpc?: '2.0';
  id: JsonRpcId;
  result: any;
}

interface JsonRpcFailure {
  jsonrpc?: '2.0';
  id: JsonRpcId;
  error: { code: number; message: string; data?: any };
}

type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcSuccess | JsonRpcFailure;

export type CodexAppServerSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type CodexAppServerApprovalPolicy = 'untrusted' | 'on-failure' | 'on-request' | 'never';

export interface CodexAppServerStartOptions {
  cwd: string;
  model: string;
  sandbox: CodexAppServerSandboxMode;
  approval: CodexAppServerApprovalPolicy;
  /// Extra dirs to grant write access to in workspace-write mode, on
  /// top of `cwd`. Used for coordinator-style cwd's that are folders
  /// of symlinks pointing at member worktrees outside the cwd subtree.
  writableRoots?: string[];
  /// MCP servers added for this thread only, on top of the user's config
  /// (`mcp_servers.<name>` overrides): overgo through the run tool relay.
  mcpServers?: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
  /// Config overrides as dotted keys: the provider for a model another one
  /// serves (Ergo on Bedrock, backends/ergo.ts), and the run's MCP servers in
  /// place of Codex's own (backends/codexMcp.ts).
  configOverrides?: Record<string, unknown>;
}

/// The thread's config overrides: each added MCP server by its dotted key,
/// so the user's own `mcp_servers` table is kept rather than replaced, and
/// the provider keys the same way.
function threadConfig(opts: CodexAppServerStartOptions): Record<string, unknown> {
  const config: Record<string, unknown> = { ...(opts.configOverrides ?? {}) };
  for (const [name, s] of Object.entries(opts.mcpServers ?? {})) config[`mcp_servers.${name}`] = { command: s.command, args: s.args, env: s.env };
  return Object.keys(config).length ? { config } : {};
}

export interface CodexAppServerTurnOptions {
  cwd: string;
  model: string;
  sandbox: CodexAppServerSandboxMode;
  approval: CodexAppServerApprovalPolicy;
  effortLevel?: EffortLevel;
  attachments?: Attachment[];
  writableRoots?: string[];
  /// Network access inside workspace-write. See BackendSendArgs.networkAccess.
  networkAccess?: boolean;
  /// See CodexAppServerStartOptions.mcpServers. Read when the thread starts.
  mcpServers?: CodexAppServerStartOptions['mcpServers'];
  /// See CodexAppServerStartOptions.configOverrides. Read when the thread starts.
  configOverrides?: CodexAppServerStartOptions['configOverrides'];
}

interface CodexAppServerNotificationEvent {
  method: string;
  params: any;
  raw: string;
}

interface CodexAppServerRequestEvent {
  id: JsonRpcId;
  method: string;
  params: any;
  raw: string;
}

export declare interface CodexAppServerClient {
  on(event: 'notification', listener: (evt: CodexAppServerNotificationEvent) => void): this;
  on(event: 'request', listener: (evt: CodexAppServerRequestEvent) => void): this;
  on(event: 'stderr', listener: (chunk: string) => void): this;
  on(event: 'close', listener: (code: number | null) => void): this;
  /// Emitted when the child never launched. Deliberately not named 'error':
  /// EventEmitter throws on an emitted 'error' with no listener, which is the
  /// very crash the spawn handler exists to prevent. Optional to subscribe —
  /// teardown always also fires 'close'.
  on(event: 'spawnError', listener: (message: string) => void): this;
}

export class CodexAppServerClient extends EventEmitter {
  readonly proc: ChildProcessWithoutNullStreams;

  private stdoutBuffer = '';
  private nextId = 1;
  private pending = new Map<JsonRpcId, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private initialized = false;
  private closed = false;
  /// Set when the child never launched. Spawn failure is asynchronous, so a
  /// request issued *after* it never becomes pending — it hits the `closed`
  /// guard in `request()` instead, which would otherwise report a generic
  /// "connection is closed" and lose the real cause.
  private spawnError: string | null = null;
  private threadId?: string;
  private startPromise?: Promise<{ threadId: string }>;
  /// Persisted thread id we should attempt to resume on first start.
  /// Populated by spawnCodexAppServer from the conversation's saved
  /// sessionId so a follow-up after app restart re-attaches to the
  /// original codex thread instead of opening a fresh one.
  private resumeId?: string;
  /// turnId of any turn currently in flight. Set on turn/start, cleared on
  /// turn/completed (via observation of the matching notification). Used so
  /// follow-up sends route through turn/steer (queue input mid-turn) instead
  /// of failing.
  private inFlightTurnId: string | null = null;

  constructor(args: {
    binary: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    resumeId?: string;
    /// Rewrites the command line, e.g. to run it inside the Seatbelt write
    /// jail (only when codex's own sandbox is off — they cannot nest).
    launch?: (command: string, args: string[]) => { command: string; args: string[] };
  }) {
    super();
    this.resumeId = args.resumeId;
    const launch = args.launch?.(args.binary, ['app-server']) ?? { command: args.binary, args: ['app-server'] };
    this.proc = spawn(launch.command, launch.args, {
      cwd: args.cwd,
      env: args.env,
      shell: backendNeedsShell(args.binary),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.proc.stdout.setEncoding('utf-8');
    this.proc.stdout.on('data', (chunk: string) => {
      void this.handleStdout(chunk);
    });

    this.proc.stderr.setEncoding('utf-8');
    this.proc.stderr.on('data', (chunk: string) => this.emit('stderr', chunk));

    // A spawn failure (CLI not installed, not on PATH, not executable, or a
    // cwd that no longer exists) emits 'error'. With no listener Node rethrows
    // it as an uncaught exception, and `index.ts` only installs an
    // `uncaughtException` handler under `isDev` — so in a packaged build one
    // bad `codex` path killed the whole main process, taking every other
    // conversation, flow run and worker shift with it.
    let spawnFailed = false;
    this.proc.on('error', (err: NodeJS.ErrnoException) => {
      spawnFailed = true;
      this.spawnError = spawnFailureMessage(
        { backend: 'codex', binary: args.binary, cwd: args.cwd },
        err,
      );
      // Deliberately NOT the 'error' event: EventEmitter special-cases it and
      // throws when it is emitted with no listener, which would reintroduce
      // exactly the crash this handler exists to prevent. Teardown still runs
      // through the 'close' channel every consumer already subscribes to.
      this.emit('spawnError', this.spawnError);
      this.teardown(this.spawnError, null);
    });
    this.proc.on('close', (code) => {
      // Node emits BOTH 'error' and 'close' (status -2) for one failed spawn.
      // The error handler already tore down with the useful cause; processing
      // close too would overwrite it with "exited with status -2".
      if (spawnFailed) return;
      this.teardown(`codex app-server exited with status ${code ?? 'unknown'}`, code);
    });
  }

  /// Single teardown path shared by 'error' and 'close': fail everything that
  /// is waiting, then notify consumers exactly once.
  private teardown(message: string, code: number | null): void {
    this.closed = true;
    for (const pending of this.pending.values()) {
      pending.reject(new Error(message));
    }
    this.pending.clear();
    this.emit('close', code);
  }

  async start(opts: CodexAppServerStartOptions): Promise<{ threadId: string }> {
    if (this.threadId) return { threadId: this.threadId };
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal(opts).finally(() => {
      if (!this.threadId) this.startPromise = undefined;
    });
    return this.startPromise;
  }

  async sendUserInput(text: string, opts: CodexAppServerTurnOptions): Promise<{ threadId: string }> {
    const { threadId } = await this.start(opts);
    const input = buildUserInput(text, opts.attachments ?? []);
    if (this.inFlightTurnId) {
      // Turn is still running — queue the new input via turn/steer rather
      // than failing or starting a parallel turn.
      try {
        await this.request('turn/steer', {
          threadId,
          input,
          expectedTurnId: this.inFlightTurnId,
        });
        return { threadId };
      } catch {
        // Steer can race with turn completion; if the precondition fails
        // fall through to starting a new turn below.
        this.inFlightTurnId = null;
      }
    }
    const result = await this.request('turn/start', {
      threadId,
      input,
      cwd: opts.cwd,
      approvalPolicy: opts.approval,
      sandboxPolicy: sandboxPolicyForMode(opts.sandbox, opts.cwd, opts.writableRoots, opts.networkAccess),
      model: opts.model || null,
      effort: codexAppServerEffort(opts.effortLevel),
    });
    const turnId: string | undefined = result?.turn?.id;
    if (turnId) this.inFlightTurnId = turnId;
    return { threadId };
  }

  async interrupt(): Promise<void> {
    if (!this.threadId || this.closed) return;
    try {
      await this.request('turn/interrupt', { threadId: this.threadId });
    } catch {
      // Best-effort interrupt: the process may already be closing.
    }
  }

  async respondToServerRequest(id: JsonRpcId, payload: any): Promise<void> {
    if (this.closed) return;
    await this.write({ jsonrpc: '2.0', id, result: payload ?? null });
  }

  async rejectServerRequest(id: JsonRpcId, message: string): Promise<void> {
    if (this.closed) return;
    await this.write({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message },
    });
  }

  kill(): void {
    if (this.closed) return;
    try {
      this.proc.stdin.end();
    } catch {}
    try {
      this.proc.kill('SIGTERM');
    } catch {}
  }

  private async startInternal(opts: CodexAppServerStartOptions): Promise<{ threadId: string }> {
    if (!this.initialized) {
      await this.request('initialize', {
        clientInfo: { name: 'overcli', title: 'overcli', version: '0.1.0' },
        capabilities: { experimentalApi: false },
      });
      await this.notify('initialized');
      this.initialized = true;
    }

    // Try to resume the persisted thread first when we have one. Falls
    // back to thread/start on any failure (deleted thread, codex too
    // old to know thread/resume, etc.) so the user can keep talking
    // even when context can't be restored.
    if (this.resumeId) {
      const { method, params } = buildResumeRequest(opts, this.resumeId);
      try {
        const resumed = await this.request(method, params);
        const id = String(resumed?.thread?.id ?? '');
        if (id) {
          this.threadId = id;
          return { threadId: id };
        }
      } catch {
        // Fall through to thread/start below — the thread may have
        // been deleted, the codex binary may not implement
        // thread/resume, or the sandbox config may be incompatible.
      }
      // Don't try resume again on subsequent starts within this client.
      this.resumeId = undefined;
    }

    const { method, params } = buildStartRequest(opts);
    const started = await this.request(method, params);
    const threadId = String(started?.thread?.id ?? '');
    if (!threadId) throw new Error('codex app-server did not return a thread id');
    this.threadId = threadId;
    return { threadId };
  }

  private async handleStdout(chunk: string): Promise<void> {
    this.stdoutBuffer += chunk;
    const lines = this.stdoutBuffer.split('\n');
    this.stdoutBuffer = lines.pop() ?? '';

    for (const raw of lines) {
      const trimmed = raw.trim();
      if (!trimmed) continue;

      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        this.emit('notification', {
          method: 'error',
          params: { message: `Malformed app-server JSON: ${trimmed.slice(0, 200)}` },
          raw: trimmed,
        });
        continue;
      }

      if ('method' in msg && 'id' in msg) {
        this.emit('request', { id: msg.id, method: msg.method, params: msg.params, raw: trimmed });
        continue;
      }

      if ('method' in msg) {
        if (msg.method === 'turn/completed') this.inFlightTurnId = null;
        this.emit('notification', { method: msg.method, params: msg.params, raw: trimmed });
        continue;
      }

      const pending = this.pending.get(msg.id);
      if (!pending) continue;
      this.pending.delete(msg.id);
      if ('error' in msg) pending.reject(new Error(msg.error?.message ?? 'codex app-server request failed'));
      else pending.resolve(msg.result);
    }
  }

  private async request(method: string, params?: any): Promise<any> {
    if (this.closed) throw new Error(this.spawnError ?? 'codex app-server connection is closed');
    const id = this.nextId++;
    const promise = new Promise<any>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    // The real event order for a failed spawn is 'error' → stdin write rejects
    // EPIPE → 'close'. `teardown` therefore rejects this promise while nobody
    // is holding it yet (we haven't returned it), which surfaces as an
    // unhandled rejection — its own main-process crash path. The caller still
    // observes the rejection through its own await of the returned promise.
    promise.catch(() => {});
    try {
      await this.write({ jsonrpc: '2.0', id, method, params });
    } catch (err: any) {
      // Report the spawn failure rather than the opaque EPIPE it caused.
      this.pending.delete(id);
      throw new Error(this.spawnError ?? err?.message ?? String(err));
    }
    return promise;
  }

  private async notify(method: string, params?: any): Promise<void> {
    if (this.closed) return;
    await this.write({ jsonrpc: '2.0', method, params });
  }

  private async write(message: JsonRpcRequest | JsonRpcNotification | JsonRpcSuccess | JsonRpcFailure): Promise<void> {
    const line = JSON.stringify(message) + '\n';
    await new Promise<void>((resolve, reject) => {
      this.proc.stdin.write(line, (err) => (err ? reject(err) : resolve()));
    });
  }
}

/// JSON-RPC request to attach to an existing codex thread. Pure for
/// testability — the network call lives in startInternal, this just
/// shapes the payload. Exported so the sibling test can lock in the
/// shape without standing up a real subprocess.
export function buildResumeRequest(
  opts: CodexAppServerStartOptions,
  threadId: string,
): { method: string; params: Record<string, unknown> } {
  return {
    method: 'thread/resume',
    params: {
      threadId,
      // Overcli owns and renders the persisted transcript. Asking app-server
      // to hydrate every historical turn is redundant and deprecated for
      // paginated threads; resume only needs to re-attach the live session.
      excludeTurns: true,
      model: opts.model || null,
      approvalPolicy: opts.approval,
      sandbox: opts.sandbox,
      ...threadConfig(opts),
    },
  };
}

/// JSON-RPC request to create a new codex thread.
export function buildStartRequest(
  opts: CodexAppServerStartOptions,
): { method: string; params: Record<string, unknown> } {
  return {
    method: 'thread/start',
    params: {
      model: opts.model || null,
      cwd: opts.cwd,
      approvalPolicy: opts.approval,
      approvalsReviewer: 'user',
      sandbox: opts.sandbox,
      ...threadConfig(opts),
    },
  };
}

function buildUserInput(text: string, attachments: Attachment[]): any[] {
  const input: any[] = [];
  for (const a of attachments) {
    input.push({ type: 'localImage', path: writeAttachmentToTemp(a) });
  }
  if (text || input.length === 0) {
    input.push({ type: 'text', text: text || '(no text)', text_elements: [] });
  }
  return input;
}

function sandboxPolicyForMode(
  mode: CodexAppServerSandboxMode,
  cwd: string,
  extraWritableRoots?: string[],
  networkAccess = false,
): any {
  switch (mode) {
    case 'read-only':
      return {
        type: 'readOnly',
        access: { type: 'fullAccess' },
        networkAccess: false,
      };
    case 'danger-full-access':
      return { type: 'dangerFullAccess' };
    case 'workspace-write':
    default: {
      const roots = new Set<string>([cwd]);
      for (const r of extraWritableRoots ?? []) if (r) roots.add(r);
      return {
        type: 'workspaceWrite',
        writableRoots: [...roots],
        readOnlyAccess: { type: 'fullAccess' },
        networkAccess,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      };
    }
  }
}

function codexAppServerEffort(level: EffortLevel | undefined): string | null {
  switch (level) {
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    case 'max':
      return 'xhigh';
    case '':
    case undefined:
      return null;
    default:
      return null;
  }
}

function writeAttachmentToTemp(a: Attachment): string {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  const { randomUUID } = require('node:crypto') as typeof import('node:crypto');

  const { isSafeIdSegment } = require('../shared/flows/safeId') as typeof import('../shared/flows/safeId');

  const dir = path.join(os.homedir(), '.overcli', 'attachments');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { shareWithWorkers } = require('./org/workerUser') as typeof import('./org/workerUser');
  shareWithWorkers(dir);
  const base = a.id && isSafeIdSegment(a.id) ? a.id : randomUUID();
  const file = path.join(dir, `${base}${mimeToExt(a.mimeType)}`);
  if (!path.resolve(file).startsWith(path.resolve(dir) + path.sep)) throw new Error('Unsafe attachment path');
  fs.writeFileSync(file, Buffer.from(a.dataBase64, 'base64'), { mode: 0o600 });
  shareWithWorkers(file);
  return file;
}

function mimeToExt(mime: string): string {
  switch (mime) {
    case 'image/png':
      return '.png';
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg';
    case 'image/gif':
      return '.gif';
    case 'image/webp':
      return '.webp';
    default:
      return '.bin';
  }
}

// Call an MCP tool directly — no model in the loop.
//
// A Watch trigger asks a tool the same question every few minutes ("open
// bugs in Support Backlog") and only wakes a worker when the answer has
// something new in it. Going through a model for that would cost a planning
// turn every poll; this is one tool call over MCP, the way the worker's CLI
// would make it, against the same server config (~/.claude.json).

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpServerConfig } from '../mcpConfig';

const CALL_TIMEOUT_MS = 60_000;

export type ToolCall = { ok: true; text: string; json: unknown } | { ok: false; error: string };

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function record(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => typeof x === 'string') as Array<[string, string]>);
}

/// The whole environment a tool starts with when a worker's watch calls it,
/// instead of the server's own plus the tool's settings. Kept on the config
/// under a symbol, so it never reaches a file or the wire.
const RUN_ENV = Symbol('overcli.watchRunEnv');
type DirectConfig = McpServerConfig & { [RUN_ENV]?: Record<string, string> };

/// How the host gives a worker's watch the worker's own cloud role: from the
/// env a tool would start with (`env`) and its saved settings (`toolEnv`),
/// the env it starts with for that worker. Unset (the desktop, or
/// OVERCLI_WORKER_CLOUD=host): a watch's tool runs as the server, as before.
export type WatchToolEnv = (tool: string, workerId: string, env: Record<string, string>, toolEnv: Record<string, string>) => Record<string, string>;
let watchToolEnv: WatchToolEnv | null = null;
export function setWatchToolEnv(fn: WatchToolEnv | null): void {
  watchToolEnv = fn;
}

/// `config`, set to start as `workerId` would: with its cloud role rather
/// than the server's. Unchanged without a worker, or for a remote tool.
export function forWorker(config: McpServerConfig, tool: string, workerId: string | undefined): McpServerConfig {
  if (!workerId || !watchToolEnv || !str(config.command)) return config;
  const toolEnv = record(config.env);
  const env = watchToolEnv(tool, workerId, { ...(process.env as Record<string, string>), ...toolEnv }, toolEnv);
  return Object.assign({ ...config }, { [RUN_ENV]: env });
}

/// The last thing a stdio tool wrote to stderr, kept short: FastMCP answers
/// any failure with "Error executing tool <name>" and logs the real reason.
const STDERR_TAIL = 8_000;
type Connected = { client: Client; stderr: () => string };

/// The line in a tool's stderr that says why it failed: the last one that
/// reads like an error, else the last line.
export function reasonIn(stderr: string): string | undefined {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  const line = [...lines].reverse().find((l) => /error|exception|denied|unauthori[sz]ed|forbidden|invalid|expired|not found|could not/i.test(l)) ?? lines[lines.length - 1];
  return line ? line.slice(0, 300) : undefined;
}

/// A failed call, with the tool's own reason added when its answer gave none.
function explained(call: ToolCall, stderr: string): ToolCall {
  if (call.ok) return call;
  const why = reasonIn(stderr);
  return why && !call.error.includes(why) ? { ok: false, error: `${call.error} (${why})`.slice(0, 600) } : call;
}

async function connect(config: McpServerConfig): Promise<Connected> {
  const client = new Client({ name: 'overcli-watch', version: '1' });
  const url = str(config.url);
  if (url) {
    const headers = record(config.headers);
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    return { client, stderr: () => '' };
  }
  const command = str(config.command);
  if (!command) throw new Error('This tool has neither a command nor a URL.');
  const args = Array.isArray(config.args) ? config.args.map(String) : [];
  const env = (config as DirectConfig)[RUN_ENV] ?? { ...(process.env as Record<string, string>), ...record(config.env) };
  const transport = new StdioClientTransport({ command, args, env, stderr: 'pipe' });
  let tail = '';
  // Read as it comes, so a chatty server never fills the pipe and stalls.
  transport.stderr?.on('data', (chunk: Buffer | string) => {
    tail = (tail + chunk.toString()).slice(-STDERR_TAIL);
  });
  await client.connect(transport);
  return { client, stderr: () => tail };
}

async function withClient<T>(config: McpServerConfig, fn: (c: Client, stderr: () => string) => Promise<T>): Promise<T> {
  let client: Client | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      (async () => {
        const connected = await connect(config);
        client = connected.client;
        return fn(connected.client, connected.stderr);
      })(),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('The tool did not answer within a minute.')), CALL_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    try {
      await (client as Client | null)?.close();
    } catch {
      // already gone
    }
  }
}

/// The tools a server offers, for the trigger builder's picker — with each
/// one's input schema when asked, to fill its arguments in.
export async function listServerTools(
  config: McpServerConfig,
  opts: { schemas?: boolean } = {},
): Promise<{ ok: true; tools: Array<{ name: string; description?: string; inputSchema?: unknown }> } | { ok: false; error: string }> {
  try {
    const res = await withClient(config, (c) => c.listTools());
    return {
      ok: true,
      tools: res.tools.map((t) => ({
        name: t.name,
        ...(t.description ? { description: t.description.slice(0, 300) } : {}),
        ...(opts.schemas && t.inputSchema ? { inputSchema: t.inputSchema } : {}),
      })),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/// A tool's structured answer, with the wrapper some servers put round a
/// string taken off: FastMCP returns a tool's JSON text as `{ "result":
/// "<that JSON>" }`, and a ticket search read through it found no tickets.
export function unwrapResult(structured: unknown): unknown {
  if (!structured || typeof structured !== 'object' || Array.isArray(structured)) return structured;
  const values = Object.values(structured);
  if (values.length !== 1 || typeof values[0] !== 'string') return structured;
  try {
    const inner: unknown = JSON.parse(values[0]);
    return inner && typeof inner === 'object' ? inner : structured;
  } catch {
    return structured;
  }
}

export async function callTool(config: McpServerConfig, tool: string, args: Record<string, unknown>): Promise<ToolCall> {
  try {
    return await withClient(config, async (c, stderr) => explained(answerOf(await c.callTool({ name: tool, arguments: args })), stderr()));
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/// A call not made this time: what stopped the run is in `error` (one of
/// NOT_ASKED). The caller carries on from it next time.
export type NotAsked = { ok: false; error: string; skipped: true };

/// Why the rest of a run of calls wasn't made.
export const NOT_ASKED = {
  slowDown: 'Not asked this time: the host asked to slow down.',
  silent: 'Not asked this time: the tool stopped answering.',
  outOfTime: 'Not asked this time: the check ran out of time.',
} as const;

/// Timeouts in a row after which a run stops: a server that has gone quiet
/// would otherwise cost a full minute per call, ~100 minutes for 100 repos.
export const SILENT_AFTER = 3;

/// A call that timed out, as `timed` words it.
export const noAnswer = (call: ToolCall | NotAsked): boolean => !call.ok && !('skipped' in call) && /^The tool did not answer/.test(call.error);

/// Calls made one after another, stopping early: when `stop` says to after
/// an answer (the host is rate-limiting), after SILENT_AFTER timeouts in a
/// row, or once `endsAt` has passed. What isn't asked comes back as
/// NotAsked, in place, so the caller knows where to pick up. `call` is given
/// the time it may take: a minute, or what is left before `endsAt`.
export async function inTurn(
  argsList: Array<Record<string, unknown>>,
  call: (args: Record<string, unknown>, budgetMs: number) => Promise<ToolCall>,
  opts: { stop?: (call: ToolCall) => boolean; silentAfter?: number; endsAt?: number; now?: () => number } = {},
): Promise<Array<ToolCall | NotAsked>> {
  const now = opts.now ?? Date.now;
  const endsAt = opts.endsAt ?? Infinity;
  const silentAfter = opts.silentAfter ?? SILENT_AFTER;
  const out: Array<ToolCall | NotAsked> = [];
  let halted: string | null = null;
  let quiet = 0;
  for (const args of argsList) {
    if (!halted) {
      const last = out[out.length - 1] as ToolCall | undefined;
      if (last && opts.stop?.(last)) halted = NOT_ASKED.slowDown;
      else if (quiet >= silentAfter) halted = NOT_ASKED.silent;
      else if (now() >= endsAt) halted = NOT_ASKED.outOfTime;
    }
    if (halted) {
      out.push({ ok: false, error: halted, skipped: true });
      continue;
    }
    const res = await call(args, Math.max(1, Math.min(CALL_TIMEOUT_MS, endsAt - now())));
    quiet = noAnswer(res) ? quiet + 1 : 0;
    out.push(res);
  }
  return out;
}

/// The same tool asked once per set of arguments, over one connection: a
/// watch across 34 repos is one server start a poll, not 34. Each call has
/// its own minute, cut short by `deadlineMs` for the whole run (connecting
/// included). It stops early as `inTurn` does; what isn't asked comes back
/// as `skipped`.
export async function callToolEach(
  config: McpServerConfig,
  tool: string,
  argsList: Array<Record<string, unknown>>,
  stop: (call: ToolCall) => boolean = () => false,
  opts: { deadlineMs?: number } = {},
): Promise<Array<ToolCall | NotAsked>> {
  const endsAt = opts.deadlineMs !== undefined ? Date.now() + opts.deadlineMs : Infinity;
  let client: Client | null = null;
  let stderr = () => '';
  const timed = <T>(p: Promise<T>, ms = CALL_TIMEOUT_MS): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const why = ms >= CALL_TIMEOUT_MS ? 'The tool did not answer within a minute.' : 'The tool did not answer in time.';
    return Promise.race([p, new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new Error(why)), ms)))]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };
  try {
    try {
      const connected = await timed(connect(config), Math.max(1, Math.min(CALL_TIMEOUT_MS, endsAt - Date.now())));
      client = connected.client;
      stderr = connected.stderr;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return argsList.map(() => ({ ok: false as const, error }));
    }
    const c = client;
    return await inTurn(
      argsList,
      async (args, budgetMs) => {
        try {
          return explained(answerOf(await timed(c.callTool({ name: tool, arguments: args }), budgetMs)), stderr());
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      { stop, endsAt },
    );
  } finally {
    try {
      await (client as Client | null)?.close();
    } catch {
      // already gone
    }
  }
}

function answerOf(raw: unknown): ToolCall {
  const res = (raw ?? {}) as { content?: unknown; isError?: unknown; structuredContent?: unknown };
  const parts = Array.isArray(res.content) ? (res.content as Array<{ type?: string; text?: string }>) : [];
  const text = parts.filter((p) => p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
  if (res.isError) return { ok: false, error: text.slice(0, 500) || 'The tool reported an error.' };
  const structured = unwrapResult(res.structuredContent);
  let json: unknown = structured ?? null;
  if (json === null && text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { ok: true, text, json };
}

/// The new items in a tool's answer. A list is found at `itemsPath`, or as
/// the first array in the answer; each item's identity is `idPath` (or
/// id/key/number/url). An answer with no list counts as one item, named by
/// its own text, so a Watch on "the build status" fires when it changes.
export interface WatchItem {
  id: string;
  title: string;
  url?: string;
  data: unknown;
}

/// A value inside an item by a dotted path: `fields.status.name`.
export function at(obj: unknown, dotted: string): unknown {
  return dotted.split('.').filter(Boolean).reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj);
}

function firstArray(v: unknown, depth = 0): unknown[] | null {
  if (Array.isArray(v)) return v;
  if (!v || typeof v !== 'object' || depth > 3) return null;
  for (const x of Object.values(v as Record<string, unknown>)) {
    const found = firstArray(x, depth + 1);
    if (found) return found;
  }
  return null;
}

/// Whether an answer has a list in it. Without one, `itemsFrom` takes the
/// whole answer as one item, which sets a watch off whenever any of it changes.
export function answersWithList(call: { json: unknown }): boolean {
  return firstArray(call.json) !== null;
}

function hash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

// CloudWatch alarms name themselves by alarm name (snake or Pascal case, by client).
const TITLE_KEYS = ['title', 'summary', 'name', 'subject', 'fields.summary', 'text', 'alarm_name', 'AlarmName'];
const ID_KEYS = ['id', 'key', 'number', 'url', 'html_url'];
const URL_KEYS = ['url', 'html_url', 'permalink', 'self', 'web_url'];

export function itemsFrom(call: { text: string; json: unknown }, opts: { itemsPath?: string; idPath?: string } = {}): WatchItem[] {
  const list = call.json !== null && call.json !== undefined ? (opts.itemsPath ? at(call.json, opts.itemsPath) : firstArray(call.json)) : null;
  if (!Array.isArray(list)) {
    return call.text.trim() ? [{ id: hash(call.text), title: call.text.trim().split('\n')[0].slice(0, 140), data: call.json ?? call.text }] : [];
  }
  return list.slice(0, 500).map((item) => {
    const pick = (keys: string[]) => keys.map((k) => at(item, k)).find((v) => typeof v === 'string' || typeof v === 'number');
    const id = opts.idPath ? at(item, opts.idPath) : pick(ID_KEYS);
    const key = typeof item === 'object' && item ? at(item, 'key') : undefined;
    const title = pick(TITLE_KEYS);
    const url = URL_KEYS.map((k) => at(item, k)).find((v) => typeof v === 'string' && /^https?:\/\//.test(v)) as string | undefined;
    return {
      id: id !== undefined ? String(id) : hash(JSON.stringify(item)),
      title: [key && typeof key === 'string' && title !== key ? key + ':' : '', title !== undefined ? String(title) : typeof item === 'string' ? item : 'Item']
        .filter(Boolean)
        .join(' ')
        .slice(0, 160),
      ...(url ? { url } : {}),
      data: item,
    };
  });
}

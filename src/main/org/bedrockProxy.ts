// Claude on Bedrock for workers, without the server's role in their reach.
//
// A worker's `claude` runs as the worker user, which can no longer reach the
// server's cloud role (workerCloud.ts). It still needs the model. Claude Code
// can send its Bedrock calls to a gateway and skip signing them itself
// (ANTHROPIC_BEDROCK_BASE_URL with CLAUDE_CODE_SKIP_BEDROCK_AUTH=1): this is
// that gateway, on loopback in the server. It signs with the server's role and
// forwards to Bedrock runtime, and it forwards model calls only. Nothing else
// the role may do is reachable through it.
//
// Anything on the box can call it, workers included: the same model calls
// their own `claude` makes for them anyway.
//
// Codex reaches Bedrock-hosted open models (Ergo, backends/ergo.ts) the same
// way, on Bedrock's OpenAI-compatible Responses and Chat Completions paths.
// With a Bedrock API key on the server, those calls carry the key rather than
// a signature. The desktop runs one of these too (bedrockGateway.ts), signing
// with the user's own profile.

import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import https from 'node:https';
import type { Readable } from 'node:stream';

export interface BedrockSigner {
  /// The headers to send, signed for `hostname` + `path` with `body`.
  sign(req: { method: string; hostname: string; path: string; headers: Record<string, string>; body: Buffer }): Promise<Record<string, string>>;
}

export interface Upstream {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Readable;
}

export interface BedrockProxyDeps {
  region: string;
  signer: BedrockSigner;
  /// A Bedrock API key to send instead of signing, when the server has one.
  bearerToken?(): string | undefined;
  log(message: string): void;
  /// The org's Bedrock guardrail (OrgPolicy.bedrockGuardrail), put on every
  /// model call that can carry one, over any the client named. Absent: calls
  /// go as the client sent them.
  guardrail?(): { id: string; version: string } | undefined;
  /// The request to Bedrock; tests replace it.
  send?(url: URL, headers: Record<string, string>, body: Buffer): Promise<Upstream>;
}

const ACTIONS = new Set(['invoke', 'invoke-with-response-stream', 'converse', 'converse-stream', 'count-tokens']);
const MAX_BODY = 32 * 1024 * 1024;
/// Bedrock's OpenAI-compatible model calls, exactly: nothing else under
/// `/openai` (files, batches) is a model call.
const OPENAI_PATHS = new Set(['/openai/v1/responses', '/openai/v1/chat/completions']);

/// The Bedrock runtime path a request may go to, normalised the way the
/// SDK encodes it, or null when it is not a model call.
export function bedrockPath(raw: string): string | null {
  const [p, query] = raw.split('?');
  if (query !== undefined) return null;
  if (OPENAI_PATHS.has(p)) return p;
  const m = /^\/model\/([^/]+)\/([a-z-]+)$/.exec(p);
  if (!m || !ACTIONS.has(m[2])) return null;
  let model: string;
  try {
    model = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  if (!model || model.length > 2048 || /[\s\0]/.test(model)) return null;
  return `/model/${encodeURIComponent(model)}/${m[2]}`;
}

/// The headers worth passing on from Claude Code to Bedrock.
function passOn(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v !== 'string') continue;
    if (k === 'content-type' || k === 'accept' || k.startsWith('x-amzn-bedrock-')) out[k] = v;
  }
  return out;
}

/// A call's headers and body with the org's guardrail on them. InvokeModel
/// (Claude Code's calls) takes it in headers, Converse in its body. The
/// OpenAI-compatible paths and token counting go as they came: Bedrock
/// applies no guardrail there, so a Codex worker on an open model is not
/// covered by one. Null when the call names a body this can't read.
export function withGuardrail(
  target: string,
  headers: Record<string, string>,
  body: Buffer,
  g: { id: string; version: string },
): { headers: Record<string, string>; body: Buffer } | null {
  const action = /^\/model\/[^/]+\/([a-z-]+)$/.exec(target)?.[1];
  if (action === 'invoke' || action === 'invoke-with-response-stream') {
    return { headers: { ...headers, 'x-amzn-bedrock-guardrailidentifier': g.id, 'x-amzn-bedrock-guardrailversion': g.version }, body };
  }
  if (action === 'converse' || action === 'converse-stream') {
    let json: unknown;
    try {
      json = JSON.parse(body.toString('utf8'));
    } catch {
      return null;
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    const next = { ...(json as Record<string, unknown>), guardrailConfig: { guardrailIdentifier: g.id, guardrailVersion: g.version } };
    return { headers, body: Buffer.from(JSON.stringify(next), 'utf8') };
  }
  return { headers, body };
}

function sendHttps(url: URL, headers: Record<string, string>, body: Buffer): Promise<Upstream> {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'POST', headers }, (res) => resolve({ status: res.statusCode ?? 502, headers: res.headers, body: res }));
    req.on('error', reject);
    req.end(body);
  });
}

export class BedrockProxy {
  private server: http.Server | null = null;
  private port = 0;
  /// What a Codex call through this gateway must carry: a key made fresh for
  /// this process, so that only the runs it was handed to (gatewayEnv) can
  /// use it, not a page or another program on this machine.
  private readonly clientKey = randomBytes(24).toString('hex');

  constructor(private readonly deps: BedrockProxyDeps) {}

  get hostname(): string {
    return `bedrock-runtime.${this.deps.region}.amazonaws.com`;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    server.unref();
    this.server = server;
    this.port = (server.address() as { port: number }).port;
  }

  stop(): void {
    this.server?.close();
    this.server = null;
  }

  /// What a `claude` process needs to think through this proxy.
  env(): Record<string, string> {
    if (!this.server) return {};
    return { ANTHROPIC_BEDROCK_BASE_URL: `http://127.0.0.1:${this.port}`, CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1' };
  }

  /// What a Codex process needs to reach Bedrock-hosted open models through
  /// this proxy (backends/ergo.ts).
  gatewayEnv(): Record<string, string> {
    if (!this.server) return {};
    return { OVERCLI_BEDROCK_GATEWAY: `http://127.0.0.1:${this.port}`, OVERCLI_BEDROCK_GATEWAY_KEY: this.clientKey };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const fail = (status: number, message: string) => {
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message }));
    };
    // Addressed to this gateway by its loopback address: a site a browser
    // was sent to under another name (DNS rebinding) is refused.
    const host = String(req.headers.host ?? '');
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return fail(403, 'This gateway answers on its loopback address only.');
    const target = req.method === 'POST' ? bedrockPath(req.url ?? '') : null;
    if (!target) return fail(403, 'This gateway forwards Bedrock model calls only.');
    // Codex's calls carry the key it was handed. Claude's carry none (it is
    // told to skip Bedrock auth), and run with the same loopback only.
    if (target.startsWith('/openai/') && !keyMatches(req.headers.authorization, this.clientKey)) return fail(401, 'This gateway needs the key overcli gave the run.');
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY) return fail(413, 'Request too large.');
        chunks.push(chunk as Buffer);
      }
    } catch {
      return fail(400, 'Could not read the request.');
    }
    let body: Buffer = Buffer.concat(chunks);
    let given = passOn(req.headers);
    // The org's guardrail, over whatever the client asked for: a worker
    // can't name a weaker one, or none.
    const guardrail = this.deps.guardrail?.();
    if (guardrail) {
      const guarded = withGuardrail(target, given, body, guardrail);
      if (!guarded) return fail(400, 'The org puts a guardrail on model calls, and this call’s body could not carry it.');
      ({ headers: given, body } = guarded);
    }
    let up: Upstream;
    try {
      // A client's own Authorization never travels: passOn drops it. An
      // OpenAI-compatible call goes with the server's API key when it has
      // one, and is signed like any other model call when it doesn't.
      const bearer = target.startsWith('/openai/') ? this.deps.bearerToken?.()?.trim() : undefined;
      const headers = bearer
        ? { ...given, authorization: `Bearer ${bearer}` }
        : await this.deps.signer.sign({ method: 'POST', hostname: this.hostname, path: target, headers: given, body });
      up = await (this.deps.send ?? sendHttps)(new URL(`https://${this.hostname}${target}`), headers, body);
    } catch (err) {
      this.deps.log(`bedrock-proxy: ${err instanceof Error ? err.message : String(err)}`);
      return fail(502, `Could not reach Bedrock: ${err instanceof Error ? err.message : String(err)}`);
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(up.headers)) {
      if (typeof v === 'string' && (k === 'content-type' || k.startsWith('x-amzn-'))) out[k] = v;
    }
    res.writeHead(up.status, out);
    up.body.pipe(res);
    up.body.on('error', () => res.destroy());
    res.on('close', () => up.body.destroy());
  }
}

/// Whether an `Authorization: Bearer` header carries `key`, compared in
/// constant time. Read without a regex: `\s+(.+)` backtracks on a long run
/// of whitespace a caller controls.
export function keyMatches(header: string | string[] | undefined, key: string): boolean {
  const h = typeof header === 'string' ? header.trim() : '';
  const got = h.slice(0, 7).toLowerCase() === 'bearer ' || h.slice(0, 7).toLowerCase() === 'bearer\t' ? h.slice(7).trim() : '';
  const a = Buffer.from(got);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

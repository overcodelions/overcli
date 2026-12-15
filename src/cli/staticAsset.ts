// The console's own files (/console.js, /console.css, /docs.js, /docs.css,
// /icon.svg), compressed once and sent with an ETag.
//
// console.js is close to 2 MB of plain text, and every page load used to
// download all of it. Brotli brings it to a fraction of that, and a browser
// that already has this version gets a 304 with no body. `no-cache` stays, so
// the browser still asks each time and a deploy shows up at once.
//
// Only for these fixed files. Never for /api: a response that mixes a secret
// with text a user typed can leak the secret through its compressed size.

import { createHash } from 'node:crypto';
import type http from 'node:http';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

export type Encoding = 'br' | 'gzip' | 'identity';

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

export interface StaticAsset {
  readonly type: string;
  readonly body: Buffer;
  /// Of the uncompressed content; each encoding's ETag adds its name.
  readonly hash: string;
  /// Compressed bodies, made on first ask and kept. null: compressing did not
  /// make it smaller, so send it as it is.
  readonly compressed: Map<Exclude<Encoding, 'identity'>, Promise<Buffer | null>>;
}

export function staticAsset(type: string, content: string | Buffer): StaticAsset {
  const body = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  return { type, body, hash: createHash('sha256').update(body).digest('base64url').slice(0, 22), compressed: new Map() };
}

/// The encoding to send for an Accept-Encoding header: brotli, else gzip, else
/// none. A coding with q=0 is refused; `*` stands for any coding not named.
export function pickEncoding(accept: string | string[] | undefined): Encoding {
  const header = Array.isArray(accept) ? accept.join(',') : accept ?? '';
  const q = new Map<string, number>();
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const value = qParam ? Number(qParam.slice(2)) : 1;
    q.set(name, Number.isFinite(value) ? value : 0);
  }
  const accepts = (name: string): boolean => (q.get(name) ?? q.get('*') ?? 0) > 0;
  if (accepts('br')) return 'br';
  if (accepts('gzip')) return 'gzip';
  return 'identity';
}

function compressedBody(asset: StaticAsset, encoding: Exclude<Encoding, 'identity'>): Promise<Buffer | null> {
  let made = asset.compressed.get(encoding);
  if (!made) {
    const work = encoding === 'br'
      ? brotli(asset.body, {
          params: {
            // 9, not the maximum 11: on console.js 11 is ~9% smaller but takes
            // ~4 s instead of ~0.1 s, and the first visitor after a restart waits for it.
            [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
            [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]: asset.body.length,
          },
        })
      : gzip(asset.body, { level: zlib.constants.Z_BEST_COMPRESSION });
    made = work.then((out) => (out.length < asset.body.length ? out : null));
    asset.compressed.set(encoding, made);
  }
  return made;
}

/// Whether an If-None-Match header names this ETag. Weak or strong, either
/// counts for a GET.
function matches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  return ifNoneMatch.split(',').some((t) => {
    const tag = t.trim();
    return tag === '*' || tag === etag || tag === `W/${etag}`;
  });
}

/// The body and headers to send for this request, or a 304.
export async function assetResponse(
  asset: StaticAsset,
  req: Pick<http.IncomingMessage, 'headers'>,
): Promise<{ status: 200 | 304; headers: Record<string, string>; body: Buffer | null }> {
  const wanted = pickEncoding(req.headers['accept-encoding']);
  const compressed = wanted === 'identity' ? null : await compressedBody(asset, wanted);
  const encoding: Encoding = compressed ? wanted : 'identity';
  const etag = `"${asset.hash}${encoding === 'identity' ? '' : `-${encoding}`}"`;
  const headers: Record<string, string> = {
    'Content-Type': asset.type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-cache',
    Vary: 'Accept-Encoding',
    ETag: etag,
  };
  if (matches(req.headers['if-none-match'], etag)) return { status: 304, headers, body: null };
  if (encoding !== 'identity') headers['Content-Encoding'] = encoding;
  const body = compressed ?? asset.body;
  headers['Content-Length'] = String(body.length);
  return { status: 200, headers, body };
}

export async function sendAsset(req: http.IncomingMessage, res: http.ServerResponse, asset: StaticAsset): Promise<void> {
  const r = await assetResponse(asset, req);
  res.writeHead(r.status, r.headers);
  res.end(r.body ?? undefined);
}

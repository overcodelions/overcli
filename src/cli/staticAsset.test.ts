import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { assetResponse, pickEncoding, staticAsset } from './staticAsset';

const SCRIPT = `(function () { 'use strict';\n${'function acmeView() { return "acme weekly report"; }\n'.repeat(400)}})();`;
const ask = (headers: Record<string, string> = {}) => ({ headers });

describe('pickEncoding', () => {
  it('prefers brotli, then gzip, then none', () => {
    expect(pickEncoding('gzip, deflate, br, zstd')).toBe('br');
    expect(pickEncoding('gzip, deflate')).toBe('gzip');
    expect(pickEncoding('deflate')).toBe('identity');
    expect(pickEncoding(undefined)).toBe('identity');
    expect(pickEncoding('')).toBe('identity');
  });

  it('honours q=0 and the * wildcard', () => {
    expect(pickEncoding('br;q=0, gzip')).toBe('gzip');
    expect(pickEncoding('br;q=0, gzip;q=0')).toBe('identity');
    expect(pickEncoding('*')).toBe('br');
    expect(pickEncoding('*, br;q=0')).toBe('gzip');
    expect(pickEncoding('BR;Q=0.5')).toBe('br');
    expect(pickEncoding('br;q=nonsense, gzip')).toBe('gzip');
  });
});

describe('assetResponse', () => {
  it('sends brotli to a browser that takes it', async () => {
    const asset = staticAsset('text/javascript; charset=utf-8', SCRIPT);
    const r = await assetResponse(asset, ask({ 'accept-encoding': 'gzip, br' }));
    expect(r.status).toBe(200);
    expect(r.headers['Content-Encoding']).toBe('br');
    expect(r.headers.Vary).toBe('Accept-Encoding');
    expect(r.headers['Cache-Control']).toBe('no-cache');
    expect(r.headers.ETag).toMatch(/^"[A-Za-z0-9_-]{22}-br"$/);
    expect(Number(r.headers['Content-Length'])).toBe(r.body!.length);
    expect(r.body!.length).toBeLessThan(SCRIPT.length / 10);
    expect(zlib.brotliDecompressSync(r.body!).toString('utf8')).toBe(SCRIPT);
  });

  it('sends gzip when brotli is not offered', async () => {
    const r = await assetResponse(staticAsset('text/css', SCRIPT), ask({ 'accept-encoding': 'gzip' }));
    expect(r.headers['Content-Encoding']).toBe('gzip');
    expect(r.headers.ETag).toMatch(/-gzip"$/);
    expect(zlib.gunzipSync(r.body!).toString('utf8')).toBe(SCRIPT);
  });

  it('sends it as it is when neither is offered', async () => {
    const r = await assetResponse(staticAsset('text/css', SCRIPT), ask());
    expect(r.headers['Content-Encoding']).toBeUndefined();
    expect(r.headers.ETag).toMatch(/^"[A-Za-z0-9_-]{22}"$/);
    expect(r.body!.toString('utf8')).toBe(SCRIPT);
  });

  it('sends a tiny file as it is when compressing would not make it smaller', async () => {
    const r = await assetResponse(staticAsset('image/svg+xml', 'x'), ask({ 'accept-encoding': 'br' }));
    expect(r.headers['Content-Encoding']).toBeUndefined();
    expect(r.body!.toString('utf8')).toBe('x');
  });

  it('answers a matching If-None-Match with a bodiless 304, per encoding', async () => {
    const asset = staticAsset('text/javascript', SCRIPT);
    const first = await assetResponse(asset, ask({ 'accept-encoding': 'br' }));
    const again = await assetResponse(asset, ask({ 'accept-encoding': 'br', 'if-none-match': first.headers.ETag }));
    expect(again.status).toBe(304);
    expect(again.body).toBeNull();
    expect(again.headers.ETag).toBe(first.headers.ETag);
    expect(again.headers['Content-Encoding']).toBeUndefined();
    // Weak form and lists count too.
    expect((await assetResponse(asset, ask({ 'accept-encoding': 'br', 'if-none-match': `"other", W/${first.headers.ETag}` }))).status).toBe(304);
    // The brotli tag does not stand for the gzip body.
    expect((await assetResponse(asset, ask({ 'accept-encoding': 'gzip', 'if-none-match': first.headers.ETag }))).status).toBe(200);
  });

  it('changes the ETag when the content changes, so a deploy is fetched again', async () => {
    const before = await assetResponse(staticAsset('text/javascript', SCRIPT), ask({ 'accept-encoding': 'br' }));
    const after = staticAsset('text/javascript', `${SCRIPT}\n// acme fix`);
    const r = await assetResponse(after, ask({ 'accept-encoding': 'br', 'if-none-match': before.headers.ETag }));
    expect(r.status).toBe(200);
    expect(r.headers.ETag).not.toBe(before.headers.ETag);
    // The same content gives the same tag, across restarts.
    expect((await assetResponse(staticAsset('text/javascript', SCRIPT), ask({ 'accept-encoding': 'br' }))).headers.ETag).toBe(before.headers.ETag);
  });

  it('compresses once and reuses it', async () => {
    const asset = staticAsset('text/javascript', SCRIPT);
    const a = await assetResponse(asset, ask({ 'accept-encoding': 'br' }));
    const b = await assetResponse(asset, ask({ 'accept-encoding': 'br' }));
    expect(b.body).toBe(a.body);
    expect(asset.compressed.size).toBe(1);
  });
});

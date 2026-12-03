import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

import { BedrockProxy, bedrockPath, keyMatches, withGuardrail } from './bedrockProxy';

describe('bedrockPath', () => {
  it('lets model calls through, encoded the way the SDK signs them', () => {
    expect(bedrockPath('/model/us.anthropic.claude-sonnet-4-5-v1:0/invoke-with-response-stream')).toBe('/model/us.anthropic.claude-sonnet-4-5-v1%3A0/invoke-with-response-stream');
    expect(bedrockPath('/model/us.anthropic.claude-sonnet-4-5-v1%3A0/invoke')).toBe('/model/us.anthropic.claude-sonnet-4-5-v1%3A0/invoke');
    const profile = encodeURIComponent(`arn:aws:bedrock:us-east-1:${'1'.repeat(12)}:application-inference-profile/abc`);
    expect(bedrockPath(`/model/${profile}/converse`)).toBe(`/model/${profile}/converse`);
  });

  it('refuses everything else', () => {
    for (const p of ['/', '/model/x/delete', '/foundation-models', '/model/x/invoke?x=1', '/model/%E0/invoke', '/model/a/b/invoke', '/guardrail/x/apply']) expect(bedrockPath(p)).toBeNull();
  });
});

describe('BedrockProxy', () => {
  it('signs a model call with the server and streams the answer back', async () => {
    const sign = vi.fn(async (r: { headers: Record<string, string> }) => ({ ...r.headers, authorization: 'AWS4-HMAC-SHA256 signed' }));
    const send = vi.fn(async () => ({ status: 200, headers: { 'content-type': 'application/vnd.amazon.eventstream', 'set-cookie': 'nope' }, body: Readable.from([Buffer.from('chunk-1'), Buffer.from('chunk-2')]) }));
    const proxy = new BedrockProxy({ region: 'us-east-1', signer: { sign }, send, log: () => {} });
    await proxy.start();
    try {
      const { ANTHROPIC_BEDROCK_BASE_URL: base, CLAUDE_CODE_SKIP_BEDROCK_AUTH: skip } = proxy.env();
      expect(skip).toBe('1');
      const res = await fetch(`${base}/model/anthropic.claude-v1:0/invoke-with-response-stream`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer from-a-worker', 'x-amzn-bedrock-trace': 'ENABLED' }, body: '{"messages":[]}' });
      expect(res.status).toBe(200);
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(await res.text()).toBe('chunk-1chunk-2');
      const signed = sign.mock.calls[0][0] as unknown as { hostname: string; path: string; headers: Record<string, string>; body: Buffer };
      expect(signed.hostname).toBe('bedrock-runtime.us-east-1.amazonaws.com');
      expect(signed.path).toBe('/model/anthropic.claude-v1%3A0/invoke-with-response-stream');
      expect(signed.headers).toMatchObject({ 'content-type': 'application/json', 'x-amzn-bedrock-trace': 'ENABLED' });
      expect(Object.keys(signed.headers).sort()).toEqual(['accept', 'content-type', 'x-amzn-bedrock-trace']);
      expect(signed.body.toString()).toBe('{"messages":[]}');
      const [url, headers] = send.mock.calls[0] as unknown as [URL, Record<string, string>];
      expect(url.href).toBe('https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-v1%3A0/invoke-with-response-stream');
      expect(headers.authorization).toBe('AWS4-HMAC-SHA256 signed');
    } finally {
      proxy.stop();
    }
  });

  it('lets Bedrock\'s OpenAI-compatible model calls through, and nothing else under /openai', () => {
    expect(bedrockPath('/openai/v1/responses')).toBe('/openai/v1/responses');
    expect(bedrockPath('/openai/v1/chat/completions')).toBe('/openai/v1/chat/completions');
    for (const p of ['/openai/v1/files', '/openai/v1/batches', '/openai/v1/responses?x=1', '/openai/v1/responses?', '/openai/v1/responses/abc', '/openai/v2/responses']) expect(bedrockPath(p)).toBeNull();
  });

  it('gives codex its URL, signs a Responses call, or sends the server\'s API key when it has one', async () => {
    const sign = vi.fn(async (r: { headers: Record<string, string> }) => ({ ...r.headers, authorization: 'AWS4-HMAC-SHA256 signed' }));
    const send = vi.fn(async () => ({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: Readable.from([Buffer.from('data: {}\n\n')]) }));
    let key: string | undefined;
    const proxy = new BedrockProxy({ region: 'us-east-2', signer: { sign }, bearerToken: () => key, send, log: () => {} });
    expect(proxy.gatewayEnv()).toEqual({});
    await proxy.start();
    try {
      const { OVERCLI_BEDROCK_GATEWAY: base, OVERCLI_BEDROCK_GATEWAY_KEY: gwKey } = proxy.gatewayEnv();
      expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(gwKey).toMatch(/^[0-9a-f]{48}$/);
      const call = (auth = `Bearer ${gwKey}`) => fetch(`${base}/openai/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: '{"model":"global.amazon.ergo-1.0"}' });
      // RRW-bedrock-gateway-loopback-open: only the runs it handed its key.
      expect((await call('Bearer someone-else')).status).toBe(401);
      expect((await call('')).status).toBe(401);
      expect(send).not.toHaveBeenCalled();
      const signed = await call();
      expect(signed.headers.get('content-type')).toBe('text/event-stream');
      expect(await signed.text()).toBe('data: {}\n\n');
      expect(sign).toHaveBeenCalledTimes(1);
      expect((sign.mock.calls[0][0] as unknown as { path: string }).path).toBe('/openai/v1/responses');
      expect((send.mock.calls[0] as unknown as [URL, Record<string, string>])[1].authorization).toBe('AWS4-HMAC-SHA256 signed');

      key = 'server-bedrock-key';
      await (await call()).text();
      expect(sign).toHaveBeenCalledTimes(1);
      const [url, headers] = send.mock.calls[1] as unknown as [URL, Record<string, string>];
      expect(url.href).toBe('https://bedrock-runtime.us-east-2.amazonaws.com/openai/v1/responses');
      expect(headers.authorization).toBe('Bearer server-bedrock-key');
    } finally {
      proxy.stop();
    }
  });

  it('answers only on its loopback address, so a rebound name can’t reach it', async () => {
    const http = await import('node:http');
    const send = vi.fn();
    const proxy = new BedrockProxy({ region: 'us-east-2', signer: { sign: vi.fn() }, send, log: () => {} });
    await proxy.start();
    try {
      const { OVERCLI_BEDROCK_GATEWAY: base, OVERCLI_BEDROCK_GATEWAY_KEY: gwKey } = proxy.gatewayEnv();
      const port = Number(new URL(base).port);
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/openai/v1/responses', method: 'POST', headers: { host: `rebound.acme.example:${port}`, authorization: `Bearer ${gwKey}` } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end('{}');
      });
      expect(status).toBe(403);
      expect(send).not.toHaveBeenCalled();
    } finally {
      proxy.stop();
    }
  });

  it('forwards nothing but model calls', async () => {
    const sign = vi.fn();
    const proxy = new BedrockProxy({ region: 'us-east-1', signer: { sign }, send: vi.fn(), log: () => {} });
    await proxy.start();
    try {
      const base = proxy.env().ANTHROPIC_BEDROCK_BASE_URL;
      expect((await fetch(`${base}/model/x/invoke`)).status).toBe(403);
      expect((await fetch(`${base}/secrets`, { method: 'POST', body: '{}' })).status).toBe(403);
      expect(sign).not.toHaveBeenCalled();
    } finally {
      proxy.stop();
    }
  });
});

describe('reading the gateway key from a header', () => {
  it('takes a Bearer key, whatever the case and spacing', () => {
    expect(keyMatches('Bearer k1', 'k1')).toBe(true);
    expect(keyMatches('bearer \t k1 ', 'k1')).toBe(true);
    expect(keyMatches('Bearer k2', 'k1')).toBe(false);
    expect(keyMatches('Bearer', 'k1')).toBe(false);
    expect(keyMatches('Basic k1', 'k1')).toBe(false);
    expect(keyMatches(['Bearer k1'], 'k1')).toBe(false);
    expect(keyMatches(undefined, 'k1')).toBe(false);
  });

  it('reads a long run of whitespace at once', () => {
    const start = Date.now();
    expect(keyMatches(`bearer\t${'\t'.repeat(200_000)}x`, 'k1')).toBe(false);
    expect(Date.now() - start).toBeLessThan(200);
  });
});

describe('the org’s guardrail', () => {
  const g = { id: 'abc123def', version: '3' };

  it('rides InvokeModel calls in headers, over one the client named', () => {
    const out = withGuardrail('/model/x/invoke-with-response-stream', { 'x-amzn-bedrock-guardrailidentifier': 'weaker', 'content-type': 'application/json' }, Buffer.from('{}'), g);
    expect(out?.headers).toMatchObject({ 'x-amzn-bedrock-guardrailidentifier': 'abc123def', 'x-amzn-bedrock-guardrailversion': '3' });
  });

  it('rides Converse calls in the body', () => {
    const out = withGuardrail('/model/x/converse', {}, Buffer.from('{"messages":[],"guardrailConfig":{"guardrailIdentifier":"weaker"}}'), g);
    expect(JSON.parse(out!.body.toString())).toMatchObject({ messages: [], guardrailConfig: { guardrailIdentifier: 'abc123def', guardrailVersion: '3' } });
    expect(withGuardrail('/model/x/converse', {}, Buffer.from('not json'), g)).toBeNull();
  });

  it('leaves calls Bedrock applies none to as they came', () => {
    const body = Buffer.from('{}');
    expect(withGuardrail('/openai/v1/responses', { a: 'b' }, body, g)).toEqual({ headers: { a: 'b' }, body });
  });

  it('is signed with the call', async () => {
    const sign = vi.fn(async (r: { headers: Record<string, string> }) => r.headers);
    const send = vi.fn(async () => ({ status: 200, headers: {}, body: Readable.from([Buffer.from('ok')]) }));
    const proxy = new BedrockProxy({ region: 'us-east-1', signer: { sign }, send, log: () => {}, guardrail: () => g });
    await proxy.start();
    try {
      const res = await fetch(`${proxy.env().ANTHROPIC_BEDROCK_BASE_URL}/model/m/invoke`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(200);
      const signed = sign.mock.calls[0][0] as unknown as { headers: Record<string, string> };
      expect(signed.headers['x-amzn-bedrock-guardrailidentifier']).toBe('abc123def');
    } finally {
      proxy.stop();
    }
  });
});

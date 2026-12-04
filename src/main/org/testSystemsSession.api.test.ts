import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { credentialEnv, type TestSystem } from '../../shared/testSystems';
import { TestSystemsSession, apiQuery, refusedApiPath, type ApiCallLog, type BrowserChild, type ToolResult } from './testSystemsSession';

const billing: TestSystem = {
  id: 'billing',
  name: 'Billing',
  url: 'https://staging.billing.acme.dev',
  envPattern: 'https://{env}.feature.billing.acme.dev',
  signIn: { kind: 'form', loginPath: '/login', userField: '#email', passwordField: '#password', submit: 'button' },
  guide: '',
  workers: [],
  api: { pathPrefix: '/api/', storageKey: 'store|authentication', headers: [{ name: 'Authorization', value: '{token}' }, { name: 'X-XSRF-TOKEN', value: '{xsrfToken}' }] },
};
const E = credentialEnv('billing');
const SECRETS: Record<string, string> = { [E.user]: 'qa@acme.dev', [E.password]: 'hunter2-secret' };
const TOKEN = 'tok-abcdef-123456';
const XSRF = 'xsrf-998877';

interface Sent {
  url: string;
  init: RequestInit & { headers: Record<string, string> };
}

/// A browser whose run code is really run: sign-in scripts answer as signed
/// in, and an API script runs against a page on `pageAt`, with this storage
/// and a fetch that answers `respond`.
function browser(opts: { pageAt?: string; storage?: Record<string, string>; respond?: (s: Sent) => Response | Promise<Response> } = {}) {
  const sent: Sent[] = [];
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const storage = opts.storage ?? { 'store|authentication': JSON.stringify({ token: TOKEN, xsrfToken: XSRF, user: { id: 7 } }) };
  vi.stubGlobal('window', { localStorage: { getItem: (k: string) => (k in storage ? storage[k] : null) } });
  vi.stubGlobal('fetch', async (url: string, init: Sent['init']) => {
    const s = { url, init };
    sent.push(s);
    return opts.respond ? opts.respond(s) : new Response(JSON.stringify({ id: 42 }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const child: BrowserChild = {
    listTools: async () => [],
    callTool: async (name, args): Promise<ToolResult> => {
      calls.push({ name, args });
      const code = String(args.code ?? '');
      if (name === 'browser_run_code_unsafe' && code.includes('localStorage')) {
        const fn = new Function(`return (${code})`)() as (page: unknown) => Promise<string>;
        const page = { url: () => opts.pageAt ?? 'https://staging.billing.acme.dev/home', evaluate: (f: (a: unknown) => unknown, a: unknown) => f(a) };
        const out = await fn(page);
        return { content: [{ type: 'text', text: `### Result\n${JSON.stringify(out)}\n### Ran Playwright code\n\`\`\`js\n${code}\n\`\`\`` }] };
      }
      if (name === 'browser_run_code_unsafe') return { content: [{ type: 'text', text: '### Result\n"https://staging.billing.acme.dev/home"' }] };
      return { content: [{ type: 'text', text: `### Page\n- Page URL: ${String(args.url ?? '')}\n` }] };
    },
    close: async () => {},
  };
  return { child, sent, calls };
}

function session(systems: TestSystem[], child: BrowserChild, log?: ApiCallLog[]) {
  return new TestSystemsSession({
    systems: () => systems,
    secret: (n) => SECRETS[n],
    startBrowser: async () => child,
    tempDir: () => path.join(os.tmpdir(), 'overcli-ts-api-test'),
    sleep: async () => {},
    worker: 'Quinn',
    run: 'conv-1',
    ...(log ? { log: (e: ApiCallLog) => void log.push(e) } : {}),
  });
}

const reply = (r: ToolResult) => JSON.parse(r.content[0].text ?? '') as Record<string, unknown>;

afterEach(() => vi.unstubAllGlobals());

describe('api paths', () => {
  it('allows relative paths under the prefix', () => {
    for (const ok of ['/api/users', '/api/users/42', '/api/a-b_c.d~e/%20x']) expect(refusedApiPath(ok, '/api/')).toBeNull();
  });

  it('refuses anything that could leave it', () => {
    for (const bad of ['', 'api/users', '/other', 'https://evil.example/api/x', '//evil.example/api/', '/api//evil', '/api/../admin', '/api/%2e%2e/admin', '/api/a/..', '/api/./x', '/api\\x', '/api/x?token=1', '/api/x#y', '/api/ x', '/api/%2f%2fevil', '/api/%ZZ']) {
      expect(refusedApiPath(bad, '/api/'), bad).not.toBeNull();
    }
  });

  it('builds a query from scalars and lists, and refuses objects', () => {
    expect(apiQuery({ a: 1, b: 'x y', c: [true, 'z'], d: null })).toEqual({ ok: true, search: '?a=1&b=x+y&c=true&c=z' });
    expect(apiQuery(undefined)).toEqual({ ok: true, search: '' });
    expect(apiQuery({ a: { b: 1 } }).ok).toBe(false);
    expect(apiQuery([1]).ok).toBe(false);
  });
});

describe('api_request', () => {
  it('is offered only when an app the worker may open is set up for it', async () => {
    const { child } = browser();
    expect((await session([billing], child).listTools()).map((t) => t.name)).toContain('api_request');
    expect((await session([{ ...billing, api: undefined }], child).listTools()).map((t) => t.name)).not.toContain('api_request');
  });

  it('calls same-origin from the page with the session’s headers, and never says them', async () => {
    const log: ApiCallLog[] = [];
    const { child, sent, calls } = browser({
      respond: () => new Response(JSON.stringify({ echoed: TOKEN, xsrf: XSRF, ok: true }), { status: 201, statusText: 'Created', headers: { 'content-type': 'application/json', 'set-cookie': 'a=b' } }),
    });
    const s = session([billing], child, log);
    await s.call('open_system', { system: 'billing' });
    const res = await s.call('api_request', { method: 'post', path: '/api/users', query: { dryRun: true }, body: { name: 'Pat' } });
    expect(res.isError).toBeUndefined();
    const out = reply(res);
    expect(out).toMatchObject({ status: 201, statusText: 'Created', headers: { 'content-type': 'application/json' }, url: '/api/users?dryRun=true' });
    expect(Object.keys(out.headers as object)).toEqual(['content-type']);
    expect(out.body).toBe('{"echoed":"[hidden]","xsrf":"[hidden]","ok":true}');
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://staging.billing.acme.dev/api/users?dryRun=true');
    expect(sent[0].init).toMatchObject({ method: 'POST', credentials: 'include', redirect: 'manual', body: '{"name":"Pat"}' });
    expect(sent[0].init.headers).toMatchObject({ Authorization: TOKEN, 'X-XSRF-TOKEN': XSRF, 'Content-Type': 'application/json' });
    // Nothing the worker or the code sees holds the token.
    expect(JSON.stringify(res)).not.toContain(TOKEN);
    expect(JSON.stringify(calls)).not.toContain(TOKEN);
    expect(log).toEqual([expect.objectContaining({ tool: 'api_request', worker: 'Quinn', run: 'conv-1', system: 'billing', method: 'POST', path: '/api/users', status: 201 })]);
    expect(JSON.stringify(log)).not.toContain('Pat');
  });

  it('fills a header template, and hides the token in an encoded echo too', async () => {
    const sys: TestSystem = { ...billing, api: { pathPrefix: '/api/', storageKey: 'auth', headers: [{ name: 'Authorization', value: 'Bearer {session.token}' }] } };
    const tok = 'a/b+c=d-long';
    const { child, sent } = browser({ storage: { auth: JSON.stringify({ session: { token: tok } }) }, respond: () => new Response(`x ${encodeURIComponent(tok)} y`, { status: 200 }) });
    const s = session([sys], child);
    await s.call('open_system', { system: 'billing' });
    const out = reply(await s.call('api_request', { method: 'GET', path: '/api/me' }));
    expect(sent[0].init.headers.Authorization).toBe(`Bearer ${tok}`);
    expect(out.body).toBe('x [hidden] y');
  });

  it('trims the body to maxBodyChars and says so', async () => {
    const { child } = browser({ respond: () => new Response('x'.repeat(1000), { status: 200, headers: { 'content-type': 'text/plain' } }) });
    const s = session([billing], child);
    await s.call('open_system', { system: 'billing' });
    const out = reply(await s.call('api_request', { method: 'GET', path: '/api/big', maxBodyChars: 150 }));
    expect((out.body as string).length).toBe(150);
    expect(out.truncated).toContain('150 of 1000');
  });

  it('stops reading a large body once it has enough, and cancels the rest', async () => {
    let pulls = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls++;
        c.enqueue(new TextEncoder().encode('y'.repeat(100)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { child } = browser({ respond: () => new Response(endless, { status: 200, headers: { 'content-type': 'text/plain' } }) });
    const s = session([billing], child);
    await s.call('open_system', { system: 'billing' });
    const out = reply(await s.call('api_request', { method: 'GET', path: '/api/export', maxBodyChars: 500 }));
    expect((out.body as string).length).toBe(500);
    expect(out.truncated).toMatch(/^500 of \d+\+ characters/);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(20);
  });

  it('never shows part of a token cut off at the end of what was read', async () => {
    // The token is echoed many times, so hiding them shortens the text a lot,
    // and the read stops partway through a copy of it.
    let rest = `${TOKEN},`.repeat(40);
    const echo = new ReadableStream<Uint8Array>({
      pull(c) {
        if (!rest) return c.close();
        c.enqueue(new TextEncoder().encode(rest.slice(0, 7)));
        rest = rest.slice(7);
      },
    });
    const { child } = browser({ respond: () => new Response(echo, { status: 200 }) });
    const s = session([billing], child);
    await s.call('open_system', { system: 'billing' });
    const out = reply(await s.call('api_request', { method: 'GET', path: '/api/echo', maxBodyChars: 100 }));
    const body = out.body as string;
    expect(body).toContain('[hidden]');
    expect(body).not.toMatch(/tok-|abcdef|123456/);
  });

  it('says not signed in when the session is missing or a field is empty, and sends nothing', async () => {
    for (const storage of [{}, { 'store|authentication': JSON.stringify({ token: '', xsrfToken: XSRF }) }] as Array<Record<string, string>>) {
      const log: ApiCallLog[] = [];
      const { child, sent } = browser({ storage });
      const s = session([billing], child, log);
      await s.call('open_system', { system: 'billing' });
      const res = await s.call('api_request', { method: 'GET', path: '/api/me' });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain('Not signed in');
      expect(res.content[0].text).toContain('sign_in_again');
      expect(sent).toEqual([]);
      expect(log[0]).toMatchObject({ error: 'signed-out', path: '/api/me' });
    }
  });

  it('sends nothing when the page has left the app', async () => {
    const { child, sent } = browser({ pageAt: 'https://evil.example/x' });
    const s = session([billing], child);
    await s.call('open_system', { system: 'billing' });
    const res = await s.call('api_request', { method: 'GET', path: '/api/me' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('isn’t on Billing');
    expect(sent).toEqual([]);
  });

  it('calls the feature environment that was opened', async () => {
    const { child, sent } = browser({ pageAt: 'https://bill-7.feature.billing.acme.dev/home' });
    const s = session([billing], child);
    await s.call('open_system', { system: 'billing', environment: 'BILL-7' });
    await s.call('api_request', { method: 'DELETE', path: '/api/drafts/1' });
    expect(sent[0].url).toBe('https://bill-7.feature.billing.acme.dev/api/drafts/1');
  });

  it('refuses before the browser: nothing open, another app, no API, a bad path, a GET body', async () => {
    const { child, calls } = browser();
    const s = session([billing, { ...billing, id: 'crm', name: 'CRM' }, { ...billing, id: 'plain', name: 'Plain', api: undefined }], child);
    expect((await s.call('api_request', { method: 'GET', path: '/api/me' })).content[0].text).toContain('open_system first');
    await s.call('open_system', { system: 'billing' });
    const before = calls.length;
    expect((await s.call('api_request', { system: 'crm', method: 'GET', path: '/api/me' })).content[0].text).toContain('isn’t the open app');
    expect((await s.call('api_request', { method: 'TRACE', path: '/api/me' })).isError).toBe(true);
    expect((await s.call('api_request', { method: 'GET', path: 'https://evil.example/api/me' })).isError).toBe(true);
    expect((await s.call('api_request', { method: 'GET', path: '/api/../admin' })).isError).toBe(true);
    expect((await s.call('api_request', { method: 'GET', path: '/api/me', body: { a: 1 } })).isError).toBe(true);
    expect(calls.length).toBe(before);
    await s.call('open_system', { system: 'plain' });
    expect((await s.call('api_request', { method: 'GET', path: '/api/me' })).content[0].text).toContain('isn’t set up for API calls');
  });

  it('flags a redirect and a 401 as a session that may have run out', async () => {
    const { child } = browser({ respond: () => new Response('nope', { status: 401, statusText: 'Unauthorized' }) });
    const s = session([billing], child);
    await s.call('open_system', { system: 'billing' });
    const out = reply(await s.call('api_request', { method: 'GET', path: '/api/me' }));
    expect(out).toMatchObject({ status: 401, hint: expect.stringContaining('sign_in_again') });
  });
});

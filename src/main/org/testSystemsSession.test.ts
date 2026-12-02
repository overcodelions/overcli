import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { credentialEnv, extraEnv, type TestSystem } from '../../shared/testSystems';
import { BLANK_KEYFRAME_BYTES, BLANK_RETRY_MS, blockedAddress, judgeVideo, webmFrames, LIKELY_BLANK_BYTES, MAX_INLINE_IMAGE_BYTES, MAX_SIGN_INS_AGAIN, TestSystemsSession, jsLiteral, pageUrlOf, MAX_VIDEO_BYTES, parseSetCookies, resultValue, screenshotName, videoName, type BrowserChild, type ToolResult } from './testSystemsSession';

const billing: TestSystem = {
  id: 'billing',
  name: 'Billing',
  url: 'https://staging.billing.acme.dev',
  envPattern: 'https://{env}.feature.billing.acme.dev',
  signIn: { kind: 'form', loginPath: '/login', userField: '#email', passwordField: '#password', submit: 'button' },
  guide: 'Check invoices.',
  workers: [],
};
const E = credentialEnv('billing');
const SECRETS: Record<string, string> = { [E.user]: 'qa@acme.dev', [E.password]: 'hunter2-secret', [E.key]: 'qa-key-123', [extraEnv('billing', 'pin')]: 'pin-98765' };

/// A screenshot the size of a real page's.
const PAGE_PNG = Buffer.alloc(LIKELY_BLANK_BYTES + 5000, 3);

const page = (url: string, extra = ''): ToolResult => ({ content: [{ type: 'text', text: `### Page\n- Page URL: ${url}\n- Page Title: x\n${extra}` }] });

function fakeBrowser(onCall: (name: string, args: Record<string, unknown>) => ToolResult) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const child: BrowserChild = {
    listTools: async () => ['browser_navigate', 'browser_click', 'browser_evaluate', 'browser_run_code_unsafe', 'browser_cookie_list', 'browser_snapshot'].map((name) => ({ name, inputSchema: { type: 'object' } })),
    callTool: async (name, args) => {
      calls.push({ name, args });
      return onCall(name, args);
    },
    close: async () => {},
  };
  return { child, calls };
}

function session(systems: TestSystem[], browser: BrowserChild, more: { worker?: string; fetch?: typeof fetch; now?: () => number } = {}) {
  return new TestSystemsSession({
    systems: () => systems,
    secret: (n) => SECRETS[n],
    startBrowser: async () => browser,
    tempDir: () => path.join(os.tmpdir(), 'overcli-ts-test'),
    sleep: async () => {},
    ...more,
  });
}

describe('a value in the sign-in script', () => {
  it('stays the same value, and can’t break out of its quotes', () => {
    for (const v of ['pa"ss\\word', "it's", '</script><script>alert(1)</script>', 'a\nb', 'x\u2028y\u2029z', 'button:has-text("Log In")', '#a > .b']) {
      const literal = jsLiteral(v);
      expect(literal).not.toMatch(/[<>\u2028\u2029\n]/);
      expect(new Function(`return ${literal}`)()).toBe(v);
    }
  });
});

describe('the test-systems tool', () => {
  it('passes through only safe browsing, and refuses the rest', async () => {
    const { child, calls } = fakeBrowser(() => page('https://x'));
    const s = session([billing], child);
    const names = (await s.listTools()).map((t) => t.name);
    expect(names).toEqual(['list_systems', 'open_system', 'sign_in_again', 'start_video', 'stop_video', 'browser_navigate', 'browser_click', 'browser_snapshot']);
    // devtools is on for video; the rest of it stays with this side.
    for (const blocked of ['browser_evaluate', 'browser_run_code_unsafe', 'browser_cookie_list', 'browser_storage_state', 'browser_annotate', 'browser_start_video', 'browser_start_tracing', 'browser_video_show_actions']) {
      expect((await s.call(blocked, {})).isError).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it('signs in on a feature environment by filling the form, and never says the password', async () => {
    const { child, calls } = fakeBrowser((name, args) =>
      name === 'browser_run_code_unsafe' ? { content: [{ type: 'text', text: '### Result\n"https://bill-7.feature.billing.acme.dev/home"\n### Ran Playwright code\n```js\n' + String(args.code) + '\n```' }] } : page(String(args.url ?? '')),
    );
    const res = await session([billing], child).call('open_system', { system: 'billing', environment: 'BILL-7' });
    expect(res.isError).toBeUndefined();
    const all = JSON.stringify(res);
    expect(all).toContain('Billing is open on the bill-7 environment at https://bill-7.feature.billing.acme.dev, signed in.');
    expect(all).toContain('Check invoices.');
    expect(all).not.toContain('hunter2-secret');
    const code = String(calls[0].args.code);
    expect(calls[0].name).toBe('browser_run_code_unsafe');
    expect(code).toContain('"https://bill-7.feature.billing.acme.dev/login"');
    expect(code).toContain('"hunter2-secret"');
    expect(calls[1]).toEqual({ name: 'browser_navigate', args: { url: 'https://bill-7.feature.billing.acme.dev' } });
  });

  it('fills extra fields in order, presses Next, then the password', async () => {
    const sys: TestSystem = { ...billing, signIn: { ...(billing.signIn as Extract<TestSystem['signIn'], { kind: 'form' }>), nextButton: '#next', extra: [
      { label: 'Tenant', key: 'tenant', selector: '#tenant', action: 'select', value: 'acme' },
      { label: 'PIN', key: 'pin', selector: '#pin', action: 'fill', secret: true },
      { label: 'Remember me', key: 'remember-me', selector: '#remember', action: 'check' },
    ] } };
    const { child, calls } = fakeBrowser((name, args) => (name === 'browser_run_code_unsafe' ? { content: [{ type: 'text', text: '### Result\n"https://staging.billing.acme.dev/home"' }] } : page(String(args.url ?? ''), 'textbox "PIN" value="pin-98765"')));
    const res = await session([sys], child).call('open_system', { system: 'billing' });
    expect(res.isError).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain('pin-98765');
    const code = String(calls[0].args.code);
    const order = ['fill("qa@acme.dev")', 'selectOption("acme")', 'fill("pin-98765")', '.check()', '"#next"', 'waitFor({ timeout: 20000 })', 'fill("hunter2-secret")'].map((x) => code.indexOf(x));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('says which extra field has no value yet', async () => {
    const sys: TestSystem = { ...billing, id: 'portal', signIn: { ...(billing.signIn as Extract<TestSystem['signIn'], { kind: 'form' }>), extra: [{ label: 'PIN', key: 'pin', selector: '#pin', action: 'fill', secret: true }] } };
    const P = credentialEnv('portal');
    Object.assign(SECRETS, { [P.user]: 'u', [P.password]: 'portal-pass' });
    const { child, calls } = fakeBrowser(() => page('https://x'));
    const res = await session([sys], child).call('open_system', { system: 'portal' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toContain('no value for PIN');
    expect(calls).toEqual([]);
  });

  it('tries installing a missing browser once, then says how to fix it', async () => {
    const { child, calls } = fakeBrowser(() => ({ isError: true, content: [{ type: 'text', text: "Error: Chromium distribution 'chrome' is not found at /opt/google/chrome/chrome" }] }));
    const res = await session([{ ...billing, signIn: { kind: 'none' } }], child).call('open_system', { system: 'billing' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toContain('npx playwright install --with-deps chromium');
    expect(calls.map((c) => c.name)).toEqual(['browser_navigate', 'browser_install', 'browser_navigate']);
  });

  it('sends nothing to an address outside the app', async () => {
    const { child, calls } = fakeBrowser(() => page('https://x'));
    const res = await session([billing], child).call('open_system', { system: 'Billing', environment: 'https://evil.example' });
    expect(res.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it('says so when the sign-in doesn’t stick', async () => {
    const { child } = fakeBrowser((name) => (name === 'browser_run_code_unsafe' ? { content: [{ type: 'text', text: '### Result\n"https://staging.billing.acme.dev/login?error=1"' }] } : page('https://x')));
    const res = await session([billing], child).call('open_system', { system: 'billing' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toContain('Still on Billing’s sign-in page');
  });

  it('gives a slow sign-in time to leave the page, and passes on what the page says if it stays', async () => {
    const { child, calls } = fakeBrowser((name) =>
      name === 'browser_run_code_unsafe' ? { content: [{ type: 'text', text: '### Result\n"https://staging.billing.acme.dev/login\\nInvalid password hunter2-secret"' }] } : page('https://x'),
    );
    const res = await session([billing], child).call('open_system', { system: 'billing' });
    const said = JSON.stringify(res);
    expect(res.isError).toBe(true);
    expect(said).toContain('The page says: “Invalid password [hidden]”');
    expect(said).not.toContain('hunter2-secret');
    const code = String(calls[0].args.code);
    expect(code).toContain('page.waitForURL');
    expect(code).toContain('startsWith("/login")');
    // It must run as a script in the browser: the newline stays escaped.
    expect(code).toContain("'\\n'");
  });

  it('says so when the sign-in page showed no reason', async () => {
    const { child } = fakeBrowser((name) => (name === 'browser_run_code_unsafe' ? { content: [{ type: 'text', text: '### Result\n"https://staging.billing.acme.dev/login\\n"' }] } : page('https://x')));
    expect(JSON.stringify(await session([billing], child).call('open_system', { system: 'billing' }))).toContain('The page showed no error.');
  });

  it('signs in again when a page lands on the sign-in page, reopens it, and gives up after a few', async () => {
    let expired = false;
    const { child, calls } = fakeBrowser((name, args) => {
      if (name === 'browser_run_code_unsafe') return { content: [{ type: 'text', text: '### Result\n"https://staging.billing.acme.dev/home"\n### Ran Playwright code\nawait page.goto("https://staging.billing.acme.dev/login")' }] };
      if (name === 'browser_click' && expired) return page('https://staging.billing.acme.dev/login?next=/invoices');
      return page(String(args.url ?? 'https://staging.billing.acme.dev/invoices'));
    });
    const s = session([billing], child);
    await s.call('open_system', { system: 'billing' });
    await s.call('browser_navigate', { url: 'https://staging.billing.acme.dev/invoices' });
    expired = true;
    const res = await s.call('browser_click', { ref: 'e1' });
    expect(JSON.stringify(res)).toContain('The session had run out, so it was signed in again and https://staging.billing.acme.dev/invoices reopened.');
    expect(calls.filter((c) => c.name === 'browser_run_code_unsafe')).toHaveLength(2);
    for (let i = 1; i < MAX_SIGN_INS_AGAIN; i++) await s.call('browser_click', { ref: 'e1' });
    const last = await s.call('browser_click', { ref: 'e1' });
    expect(last.isError).toBe(true);
    expect(JSON.stringify(last)).toContain('keeps signing out');
  });

  it('waits for the environment’s health check, and says when it never comes up', async () => {
    let t = 0;
    let answers = [503, 503, 200];
    const fetchFake = (async () => ({ status: answers.shift() ?? 503 }) as Response) as unknown as typeof fetch;
    const sys = { ...billing, healthPath: '/health', readyTimeoutSec: 60, signIn: { kind: 'none' as const } };
    const { child } = fakeBrowser((_n, args) => page(String(args.url)));
    expect((await session([sys], child, { fetch: fetchFake, now: () => (t += 5000) }).call('open_system', { system: 'billing' })).isError).toBeUndefined();
    answers = [];
    const res = await session([sys], child, { fetch: fetchFake, now: () => (t += 5000) }).call('open_system', { system: 'billing' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toContain('isn’t up');
  });

  it('signs in through a test login endpoint and loads its session', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchFake = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return { status: 200, headers: { getSetCookie: () => ['sid=abc; Path=/; HttpOnly; Secure; SameSite=Strict'] }, json: async () => ({}) } as unknown as Response;
    }) as unknown as typeof fetch;
    const sys: TestSystem = { ...billing, signIn: { kind: 'endpoint', path: '/test/login' } };
    const { child, calls } = fakeBrowser((_n, args) => page(String(args.url ?? '')));
    const res = await session([sys], child, { fetch: fetchFake }).call('open_system', { system: 'billing', environment: 'bill-2' });
    expect(res.isError).toBeUndefined();
    expect(seen[0].url).toBe('https://bill-2.feature.billing.acme.dev/test/login');
    expect((seen[0].init.headers as Record<string, string>).Authorization).toBe('Bearer qa-key-123');
    expect(calls[0].name).toBe('browser_set_storage_state');
    expect(JSON.stringify(res)).not.toContain('qa-key-123');
  });

  it('shows each worker only the apps it may open', async () => {
    const { child } = fakeBrowser(() => page('https://x'));
    const only = { ...billing, workers: ['QA Bot'] };
    expect(JSON.stringify(await session([only], child, { worker: 'Analyst' }).call('list_systems', {}))).toContain('No apps to test');
    expect(JSON.stringify(await session([only], child, { worker: 'QA Bot' }).call('list_systems', {}))).toContain('## Billing');
    expect((await session([only], child, { worker: 'Analyst' }).call('open_system', { system: 'billing' })).isError).toBe(true);
  });

  it('hides a password the page shows back', async () => {
    const { child } = fakeBrowser(() => page('https://x', 'textbox "Password" value="hunter2-secret"'));
    const res = await session([billing], child).call('browser_snapshot', {});
    expect(JSON.stringify(res)).not.toContain('hunter2-secret');
    expect(JSON.stringify(res)).toContain('[hidden]');
  });
});

describe('where the browser may go', () => {
  const internal: TestSystem = { ...billing, id: 'admin', name: 'Admin', url: 'http://10.1.2.3:8080', envPattern: 'http://{env}.qa.acme.internal', signIn: { kind: 'none' }, workers: [] };
  it('refuses loopback, private, link-local and metadata addresses written out, before the browser is asked', async () => {
    const { child, calls } = fakeBrowser((_n, args) => page(String(args.url)));
    const s = session([internal], child);
    for (const url of ['http://127.0.0.1:9464/metrics', 'http://localhost:3000', 'http://app.localhost', 'http://169.254.169.254/latest/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:a9fe:a9fe]/', 'http://192.168.1.1', 'http://172.20.0.5', 'http://100.100.100.100', 'http://0.0.0.0:8080', 'http://2130706433/']) {
      const res = await s.call('browser_navigate', { url });
      expect(res.isError, url).toBe(true);
    }
    expect((await s.call('browser_tabs', { action: 'new', url: 'http://169.254.169.254/' })).isError).toBe(true);
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'chrome://settings', 'not a url']) expect((await s.call('browser_navigate', { url })).isError, url).toBe(true);
    // Nothing refused ever reached the browser.
    expect(calls).toEqual([]);
  });

  it('lets the apps’ own environments be private, and the public internet through', async () => {
    const { child, calls } = fakeBrowser((_n, args) => page(String(args.url)));
    const s = session([internal], child);
    for (const url of ['http://10.1.2.3:8080/users', 'http://bill-7.qa.acme.internal/', 'https://docs.acme.dev/guide', 'about:blank']) expect((await s.call('browser_navigate', { url })).isError, url).toBeUndefined();
    expect(calls.map((c) => c.args.url)).toEqual(['http://10.1.2.3:8080/users', 'http://bill-7.qa.acme.internal/', 'https://docs.acme.dev/guide', 'about:blank']);
    // The same private address on another port isn't the app.
    expect((await s.call('browser_navigate', { url: 'http://10.1.2.3:22/' })).isError).toBe(true);
  });

  it('takes the browser off a private page it was sent to, and doesn’t show it', async () => {
    const { child, calls } = fakeBrowser((name, args) => (name === 'browser_click' ? page('http://169.254.169.254/latest/meta-data/', 'secret-role-name') : page(String(args.url))));
    const s = session([internal], child);
    await s.call('browser_navigate', { url: 'https://docs.acme.dev/' });
    const res = await s.call('browser_click', { ref: 'e3' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).not.toContain('secret-role-name');
    expect(calls.at(-1)).toEqual({ name: 'browser_navigate', args: { url: 'about:blank' } });
  });

  it('leaves names to the browser’s proxy, and says so when the proxy refused one', async () => {
    const { child, calls } = fakeBrowser((_n, args) =>
      String(args.url).includes('meta')
        ? { content: [{ type: 'text', text: '### Error\nError: page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://meta.acme.dev/' }], isError: true }
        : page(String(args.url)),
    );
    const s = session([internal], child);
    // No lookup on the way: the proxy judges a name as the browser connects.
    expect((await s.call('browser_navigate', { url: 'https://docs.acme.dev/' })).isError).toBeUndefined();
    const res = await s.call('browser_navigate', { url: 'https://meta.acme.dev/' });
    expect(JSON.stringify(res)).toContain('refused by the browser’s proxy');
    expect(calls).toHaveLength(2);
  });

  it('judges addresses, IPv4 hidden in IPv6 included', () => {
    for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '::7f00:1', '64:ff9b::a9fe:a9fe', 'ff02::1', 'nonsense']) expect(blockedAddress(ip), ip).toBe(true);
    for (const ip of ['203.0.113.10', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '[2001:db8::1]']) expect(blockedAddress(ip), ip).toBe(false);
  });
});

describe('the pieces', () => {
  it('reads what run code returned, not the code it echoes', () => {
    expect(resultValue({ content: [{ type: 'text', text: '### Result\n"https://a.acme.dev/home"\n### Ran Playwright code\ngoto("https://a.acme.dev/login")' }] })).toBe('https://a.acme.dev/home');
    expect(resultValue({ content: [{ type: 'text', text: 'no result' }] })).toBeUndefined();
  });

  it('reads the page a result is on', () => {
    expect(pageUrlOf(page('https://a.acme.dev/x?y=1'))).toBe('https://a.acme.dev/x?y=1');
    expect(pageUrlOf({ content: [{ type: 'text', text: 'nothing' }] })).toBeUndefined();
  });

  it('turns Set-Cookie into Playwright cookies', () => {
    const [c] = parseSetCookies(['sid=a=b; Domain=acme.dev; Path=/app; HttpOnly; Secure; SameSite=None; Max-Age=60'], 'x.acme.dev');
    expect(c).toMatchObject({ name: 'sid', value: 'a=b', domain: '.acme.dev', path: '/app', httpOnly: true, secure: true, sameSite: 'None' });
    expect(c.expires).toBeGreaterThan(Date.now() / 1000);
    expect(parseSetCookies(['junk'], 'x')).toEqual([]);
  });
});

describe('screenshots', () => {
  it('are named, never placed: no folder, plain characters, the right extension', () => {
    expect(screenshotName('/data/projects/acme/shots/BILL-123-AC1.png', undefined)).toBe('BILL-123-AC1.png');
    expect(screenshotName('..\\evil\\name with spaces.jpg', 'jpeg')).toBe('name-with-spaces.jpeg');
    expect(screenshotName('', 'png', 42)).toBe('screenshot-42.png');
  });

  it('are taken in the browser’s own folder and kept with the run’s files', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-shot-'));
    const files = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-evidence-'));
    const { child, calls } = fakeBrowser((name, args) => {
      if (name === 'browser_take_screenshot') {
        fs.writeFileSync(String(args.filename), PAGE_PNG);
        return { content: [{ type: 'text', text: `### Result\nTook the screenshot and saved it as ${String(args.filename)}` }, { type: 'image', data: 'aW1n', mimeType: 'image/png' }] };
      }
      return page('https://staging.billing.acme.dev/home');
    });
    const s = new TestSystemsSession({ systems: () => [billing], secret: (n) => SECRETS[n], startBrowser: async () => child, tempDir: () => tmp, sleep: async () => {}, filesDir: files });
    const res = await s.call('browser_take_screenshot', { filename: '/data/projects/acme/shots/BILL-123-AC1.png' });
    expect(calls[0].args.filename).toBe(path.join(tmp, 'BILL-123-AC1.png'));
    expect(fs.readFileSync(path.join(files, 'BILL-123-AC1.png')).equals(PAGE_PNG)).toBe(true);
    expect(JSON.stringify(res)).toContain('with this run’s files');
    // Never the browser's own folder: a later step would go looking for it.
    expect(JSON.stringify(res)).not.toContain(tmp);
    expect(JSON.stringify(res)).toContain('in this step only');
    // The kept copy's path, for a tool that attaches it to a ticket.
    expect(JSON.stringify(res)).toContain(path.join(files, 'BILL-123-AC1.png'));
    expect(res.content.some((c) => c.type === 'image')).toBe(true);
    await s.call('browser_take_screenshot', { filename: 'BILL-123-AC1.png' });
    expect(fs.existsSync(path.join(files, 'BILL-123-AC1-2.png'))).toBe(true);
    await s.call('browser_snapshot', { filename: '/etc/x.md' });
    expect(calls[2].args).not.toHaveProperty('filename');
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(files, { recursive: true, force: true });
  });

  // Playwright sends no picture back when it's given a file name, as here.
  function shooter(sizes: number[]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-shot-'));
    let n = 0;
    const slept: number[] = [];
    const { child, calls } = fakeBrowser((name, args) => {
      if (name === 'browser_take_screenshot') {
        fs.writeFileSync(String(args.filename), Buffer.alloc(sizes[Math.min(n++, sizes.length - 1)], 3));
        return { content: [{ type: 'text', text: `### Result\nSaved it as ${String(args.filename)}` }] };
      }
      return page('https://staging.billing.acme.dev/home');
    });
    const s = new TestSystemsSession({ systems: () => [billing], secret: (n) => SECRETS[n], startBrowser: async () => child, tempDir: () => tmp, sleep: async (ms) => void slept.push(ms) });
    const shots = () => calls.filter((c) => c.name === 'browser_take_screenshot').length;
    return { s, shots, slept, done: () => fs.rmSync(tmp, { recursive: true, force: true }) };
  }
  const said = (res: ToolResult) => res.content.map((c) => c.text ?? '').join(' ');

  it('are sent back for the worker to see, from the file', async () => {
    const t = shooter([PAGE_PNG.length]);
    const res = await t.s.call('browser_take_screenshot', {});
    const img = res.content.find((c) => c.type === 'image');
    expect(img).toMatchObject({ mimeType: 'image/png', data: PAGE_PNG.toString('base64') });
    expect(said(res)).toContain('shown below');
    expect(t.shots()).toBe(1);
    t.done();
  });

  it('are not sent back when too large to show, and say so', async () => {
    const t = shooter([MAX_INLINE_IMAGE_BYTES + 1]);
    const res = await t.s.call('browser_take_screenshot', {});
    expect(res.content.some((c) => c.type === 'image')).toBe(false);
    expect(said(res)).toContain('too large to show');
    t.done();
  });

  it('are taken again, after a moment, when they come out almost empty', async () => {
    const t = shooter([LIKELY_BLANK_BYTES - 1, PAGE_PNG.length]);
    const res = await t.s.call('browser_take_screenshot', { fullPage: true });
    expect(t.shots()).toBe(2);
    expect(t.slept).toEqual([BLANK_RETRY_MS]);
    expect(said(res)).not.toContain('almost empty');
    expect(res.content.find((c) => c.type === 'image')?.data).toBe(PAGE_PNG.toString('base64'));
    t.done();
  });

  it('warn the worker off one that stays almost empty, without trying forever', async () => {
    const t = shooter([LIKELY_BLANK_BYTES - 1]);
    const res = await t.s.call('browser_take_screenshot', {});
    expect(t.shots()).toBe(2);
    expect(said(res)).toContain('almost empty');
    expect(said(res)).toContain('Don’t use it as evidence');
    t.done();
  });
});

describe('videos', () => {
  /// A browser that records: start remembers the file, stop writes it.
  function recorder(opts: { bytes?: number; startError?: string; content?: Buffer } = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-video-'));
    const files = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-evidence-'));
    let recording: string | null = null;
    const { child, calls } = fakeBrowser((name, args) => {
      if (name === 'browser_start_video') {
        if (opts.startError) return { content: [{ type: 'text', text: opts.startError }], isError: true };
        recording = String(args.filename);
        return { content: [{ type: 'text', text: 'Video recording started.' }] };
      }
      if (name === 'browser_stop_video') {
        if (!recording) return { content: [{ type: 'text', text: 'No videos were recorded.' }] };
        if (opts.bytes && opts.bytes > 1_000_000) {
          fs.writeFileSync(recording, '');
          fs.truncateSync(recording, opts.bytes);
        } else fs.writeFileSync(recording, opts.content ?? Buffer.alloc(opts.bytes ?? 40_000, 7));
        const was = recording;
        recording = null;
        return { content: [{ type: 'text', text: `### Result\n- [Video](${was})` }] };
      }
      if (name === 'browser_run_code_unsafe') return { content: [{ type: 'text', text: '### Result\n"https://staging.billing.acme.dev/home"' }] };
      return page(String(args.url ?? 'https://staging.billing.acme.dev/home'));
    });
    const s = new TestSystemsSession({ systems: () => [billing], secret: (n) => SECRETS[n], startBrowser: async () => child, tempDir: () => tmp, sleep: async () => {}, filesDir: files });
    return { s, calls, tmp, files, done: () => [tmp, files].forEach((d) => fs.rmSync(d, { recursive: true, force: true })) };
  }
  const said = (res: ToolResult) => res.content.map((c) => c.text ?? '').join(' ');

  it('are named, never placed', () => {
    expect(videoName('/data/x/BILL-123 checkout.mp4')).toBe('BILL-123-checkout.webm');
    expect(videoName(undefined, 42)).toBe('video-42.webm');
  });

  it('are recorded in the browser’s own folder and kept with the run’s files', async () => {
    const r = recorder();
    const started = await r.s.call('start_video', { name: '../../BILL-123' });
    expect(started.isError).toBeUndefined();
    const start = r.calls.find((c) => c.name === 'browser_start_video')!;
    expect(start.args).toMatchObject({ filename: path.join(r.tmp, 'BILL-123.webm'), cursor: true, size: { width: 1280, height: 720 } });
    expect((await r.s.call('start_video', {})).isError).toBe(true);
    const res = await r.s.call('stop_video', {});
    expect(res.isError).toBeFalsy();
    expect(fs.statSync(path.join(r.files, 'BILL-123.webm')).size).toBe(40_000);
    // Out of the browser's folder, which is never named to the worker.
    expect(fs.existsSync(path.join(r.tmp, 'BILL-123.webm'))).toBe(false);
    expect(said(res)).toContain(path.join(r.files, 'BILL-123.webm'));
    expect(said(res)).not.toContain(r.tmp);
    expect((await r.s.call('stop_video', {})).isError).toBe(true);
    // A second with the same name doesn't replace the first.
    await r.s.call('start_video', { name: 'BILL-123', cursor: false });
    expect(r.calls.filter((c) => c.name === 'browser_start_video')[1].args.cursor).toBe(false);
    await r.s.call('stop_video', {});
    expect(fs.existsSync(path.join(r.files, 'BILL-123-2.webm'))).toBe(true);
    r.done();
  });

  it('never record signing in: the part before is kept, and recording carries on after', async () => {
    const r = recorder();
    await r.s.call('start_video', { name: 'BILL-9' });
    const opened = await r.s.call('open_system', { system: 'billing' });
    expect(opened.isError).toBeUndefined();
    expect(said(opened)).toContain('still recording');
    const order = r.calls.map((c) => c.name);
    const signIn = order.indexOf('browser_run_code_unsafe');
    expect(order.slice(0, signIn)).toEqual(['browser_start_video', 'browser_stop_video']);
    expect(order[signIn + 1]).toBe('browser_start_video');
    expect(r.calls[signIn + 1].args.filename).toBe(path.join(r.tmp, 'BILL-9-part2.webm'));
    const res = await r.s.call('stop_video', {});
    expect(said(res)).toContain('2 parts');
    expect(fs.existsSync(path.join(r.files, 'BILL-9.webm'))).toBe(true);
    expect(fs.existsSync(path.join(r.files, 'BILL-9-part2.webm'))).toBe(true);
    r.done();
  });

  it('say why when one couldn’t be kept or started', async () => {
    const big = recorder({ bytes: MAX_VIDEO_BYTES + 1 });
    await big.s.call('start_video', { name: 'long' });
    const res = await big.s.call('stop_video', {});
    expect(res.isError).toBe(true);
    expect(said(res)).toContain('wasn’t kept');
    expect(fs.readdirSync(big.files)).toEqual([]);
    big.done();
    const noFfmpeg = recorder({ startError: 'Error: Executable doesn’t exist at /ms-playwright/ffmpeg-1013/ffmpeg-linux' });
    const failed = await noFfmpeg.s.call('start_video', {});
    expect(failed.isError).toBe(true);
    expect(said(failed)).toContain('can’t record video');
    noFfmpeg.done();
  });

  /// A WebM as Playwright's ffmpeg writes it: a segment of unknown size,
  /// clusters of simple blocks, the first frame a keyframe of `key` bytes.
  function webm(key: number, others: number[]): Buffer {
    const el = (id: number[], body: Buffer, unknown = false) => {
      const size = unknown ? Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]) : Buffer.from([0x10 | (body.length >>> 24), (body.length >>> 16) & 0xff, (body.length >>> 8) & 0xff, body.length & 0xff]);
      return Buffer.concat([Buffer.from(id), size, body]);
    };
    const block = (bytes: number, isKey: boolean) => el([0xa3], Buffer.concat([Buffer.from([0x81, 0, 0, isKey ? 0x80 : 0]), Buffer.alloc(bytes, 3)]));
    const header = el([0x1a, 0x45, 0xdf, 0xa3], Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]));
    const info = el([0x15, 0x49, 0xa9, 0x66], Buffer.from([0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]));
    const cluster = el([0x1f, 0x43, 0xb6, 0x75], Buffer.concat([el([0xe7], Buffer.from([0])), block(key, true), ...others.map((b) => block(b, false))]));
    return Buffer.concat([header, el([0x18, 0x53, 0x80, 0x67], Buffer.concat([info, cluster]), true)]);
  }

  it('read a recording’s frames: blank, still or moving', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-webm-'));
    const write = (name: string, buf: Buffer) => {
      fs.writeFileSync(path.join(dir, name), buf);
      return path.join(dir, name);
    };
    expect(webmFrames(webm(5000, [40, 900, 30]))).toEqual({ keyframes: [5000], frames: 4, changed: 1 });
    // No picture from the browser: one small white keyframe, then repeats.
    expect(judgeVideo(write('white.webm', webm(BLANK_KEYFRAME_BYTES - 800, Array(89).fill(12))))).toBe('blank');
    // A real page that never changed.
    expect(judgeVideo(write('still.webm', webm(50_000, Array(89).fill(12))))).toBe('still');
    // Too short to say, and moving.
    expect(judgeVideo(write('short.webm', webm(50_000, [12, 12])))).toBe('ok');
    expect(judgeVideo(write('moving.webm', webm(50_000, [12, 4000, 12])))).toBe('ok');
    // Not WebM at all: no judgement.
    expect(judgeVideo(write('junk.webm', Buffer.alloc(4000, 7)))).toBe('ok');
    expect(webmFrames(Buffer.alloc(0))).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('don’t keep one the browser sent no picture for, and say so', async () => {
    const r = recorder({ content: webm(600, Array(89).fill(12)) });
    await r.s.call('start_video', { name: 'BILL-7' });
    const res = await r.s.call('stop_video', {});
    expect(res.isError).toBe(true);
    expect(said(res)).toContain('recorded nothing');
    expect(fs.readdirSync(r.files)).toEqual([]);
    expect(fs.existsSync(path.join(r.tmp, 'BILL-7.webm'))).toBe(false);
    r.done();
    const still = recorder({ content: webm(50_000, Array(89).fill(12)) });
    await still.s.call('start_video', { name: 'BILL-8' });
    const kept = await still.s.call('stop_video', {});
    expect(kept.isError).toBeFalsy();
    expect(said(kept)).toContain('never changes');
    expect(fs.existsSync(path.join(still.files, 'BILL-8.webm'))).toBe(true);
    still.done();
  });

  it('keeps a video still recording when the run ends', async () => {
    const r = recorder();
    await r.s.call('start_video', { name: 'left-on' });
    await r.s.close();
    expect(fs.existsSync(path.join(r.files, 'left-on.webm'))).toBe(true);
    r.done();
  });
});

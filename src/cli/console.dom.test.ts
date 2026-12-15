// The console's shared pieces, run as the page runs them: every piece in
// order, inside one function, in a browser-like window (jsdom). Instead of
// ending in render(), the wrapper hands back what each test needs.
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { JS_PIECES } from './consoleAssets';

// The page's own objects, loosely: src/cli compiles without the DOM types
// (tsconfig.main.json, which the Docker build uses), and jsdom has none.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type El = any;

const BODY = JS_PIECES.map((n) => fs.readFileSync(path.join(__dirname, 'console/js', `${n}.js`), 'utf8')).join('');

type Call = { path: string; method: string; headers: Record<string, string>; body?: unknown };
type Reply = { status?: number; type?: string; json?: unknown; text?: string };
type Page = {
  state: Record<string, unknown>;
  hashFor: () => string;
  afterSignIn: (next: string | null) => string;
  fromHash: () => void;
  api: (method: string, path: string, body?: unknown) => Promise<unknown>;
  peoplePicker: (people: Array<{ name: string; slackUserId?: string }>, chosen: string[], label: string) => { node: El; value: () => string[] };
  ruleSection: (title: string, sub: string, fields: unknown, collect: () => unknown) => El;
  h: (tag: string, attrs?: Record<string, unknown> | null, ...kids: unknown[]) => El;
  watchForm: (p: { id: string }, done: () => void, out: El) => El;
};

let open: El[] = [];
afterEach(() => {
  for (const d of open) d.window.close();
  open = [];
});

/// A page at `hash`, its /api answered by `reply` (a JSON ok by default).
function boot(opts: { hash?: string; token?: string; reply?: (c: Call) => Reply } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: `https://acme.example/${opts.hash ?? ''}`, runScripts: 'outside-only', pretendToBeVisual: true });
  open.push(dom);
  const w: El = dom.window;
  if (opts.token) w.localStorage.setItem('overcli-org-token', opts.token);
  const calls: Call[] = [];
  w.matchMedia ??= (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  w.fetch = async (input: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const call: Call = { path: String(input), method: init.method ?? 'GET', headers: init.headers ?? {}, ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const r = opts.reply?.(call) ?? {};
    const type = r.type ?? 'application/json';
    return new Response(r.text ?? JSON.stringify(r.json ?? { ok: true, people: [] }), { status: r.status ?? 200, headers: { 'Content-Type': type } });
  };
  const page = w.eval(`(function () {\n'use strict';\n${BODY}\nreturn { state: state, hashFor: hashFor, afterSignIn: afterSignIn, fromHash: fromHash, api: api, peoplePicker: peoplePicker, ruleSection: ruleSection, h: h, watchForm: watchForm };\n})()`) as Page;
  return { page, w, calls, doc: w.document };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
/// Waits for what the page loads to arrive (a few round trips through fetch).
async function until<T>(get: () => T, what: string): Promise<NonNullable<T>> {
  for (let i = 0; i < 100; i++) {
    const v = get();
    if (v) return v as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`never came: ${what}`);
}

describe('the address bar', () => {
  it('opens the page the address names, ids decoded', () => {
    const { page } = boot({ hash: '#worker/w%2F1%20acme/triggers' });
    expect(page.state.tab).toBe('worker');
    expect(page.state.workerId).toBe('w/1 acme');
    expect(page.state.workerTab).toBe('triggers');
  });

  it('writes back the same address for every kind of page', () => {
    const { page, w } = boot();
    for (const hash of ['worker/w%2F1/talk', 'team/t1/settings', 'team/t1', 'process/p1/how', 'process/p1/item%201', 'proclib/acme-intake', 'processedit/p1', 'teamtask/k1', 'teamfiles/k1', 'read/r1', 'run/run1', 'setup/secrets', 'reports']) {
      w.location.hash = hash;
      page.fromHash();
      expect(page.hashFor(), hash).toBe(hash);
    }
  });

  it('falls back to the list when an id is missing, and drops a tab a page does not have', () => {
    const { page, w } = boot();
    const at = (hash: string) => { w.location.hash = hash; page.fromHash(); return page.state; };
    expect(at('worker').tab).toBe('workers');
    expect(at('team/').tab).toBe('teams');
    expect(at('teamtask').tab).toBe('teams');
    expect(at('read').tab).toBe('library');
    expect(at('run').tab).toBe('today');
    expect(at('team/t1/nonsense').teamTab).toBeNull();
    expect(page.hashFor()).toBe('team/t1');
  });

  it('keeps a query, ignores an address that is not a page, and sends an old #people link to Setup', () => {
    const { page, w } = boot({ hash: '#reports?view=spend&days=7' });
    expect((page.state.hashQuery as URLSearchParams).get('view')).toBe('spend');
    w.location.hash = 'NotAPage';
    page.fromHash();
    expect(page.state.tab).toBe('reports');
    w.location.hash = 'people';
    page.fromHash();
    expect([page.state.tab, page.state.setupTab]).toEqual(['setup', 'people']);
  });
});

describe('after a company sign-in', () => {
  it('goes back to pairing a device, or home', () => {
    const { page } = boot();
    expect(page.afterSignIn('/pair?code=ABC-DEF')).toBe('/pair?code=ABC-DEF');
    expect(page.afterSignIn('/')).toBe('/');
    expect(page.afterSignIn(null)).toBe('/');
  });

  it('never leaves this site, however the address is written', () => {
    const { page } = boot();
    for (const next of ['//evil.example', '/\\evil.example', '/\t/evil.example', 'https://evil.example', 'javascript:alert(1)', '/pair?code=A//evil.example', '/pair?code=A&next=//evil.example', '/pair?code=A\n']) {
      expect(page.afterSignIn(next), JSON.stringify(next)).toBe('/');
    }
  });
});

describe('api()', () => {
  it('sends the token, a JSON body, and who an admin is viewing as', async () => {
    const { page, calls } = boot({ token: 'ocli_acme', reply: () => ({ json: { ok: true, n: 3 } }) });
    page.state.viewAs = { id: 'pat', name: 'Pat Acme' };
    expect(await page.api('POST', '/api/rules', { a: 1 })).toEqual({ ok: true, n: 3 });
    expect(calls[calls.length - 1]).toMatchObject({
      path: '/api/rules',
      method: 'POST',
      body: { a: 1 },
      headers: { Authorization: 'Bearer ocli_acme', 'Content-Type': 'application/json', 'X-Overgo-View-As': 'pat', 'X-Overgo-View-As-Name': 'Pat%20Acme' },
    });
  });

  it('signs out on a 401 and says so', async () => {
    const { page, w } = boot({ token: 'ocli_old', reply: (c) => (c.path === '/api/workers' ? { status: 401, json: { ok: false } } : {}) });
    page.state.me = { name: 'Pat' };
    await expect(page.api('GET', '/api/workers')).rejects.toThrow('Your token was not accepted. Sign in again.');
    expect(w.localStorage.getItem('overcli-org-token')).toBeNull();
    expect(page.state.me).toBeNull();
  });

  it('asks again once when a proxy answers a read with its own error page', async () => {
    let n = 0;
    const { page } = boot({ reply: (c) => (c.path === '/api/teams' && n++ === 0 ? { status: 502, type: 'text/html', text: '<h1>Bad gateway</h1>' } : { json: [] }) });
    expect(await page.api('GET', '/api/teams')).toEqual([]);
    expect(n).toBe(2);
  });

  it('says the server could not be reached, instead of a JSON error, when a proxy keeps answering', async () => {
    const { page, calls } = boot({ reply: (c) => (c.path.startsWith('/api/admin') ? { status: 503, type: 'text/html; charset=utf-8', text: '<html>' } : {}) });
    await expect(page.api('POST', '/api/admin/rules', { patch: {} })).rejects.toThrow('The server could not be reached (503). Try again in a moment.');
    // A write is never sent twice.
    expect(calls.filter((c) => c.path === '/api/admin/rules')).toHaveLength(1);
    await expect(page.api('GET', '/api/admin/x')).rejects.toThrow('(503)');
    expect(calls.filter((c) => c.path === '/api/admin/x')).toHaveLength(2);
  });
});

describe('a settings section', () => {
  function section(collect: () => unknown, reply?: (c: Call) => Reply) {
    const b = boot({ reply });
    const field = b.page.h('input', { type: 'text', 'aria-label': 'Org name' }) as El;
    const sec = b.page.ruleSection('Acme rules', 'What applies to everyone.', field, collect);
    b.doc.body.appendChild(sec);
    const save = [...sec.querySelectorAll('button')].find((x) => x.textContent === 'Save')!;
    const unsaved = sec.querySelector('.unsaved') as El;
    return { ...b, sec, field, save, unsaved };
  }

  it('keeps Save off until something changes', () => {
    const { save, unsaved, field, w } = section(() => ({}));
    expect(save.disabled).toBe(true);
    expect(unsaved.hidden).toBe(true);
    field.value = 'Acme';
    field.dispatchEvent(new w.Event('input', { bubbles: true }));
    expect(save.disabled).toBe(false);
    expect(unsaved.hidden).toBe(false);
  });

  it('saves what collect() returns, and turns Save off again once it is saved', async () => {
    const { save, field, unsaved, calls, w } = section(() => ({ orgName: 'Acme' }), () => ({ json: { ok: true } }));
    field.dispatchEvent(new w.Event('input', { bubbles: true }));
    save.click();
    await tick(); await tick();
    expect(calls.filter((c) => c.path === '/api/admin/rules').map((c) => c.body)).toEqual([{ patch: { orgName: 'Acme' } }]);
    expect(save.disabled).toBe(true);
    expect(unsaved.hidden).toBe(true);
  });

  it('leaves Save on when the server refuses, and sends nothing when collect() says no', async () => {
    const refused = section(() => ({ orgName: '' }), () => ({ json: { ok: false, error: 'Name it.' } }));
    refused.field.dispatchEvent(new refused.w.Event('input', { bubbles: true }));
    refused.save.click();
    await tick(); await tick();
    expect(refused.save.disabled).toBe(false);
    expect(refused.sec.textContent).toContain('Name it.');

    const nothing = section(() => null);
    nothing.field.dispatchEvent(new nothing.w.Event('input', { bubbles: true }));
    nothing.save.click();
    await tick();
    expect(nothing.calls.some((c) => c.path === '/api/admin/rules')).toBe(false);
  });
});

describe('a process watching a tool', () => {
  it('sets itself up for alarms in one click, the steps going in the brief', async () => {
    const b = boot({
      reply: (c) =>
        c.path === '/api/tools' ? { json: { tools: [{ name: 'acme-alarms' }] } }
        : c.path === '/api/tools/acme-alarms/calls' ? { json: { tools: [{ name: 'describe_alarm' }, { name: 'get_active_alarms' }] } }
        : {},
    });
    const errors: unknown[] = [];
    b.w.addEventListener('error', (e: El) => errors.push(e.error));
    const form = b.page.watchForm({ id: 'p1' }, () => {}, b.page.h('div'));
    b.doc.body.appendChild(form);
    const server = form.querySelector('select[aria-label="Tool"]') as El;
    await until(() => server.querySelector('option[value="acme-alarms"]'), 'the tool list');
    server.value = 'acme-alarms';
    server.dispatchEvent(new b.w.Event('change'));
    const button = await until(() => [...form.querySelectorAll('button')].find((x) => /alarms$/.test(x.textContent ?? '')), 'the alarms button');
    button.click();
    expect(errors).toEqual([]);
    expect((form.querySelector('select[aria-label="What to ask it"]') as El).value).toBe('get_active_alarms');
    expect((form.querySelector('select[aria-label="How often"]') as El).value).toBe('5');
    expect((form.querySelector('textarea[aria-label="Add to each brief"]') as El).value).toMatch(/^An alarm went off\./);
  });
});

describe('the people picker', () => {
  it('turns Save on when someone is removed (#1573), and reads back who is left', async () => {
    const b = boot({ reply: () => ({ json: { ok: true, people: [] } }) });
    const people = [{ name: 'Pat Acme', slackUserId: 'U0ACME001' }, { name: 'Sam Acme', slackUserId: 'U0ACME002' }];
    const picker = b.page.peoplePicker(people, ['U0ACME001', 'U0ACME002'], 'Who can approve');
    const sec = b.page.ruleSection('Approvers', '', picker.node, () => ({ approvers: picker.value() }));
    b.doc.body.appendChild(sec);
    await tick();
    const save = [...sec.querySelectorAll('button')].find((x) => x.textContent === 'Save')!;
    expect(save.disabled).toBe(true);
    expect(sec.textContent).toContain('Pat Acme');
    const remove = sec.querySelector('button[aria-label="Remove Pat Acme"]') as El;
    remove.click();
    // The button is gone from the page before the click reaches the section;
    // the picker says so itself.
    expect(remove.isConnected).toBe(false);
    expect(save.disabled).toBe(false);
    expect(picker.value()).toEqual(['U0ACME002']);
    expect(sec.textContent).not.toContain('Pat Acme');
  });

  it('says nobody is picked when the last one goes', async () => {
    const b = boot();
    const picker = b.page.peoplePicker([{ name: 'Pat Acme', slackUserId: 'U0ACME001' }], ['U0ACME001'], 'Who can approve');
    b.doc.body.appendChild(picker.node);
    await tick();
    (picker.node.querySelector('button[aria-label="Remove Pat Acme"]') as El).click();
    expect(picker.value()).toEqual([]);
    expect(picker.node.textContent).toContain('Nobody yet.');
  });
});

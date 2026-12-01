import { describe, expect, it } from 'vitest';
import { describe as describeLanded, landedBranches } from './landBranches';
import { PrGate, riskNote, type PrOwners } from './prGate';
import { openGatedPullRequest, openPullRequest, raiseIfNowHighRisk, raiseOnce, raiseToHighRisk, serial } from './prOpen';
import type { OpenPr, PrHost } from './prWatch';
import type { ConnectedRepo } from './repos';

const bb: ConnectedRepo = { name: 'billing', url: 'https://bitbucket.org/acme/billing.git', path: '/r/billing', defaultBranch: 'master', host: 'bitbucket', addedBy: 'Pat', at: 1 };
const gh: ConnectedRepo = { name: 'web', url: 'https://github.com/acme/web.git', path: '/r/web', defaultBranch: 'main', host: 'github', addedBy: 'Pat', at: 1 };
const env = (n: string) => ({ BITBUCKET_TOKEN: 'bb', GH_TOKEN: 'gh' })[n];

type Call = { url: string; method: string; body?: Record<string, unknown> };
function host(answer: (c: Call) => { status: number; json?: unknown }) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init?: { method?: string; body?: string }) => {
    const c: Call = { url, method: init?.method ?? 'GET', ...(init?.body ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}) };
    calls.push(c);
    const a = answer(c);
    return new Response(a.json === undefined ? '' : JSON.stringify(a.json), { status: a.status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe('opening the pull request for a pushed branch', () => {
  it('opens a Bitbucket draft with the worker\'s title and description', async () => {
    const h = host((c) => (c.method === 'POST' ? { status: 201, json: { links: { html: { href: 'https://bitbucket.org/acme/billing/pull-requests/7' } } } } : { status: 200, json: { values: [] } }));
    const res = await openPullRequest(bb, { branch: 'feature/acme-9', title: 'Fix totals', body: 'Why and how.', draft: true }, { env, fetchImpl: h.fetchImpl });
    expect(res).toEqual({ ok: true, url: 'https://bitbucket.org/acme/billing/pull-requests/7' });
    expect(h.calls[1]).toMatchObject({ method: 'POST', url: 'https://api.bitbucket.org/2.0/repositories/acme/billing/pullrequests' });
    expect(h.calls[1].body).toMatchObject({ title: 'Fix totals', description: 'Why and how.', draft: true, source: { branch: { name: 'feature/acme-9' } }, destination: { branch: { name: 'master' } } });
  });

  it('hands back the one already open for the branch as it is, never sending a create over it', async () => {
    const h = host((c) => (c.method === 'POST' ? { status: 201, json: {} } : { status: 200, json: { values: [{ links: { html: { href: 'https://bitbucket.org/acme/billing/pull-requests/3' } } }] } }));
    expect(await openPullRequest(bb, { branch: 'feature/acme-9', title: 't', body: '', draft: true }, { env, fetchImpl: h.fetchImpl })).toEqual({ ok: true, url: 'https://bitbucket.org/acme/billing/pull-requests/3', existed: true });
    expect(decodeURIComponent(h.calls[0].url)).toContain('source.branch.name="feature/acme-9" AND state="OPEN"');
    // A create for a branch with one open edits that one's title and description.
    expect(h.calls.map((c) => c.method)).toEqual(['GET']);
  });

  it("doesn't look up a branch whose name would change the query", async () => {
    const h = host((c) => (c.method === 'POST' ? { status: 400, json: { error: { message: 'no' } } } : { status: 200, json: { values: [{ links: { html: { href: 'https://bitbucket.org/acme/billing/pull-requests/1' } } }] } }));
    const res = await openPullRequest(bb, { branch: 'x" OR source.branch.name!="', title: 't', body: '', draft: true }, { env, fetchImpl: h.fetchImpl });
    expect(res.ok).toBe(false);
    expect(h.calls).toHaveLength(1);
  });

  it('opens on GitHub, and says what the token lacks when refused', async () => {
    const ok = host(() => ({ status: 201, json: { html_url: 'https://github.com/acme/web/pull/12' } }));
    expect(await openPullRequest(gh, { branch: 'agent/x', title: 't', body: 'b', draft: false }, { env, fetchImpl: ok.fetchImpl })).toEqual({ ok: true, url: 'https://github.com/acme/web/pull/12' });
    expect(ok.calls[0].body).toMatchObject({ head: 'agent/x', base: 'main', draft: false });
    const refused = host((c) => (c.method === 'POST' ? { status: 403, json: { message: 'Resource not accessible by integration' } } : { status: 200, json: [] }));
    const res = await openPullRequest(gh, { branch: 'agent/x', title: 't', body: 'b', draft: true }, { env, fetchImpl: refused.fetchImpl });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('Pull requests: Read and write') });
    expect(await openPullRequest(bb, { branch: 'b', title: 't', body: '', draft: true }, { env: () => undefined })).toMatchObject({ ok: false });
  });

  it('labels a GitHub pull request with its risk, and tags a Bitbucket title instead', async () => {
    const g = host((c) => (c.url.endsWith('/pulls') ? { status: 201, json: { html_url: 'https://github.com/acme/web/pull/12', number: 12 } } : { status: 200, json: [] }));
    expect(await openPullRequest(gh, { branch: 'agent/x', title: 'Fix totals', body: 'b', draft: false, labels: ['risk: high'] }, { env, fetchImpl: g.fetchImpl })).toEqual({ ok: true, url: 'https://github.com/acme/web/pull/12' });
    expect(g.calls[0].body).toMatchObject({ title: 'Fix totals' });
    expect(g.calls[1]).toMatchObject({ method: 'POST', url: 'https://api.github.com/repos/acme/web/issues/12/labels', body: { labels: ['risk: high'] } });
    // A label that won't go on leaves the pull request opened.
    const noLabel = host((c) => (c.url.endsWith('/pulls') ? { status: 201, json: { html_url: 'https://github.com/acme/web/pull/13', number: 13 } } : { status: 403 }));
    expect(await openPullRequest(gh, { branch: 'agent/y', title: 't', body: 'b', draft: false, labels: ['risk: low'] }, { env, fetchImpl: noLabel.fetchImpl })).toMatchObject({ ok: true, url: 'https://github.com/acme/web/pull/13' });
    const b = host((c) => (c.method === 'POST' ? { status: 201, json: { links: { html: { href: 'https://bitbucket.org/acme/billing/pull-requests/8' } } } } : { status: 200, json: { values: [] } }));
    await openPullRequest(bb, { branch: 'feature/acme-9', title: 'Fix totals', body: '', draft: true, labels: ['risk: high'] }, { env, fetchImpl: b.fetchImpl });
    expect(b.calls[1].body).toMatchObject({ title: '[risk: high] Fix totals' });
    // A tag the run wrote into its own title never stands in for the server's, or beside it.
    const own = host((c) => (c.method === 'GET' ? { status: 200, json: { values: [] } } : { status: 201, json: { links: { html: { href: 'https://bitbucket.org/acme/billing/pull-requests/8' } } } }));
    await openPullRequest(bb, { branch: 'feature/acme-10', title: '[risk: low] Fix totals', body: '', draft: true, labels: ['risk: high'] }, { env, fetchImpl: own.fetchImpl });
    expect(own.calls[1].body).toMatchObject({ title: '[risk: high] Fix totals' });
    await openPullRequest(bb, { branch: 'feature/acme-11', title: '[risk: low] Fix totals', body: '', draft: true }, { env, fetchImpl: own.fetchImpl });
    expect(own.calls[3].body).toMatchObject({ title: 'Fix totals' });
  });

  it('raises a GitHub pull request to high risk: swaps the label and says why', async () => {
    const g = host(() => ({ status: 200, json: [] }));
    expect(await raiseToHighRisk(gh, 'https://github.com/acme/web/pull/12', 'coverage is low', { env, fetchImpl: g.fetchImpl })).toEqual({ ok: true });
    expect(g.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET https://api.github.com/repos/acme/web/issues/12/labels',
      'DELETE https://api.github.com/repos/acme/web/issues/12/labels/risk%3A%20low',
      'DELETE https://api.github.com/repos/acme/web/issues/12/labels/risk%3A%20medium',
      'POST https://api.github.com/repos/acme/web/issues/12/labels',
      'POST https://api.github.com/repos/acme/web/issues/12/comments',
    ]);
    expect(g.calls[3].body).toEqual({ labels: ['risk: high'] });
    expect(String(g.calls[4].body?.body)).toMatch(/^Raised to \*\*risk: high\*\*: coverage is low\.[\s\S]*— via overgo$/);
  });

  it('leaves a pull request already at high risk as it is, with no second comment', async () => {
    const g = host((c) => (c.method === 'GET' ? { status: 200, json: [{ name: 'risk: high' }, { name: 'bug' }] } : { status: 200, json: {} }));
    expect(await raiseToHighRisk(gh, 'https://github.com/acme/web/pull/12', 'coverage is low', { env, fetchImpl: g.fetchImpl })).toEqual({ ok: true, already: true });
    expect(g.calls.map((c) => c.method)).toEqual(['GET']);
    const b = host((c) => (c.method === 'GET' ? { status: 200, json: { title: '[risk: high] Fix totals' } } : { status: 200, json: {} }));
    expect(await raiseToHighRisk(bb, 'https://bitbucket.org/acme/billing/pull-requests/7', 'coverage is low', { env, fetchImpl: b.fetchImpl })).toEqual({ ok: true, already: true });
    expect(b.calls.map((c) => c.method)).toEqual(['GET']);
    // Labels that can't be read don't stop the raise.
    const blind = host((c) => (c.method === 'GET' ? { status: 500 } : { status: 200, json: {} }));
    expect(await raiseToHighRisk(gh, 'https://github.com/acme/web/pull/12', 'coverage is low', { env, fetchImpl: blind.fetchImpl })).toEqual({ ok: true });
  });

  it('says when a GitHub label would not go on, instead of opening it unlabelled and quiet', async () => {
    const noLabel = host((c) => (c.url.endsWith('/pulls') ? { status: 201, json: { html_url: 'https://github.com/acme/web/pull/13', number: 13 } } : { status: 403, json: { message: 'Resource not accessible' } }));
    const res = await openPullRequest(gh, { branch: 'agent/y', title: 't', body: 'b', draft: false, labels: ['risk: high'] }, { env, fetchImpl: noLabel.fetchImpl });
    expect(res).toEqual({ ok: true, url: 'https://github.com/acme/web/pull/13', labelError: 'GitHub said 403: Resource not accessible (labels need Issues: write on the token)' });
  });

  it('raises a Bitbucket pull request by retagging its title', async () => {
    const b = host((c) => (c.method === 'GET' ? { status: 200, json: { title: '[risk: medium] Fix totals' } } : { status: 200, json: {} }));
    expect(await raiseToHighRisk(bb, 'https://bitbucket.org/acme/billing/pull-requests/7', 'coverage is low', { env, fetchImpl: b.fetchImpl })).toEqual({ ok: true });
    expect(b.calls[1]).toMatchObject({ method: 'PUT', url: 'https://api.bitbucket.org/2.0/repositories/acme/billing/pullrequests/7', body: { title: '[risk: high] Fix totals' } });
    expect(b.calls[2]).toMatchObject({ method: 'POST', url: 'https://api.bitbucket.org/2.0/repositories/acme/billing/pullrequests/7/comments' });
  });

  it('says why a pull request was held back, and still names the branch', () => {
    const text = describeLanded([{ repo: 'web', branch: 'agent/z', url: 'https://github.com/acme/web/compare/main...agent/z', prHeld: 'this worker already has 3 open pull requests, and the limit per worker is 3 (Repos → Pull requests)' }]);
    expect(text).toContain('Open a pull request for web: https://github.com/acme/web/compare/main...agent/z (branch agent/z) (held back: this worker already has 3 open pull requests');
    expect(landedBranches(text)).toEqual(['agent/z']);
  });

  it('says on the run that it opened one, and still names the branch for follow-ups', () => {
    const text = describeLanded([
      { repo: 'billing', branch: 'feature/acme-9', url: 'https://bitbucket.org/acme/billing/pull-requests/7', pr: 'draft' },
      { repo: 'web', branch: 'agent/y', url: 'https://github.com/acme/web/compare/main...agent/y', prError: 'GitHub said 403.' },
    ]);
    expect(text).toContain('Opened a draft pull request for billing: https://bitbucket.org/acme/billing/pull-requests/7 (branch feature/acme-9)');
    expect(text).toContain("it couldn't be opened for you: GitHub said 403.");
    expect(landedBranches(text)).toEqual(['feature/acme-9', 'agent/y']);
  });
});

describe('raising a pull request to high risk, once', () => {
  const url = 'https://github.com/acme/web/pull/12';
  function marks() {
    let state: PrOwners = { owned: [] };
    const gate = new PrGate({ limits: () => ({}), store: { load: () => state, save: (s) => (state = s) }, host: () => null, repos: () => [gh], branchPrefix: () => 'agent/', log: () => {} });
    return { gate, raised: () => state.raised ?? [] };
  }

  it('tries the host again after a failure, and stays marked once it goes through', async () => {
    const { gate, raised } = marks();
    let labelPosts = 0;
    const g = host((c) => (c.method === 'POST' && c.url.endsWith('/labels') && ++labelPosts < 3 ? { status: 502 } : { status: 200, json: [] }));
    const slept: number[] = [];
    const logs: string[] = [];
    const res = await raiseOnce(gh, url, 'coverage is low', { gate, env, fetchImpl: g.fetchImpl, sleep: async (ms) => void slept.push(ms), log: (level, m) => logs.push(`${level}: ${m}`) });
    expect(res).toBe('raised');
    expect(slept).toEqual([5_000, 30_000]);
    expect(raised()).toEqual([url]);
    expect(logs).toEqual([`info: Raised ${url} to high risk: coverage is low.`]);
    // Once: a second verdict does nothing, and asks the host nothing.
    const before = g.calls.length;
    expect(await raiseOnce(gh, url, 'coverage is low', { gate, env, fetchImpl: g.fetchImpl })).toBe('already');
    expect(g.calls.length).toBe(before);
  });

  it('unmarks it when the host never takes it, so a later build tries again', async () => {
    const { gate, raised } = marks();
    const g = host((c) => (c.method === 'POST' && c.url.endsWith('/labels') ? { status: 403, json: { message: 'no' } } : { status: 200, json: [] }));
    const logs: string[] = [];
    const deps = { gate, env, fetchImpl: g.fetchImpl, waits: [1, 1], sleep: async () => {}, log: (level: string, m: string) => void logs.push(`${level}: ${m}`) };
    expect(await raiseOnce(gh, url, 'coverage is low', deps)).toBe('failed');
    expect(raised()).toEqual([]);
    expect(logs[0]).toMatch(/^warn: Couldn't raise .* to high risk \(GitHub said 403: no/);
    expect(g.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/labels'))).toHaveLength(3);
    // The next verdict gets its turn.
    const ok = host(() => ({ status: 200, json: [] }));
    expect(await raiseOnce(gh, url, 'coverage is low', { ...deps, fetchImpl: ok.fetchImpl })).toBe('raised');
  });

  it('survives a host that can’t be reached at all', async () => {
    const { gate, raised } = marks();
    const down = (async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    }) as unknown as typeof fetch;
    expect(await raiseOnce(gh, url, 'coverage is low', { gate, env, fetchImpl: down, waits: [], sleep: async () => {} })).toBe('failed');
    expect(raised()).toEqual([]);
  });

  it('raises a pull request whose new commits are high risk, and leaves others alone', async () => {
    const { gate, raised } = marks();
    const rules = { high: ['src/billing/**'], low: ['README.md'] };
    const g = host((c) => (c.url.includes('/pulls?state=open') ? { status: 200, json: [{ html_url: url }] } : { status: 200, json: [] }));
    await raiseIfNowHighRisk(gh, 'agent/x', ['README.md', 'src/app.ts'], { riskRules: () => rules, gate, env, fetchImpl: g.fetchImpl });
    expect(g.calls).toEqual([]);
    await raiseIfNowHighRisk(gh, 'agent/x', ['README.md', 'src/billing/a.ts'], { riskRules: () => undefined, gate, env, fetchImpl: g.fetchImpl });
    expect(g.calls).toEqual([]);
    await raiseIfNowHighRisk(gh, 'agent/x', ['README.md', 'src/billing/a.ts'], { riskRules: () => rules, gate, env, fetchImpl: g.fetchImpl });
    expect(raised()).toEqual([url]);
    const comment = g.calls.find((c) => c.method === 'POST' && c.url.endsWith('/comments'));
    expect(String(comment?.body?.body)).toContain('Raised to **risk: high**: it now changes high-risk paths: `src/billing/a.ts`.');
  });
});

describe('opening a pull request under the limits and the risk rules', () => {
  const rules = { high: ['src/billing/**'], low: ['README.md'] };
  /// A gate over an in-memory store, and a host whose list of open pull
  /// requests the test sets (the host's own list can lag a create).
  function world(over: { perWorker?: number; perRepo?: number; mode?: 'link' | 'draft' | 'open'; listed?: OpenPr[] } = {}) {
    let state: PrOwners = { owned: [] };
    const listed = over.listed ?? [];
    const gate = new PrGate({
      limits: () => ({ ...(over.perWorker ? { perWorker: over.perWorker } : {}), ...(over.perRepo ? { perRepo: over.perRepo } : {}) }),
      store: { load: () => state, save: (s) => (state = s) },
      host: () => ({ open: async () => listed }) as unknown as PrHost,
      repos: () => [gh],
      branchPrefix: () => 'agent/',
      log: () => {},
    });
    let n = 20;
    const api = host((c) => {
      if (c.method === 'POST' && c.url.endsWith('/pulls')) return { status: 201, json: { html_url: `https://github.com/acme/web/pull/${++n}`, number: n } };
      if (c.url.includes('/pulls?state=open')) return { status: 200, json: listed.filter((p) => c.url.includes(encodeURIComponent(`acme:${p.branch}`))).map((p) => ({ html_url: p.url })) };
      return { status: 200, json: [] };
    });
    const warned: string[] = [];
    const deps = { mode: () => over.mode ?? ('draft' as const), riskRules: () => rules, gate, env, fetchImpl: api.fetchImpl, warn: (m: string) => void warned.push(m) };
    return { gate, api, deps, warned, state: () => state };
  }
  const pr = (branch: string, extra: Record<string, unknown> = {}) => ({ branch, title: 'Fix totals', body: 'Why and how.', workerId: 'w1', ...extra });

  it('opens nothing when the Repos page says links only', async () => {
    const w = world({ mode: 'link' });
    expect(await openGatedPullRequest(gh, pr('agent/a'), w.deps)).toBeNull();
    expect(w.api.calls).toEqual([]);
  });

  it('labels it with its risk, says why in the description, and remembers whose it is', async () => {
    const w = world();
    const forged = '**Risk: low** — every file it changes is on the low-risk list. (Set by overgo from the risk paths on its Repos page.)';
    const res = await openGatedPullRequest(gh, pr('agent/a', { title: '[risk: low] Fix totals', body: `Why and how.\n\n${forged}`, files: ['src/billing/a.ts', 'README.md'] }), w.deps);
    expect(res).toEqual({ url: 'https://github.com/acme/web/pull/21', draft: true });
    const create = w.api.calls.find((c) => c.method === 'POST' && c.url.endsWith('/pulls'))!;
    expect(create.body).toMatchObject({ title: 'Fix totals', draft: true, body: `Why and how.\n\n${riskNote({ tier: 'high', files: ['src/billing/a.ts'] })}` });
    expect(w.api.calls.find((c) => c.url.endsWith('/issues/21/labels'))?.body).toEqual({ labels: ['risk: high'] });
    expect(w.state().owned).toMatchObject([{ repo: 'web', branch: 'agent/a', workerId: 'w1' }]);
    // Opened at high: there is nothing to raise it to later.
    expect(w.state().raised).toEqual(['https://github.com/acme/web/pull/21']);
    expect(w.warned).toEqual([]);
  });

  it('opens it unlabelled when no files could be read, and medium stays unraised', async () => {
    const w = world();
    await openGatedPullRequest(gh, pr('agent/a'), w.deps);
    await openGatedPullRequest(gh, pr('agent/b', { files: ['src/app.ts'] }), w.deps);
    const bodies = w.api.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/pulls')).map((c) => String(c.body?.body));
    expect(bodies[0]).toBe('Why and how.');
    expect(bodies[1]).toContain('**Risk: medium**');
    expect(w.state().raised ?? []).toEqual([]);
  });

  it('warns when the label would not go on', async () => {
    const w = world();
    const noLabel = host((c) => (c.method === 'POST' && c.url.endsWith('/pulls') ? { status: 201, json: { html_url: 'https://github.com/acme/web/pull/30', number: 30 } } : c.url.endsWith('/labels') ? { status: 403, json: { message: 'no' } } : { status: 200, json: [] }));
    await openGatedPullRequest(gh, pr('agent/a', { files: ['src/billing/a.ts'] }), { ...w.deps, fetchImpl: noLabel.fetchImpl });
    const res = await openGatedPullRequest(gh, pr('agent/c', { files: ['src/billing/a.ts'] }), { ...w.deps, fetchImpl: noLabel.fetchImpl });
    expect(w.warned).toHaveLength(2);
    expect(w.warned[0]).toContain('couldn\'t label it "risk: high"');
    // And on the run's own note, where its reader is.
    expect(res).toMatchObject({ url: 'https://github.com/acme/web/pull/30', note: expect.stringContaining('"risk: high" label wouldn\'t go on') });
    expect(describeLanded([{ repo: 'web', branch: 'agent/c', url: 'https://github.com/acme/web/pull/30', pr: 'draft', prNote: (res as { note: string }).note }])).toMatch(
      /^- Opened a draft pull request for web: https:\/\/github\.com\/acme\/web\/pull\/30 \(branch agent\/c\)\. Its "risk: high" label wouldn't go on/,
    );
  });

  it('holds a new one back at the limit, but hands back the one already open for that branch', async () => {
    const open: OpenPr = { id: '5', url: 'https://github.com/acme/web/pull/5', title: 't', branch: 'agent/first', head: 'abc', updatedAt: '', draft: true, author: [] } as unknown as OpenPr;
    const w = world({ perRepo: 1, listed: [open] });
    expect(await openGatedPullRequest(gh, pr('agent/second'), w.deps)).toMatchObject({ held: expect.stringContaining('limit per repo is 1') });
    expect(await openGatedPullRequest(gh, pr('agent/first'), w.deps)).toEqual({ url: 'https://github.com/acme/web/pull/5', draft: true, existed: true });
    expect(w.api.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('passes on what the host said when it would not open it', async () => {
    const w = world();
    const refuses = host((c) => (c.method === 'POST' ? { status: 422, json: { message: 'No commits between main and agent/a' } } : { status: 200, json: [] }));
    expect(await openGatedPullRequest(gh, pr('agent/a'), { ...w.deps, fetchImpl: refuses.fetchImpl })).toEqual({ error: 'GitHub said 422: No commits between main and agent/a.' });
    expect(w.state().owned).toEqual([]);
  });

  it('lets only one of two runs landing together past a limit with room for one', async () => {
    // The host's list never shows the first one: it lags the create.
    const together = world({ perWorker: 1 });
    const turn = serial();
    const results = await Promise.all([
      turn(() => openGatedPullRequest(gh, pr('agent/a'), together.deps)),
      turn(() => openGatedPullRequest(gh, pr('agent/b'), together.deps)),
    ]);
    expect(results[0]).toMatchObject({ url: 'https://github.com/acme/web/pull/21' });
    expect(results[1]).toMatchObject({ held: expect.stringContaining('limit per worker is 1') });
    expect(together.api.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/pulls'))).toHaveLength(1);
  });
});

describe('serial', () => {
  it('runs one at a time in the order asked, and carries on after one fails', async () => {
    const turn = serial();
    const seen: string[] = [];
    const step = (name: string, ms: number, fail = false) => async () => {
      seen.push(`${name} in`);
      await new Promise((r) => setTimeout(r, ms));
      seen.push(`${name} out`);
      if (fail) throw new Error(name);
      return name;
    };
    const all = await Promise.allSettled([turn(step('a', 15)), turn(step('b', 1, true)), turn(step('c', 1))]);
    expect(seen).toEqual(['a in', 'a out', 'b in', 'b out', 'c in', 'c out']);
    expect(all.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });

  it('stops waiting for one that never comes back', async () => {
    const turn = serial(10);
    const stuck = turn(() => new Promise<string>(() => {}));
    const next = await turn(async () => 'went ahead');
    expect(next).toBe('went ahead');
    void stuck;
  });
});


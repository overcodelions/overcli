import { describe, expect, it } from 'vitest';
import { describe as describeLanded, landedBranches } from './landBranches';
import { openPullRequest, raiseToHighRisk } from './prOpen';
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
    expect(await openPullRequest(gh, { branch: 'agent/y', title: 't', body: 'b', draft: false, labels: ['risk: low'] }, { env, fetchImpl: noLabel.fetchImpl })).toEqual({ ok: true, url: 'https://github.com/acme/web/pull/13' });
    const b = host((c) => (c.method === 'POST' ? { status: 201, json: { links: { html: { href: 'https://bitbucket.org/acme/billing/pull-requests/8' } } } } : { status: 200, json: { values: [] } }));
    await openPullRequest(bb, { branch: 'feature/acme-9', title: 'Fix totals', body: '', draft: true, labels: ['risk: high'] }, { env, fetchImpl: b.fetchImpl });
    expect(b.calls[1].body).toMatchObject({ title: '[risk: high] Fix totals' });
  });

  it('raises a GitHub pull request to high risk: swaps the label and says why', async () => {
    const g = host(() => ({ status: 200, json: [] }));
    expect(await raiseToHighRisk(gh, 'https://github.com/acme/web/pull/12', 'coverage is low', { env, fetchImpl: g.fetchImpl })).toEqual({ ok: true });
    expect(g.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'DELETE https://api.github.com/repos/acme/web/issues/12/labels/risk%3A%20low',
      'DELETE https://api.github.com/repos/acme/web/issues/12/labels/risk%3A%20medium',
      'POST https://api.github.com/repos/acme/web/issues/12/labels',
      'POST https://api.github.com/repos/acme/web/issues/12/comments',
    ]);
    expect(g.calls[2].body).toEqual({ labels: ['risk: high'] });
    expect(String(g.calls[3].body?.body)).toMatch(/^Raised to \*\*risk: high\*\*: coverage is low\.[\s\S]*— via overgo$/);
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

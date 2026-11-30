import { describe, expect, it } from 'vitest';
import { isReadOnlyMcpTool } from '../../shared/flows/mcpTools';
import { editPullRequest, prNumberOf } from './prEdit';
import type { ConnectedRepo } from './repos';

const bb: ConnectedRepo = { name: 'billing', url: 'https://bitbucket.org/acme/billing.git', path: '/data/repos/billing', defaultBranch: 'main', host: 'bitbucket', addedBy: 'Pat', at: 1 };
const gh: ConnectedRepo = { name: 'web', url: 'https://github.com/acme/web.git', path: '/data/repos/web', defaultBranch: 'main', host: 'github', addedBy: 'Pat', at: 1 };
const env = (n: string) => ({ BITBUCKET_TOKEN: 'bb-token', GH_TOKEN: 'gh-token' } as Record<string, string>)[n];
const pushed = (_repo: ConnectedRepo, branch: string) => branch.startsWith('agent/');

type Sent = { url: string; method: string; body?: any };
const fakeFetch = (route: (url: string, method: string) => unknown, sent: Sent[]) =>
  (async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    sent.push({ url, method, ...(init?.body ? { body: JSON.parse(init.body) } : {}) });
    const body = route(url, method);
    if (typeof body === 'number') return new Response(JSON.stringify({ error: { message: 'no' } }), { status: body });
    if (body === undefined) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(body));
  }) as unknown as typeof fetch;

const bbPr = (over: Record<string, unknown> = {}) => ({
  id: 12,
  state: 'OPEN',
  title: 'BILL-7: Totals',
  description: 'Old words',
  source: { branch: { name: 'agent/BILL-7-totals' }, repository: { full_name: 'acme/billing' } },
  destination: { branch: { name: 'main' } },
  reviewers: [{ uuid: '{r1}', display_name: 'Pat' }],
  links: { html: { href: 'https://bitbucket.org/acme/billing/pull-requests/12' } },
  ...over,
});

describe('prNumberOf', () => {
  it('reads a number, #n, or a link; null for anything else', () => {
    expect(prNumberOf(12)).toBe(12);
    expect(prNumberOf('#12')).toBe(12);
    expect(prNumberOf('https://bitbucket.org/acme/billing/pull-requests/12/overview')).toBe(12);
    expect(prNumberOf('https://github.com/acme/web/pull/7')).toBe(7);
    expect(prNumberOf(undefined)).toBeUndefined();
    expect(prNumberOf('twelve')).toBeNull();
    expect(prNumberOf(-1)).toBeNull();
  });
});

describe('editPullRequest', () => {
  it('is a write to the approval rules, not a read', () => {
    expect(isReadOnlyMcpTool('mcp__overgo__update_pull_request')).toBe(false);
    expect(isReadOnlyMcpTool('mcp__overgo__build_status')).toBe(true);
  });

  it('puts a Bitbucket pull request back whole, with the new description, by its number', async () => {
    const sent: Sent[] = [];
    const res = await editPullRequest([bb], { pr: '#12', description: 'What the branch does now.' }, { env, pushed, fetchImpl: fakeFetch((u, m) => (m === 'GET' ? bbPr() : {}), sent) });
    expect(res).toEqual({ ok: true, text: 'Updated the description of pull request #12 in billing (branch agent/BILL-7-totals): https://bitbucket.org/acme/billing/pull-requests/12' });
    const put = sent.find((s) => s.method === 'PUT')!;
    expect(put.url).toBe('https://api.bitbucket.org/2.0/repositories/acme/billing/pullrequests/12');
    expect(put.body).toEqual({ title: 'BILL-7: Totals', description: 'What the branch does now.', destination: { branch: { name: 'main' } }, reviewers: [{ uuid: '{r1}' }] });
  });

  it('finds a Bitbucket pull request by its branch', async () => {
    const sent: Sent[] = [];
    const route = (u: string, m: string) => (u.includes('?q=') ? { values: [{ id: 12 }] } : m === 'GET' ? bbPr() : {});
    const res = await editPullRequest([bb], { branch: 'agent/BILL-7-totals', title: 'BILL-7: Invoice totals' }, { env, pushed, fetchImpl: fakeFetch(route, sent) });
    expect(res.ok).toBe(true);
    expect(sent.find((s) => s.method === 'PUT')!.body).toMatchObject({ title: 'BILL-7: Invoice totals', description: 'Old words' });
  });

  it('refuses a branch the server did not push, a closed one and a fork’s, before writing', async () => {
    for (const [over, says] of [
      [{ source: { branch: { name: 'pat/hotfix' }, repository: { full_name: 'acme/billing' } } }, "pat/hotfix isn't one this server pushed"],
      [{ state: 'MERGED' }, "isn't open"],
      [{ source: { branch: { name: 'agent/BILL-7-totals' }, repository: { full_name: 'someone/billing' } } }, 'another repository'],
    ] as const) {
      const sent: Sent[] = [];
      const res = await editPullRequest([bb], { pr: 12, title: 'New' }, { env, pushed, fetchImpl: fakeFetch((_u, m) => (m === 'GET' ? bbPr(over) : {}), sent) });
      expect(res).toMatchObject({ ok: false, error: expect.stringContaining(says) });
      expect(sent.some((s) => s.method !== 'GET')).toBe(false);
    }
  });

  it('patches a GitHub pull request with only what changed', async () => {
    const sent: Sent[] = [];
    const ghPr = { number: 7, state: 'open', html_url: 'https://github.com/acme/web/pull/7', head: { ref: 'agent/WEB-3-nav', repo: { full_name: 'acme/web' } } };
    const res = await editPullRequest([gh], { pr: 7, title: 'WEB-3: Nav' }, { env, pushed, fetchImpl: fakeFetch((_u, m) => (m === 'GET' ? ghPr : {}), sent) });
    expect(res.ok).toBe(true);
    const patch = sent.find((s) => s.method === 'PATCH')!;
    expect(patch.url).toBe('https://api.github.com/repos/acme/web/pulls/7');
    expect(patch.body).toEqual({ title: 'WEB-3: Nav' });
  });

  it('says what is missing, and refuses a repo out of reach', async () => {
    const sent: Sent[] = [];
    const deps = { env, pushed, fetchImpl: fakeFetch(() => ({}), sent) };
    expect(await editPullRequest([bb], { pr: 12 }, deps)).toMatchObject({ ok: false, error: expect.stringContaining('Say what to change') });
    expect(await editPullRequest([bb], { title: 'x' }, deps)).toMatchObject({ ok: false, error: expect.stringContaining('Say which pull request') });
    expect(await editPullRequest([bb], { pr: 'abc', title: 'x' }, deps)).toMatchObject({ ok: false });
    expect(await editPullRequest([bb], { repo: 'web', pr: 1, title: 'x' }, deps)).toMatchObject({ ok: false, error: expect.stringContaining('It can reach: billing') });
    expect(sent).toEqual([]);
  });

  it('names the scope the token needs when the host refuses the write', async () => {
    const sent: Sent[] = [];
    const res = await editPullRequest([bb], { pr: 12, title: 'New' }, { env, pushed, fetchImpl: fakeFetch((_u, m) => (m === 'GET' ? bbPr() : 403), sent) });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('Pull requests: Write') });
  });
});

describe('editPullRequest, the less usual answers', () => {
  const ghPr = { number: 7, state: 'open', html_url: 'https://github.com/acme/web/pull/7', head: { ref: 'agent/WEB-3-nav', repo: { full_name: 'acme/web' } } };

  it('finds a GitHub pull request by its branch, in this repo', async () => {
    const sent: Sent[] = [];
    const route = (u: string, m: string) => (u.includes('?state=open&head=') ? [ghPr] : m === 'PATCH' ? {} : undefined);
    const res = await editPullRequest([gh], { branch: 'agent/WEB-3-nav', description: 'Now with a menu.' }, { env, pushed, fetchImpl: fakeFetch(route, sent) });
    expect(res).toMatchObject({ ok: true, text: expect.stringContaining('#7') });
    expect(sent[0].url).toBe('https://api.github.com/repos/acme/web/pulls?state=open&head=acme%3Aagent%2FWEB-3-nav');
    expect(sent.find((s) => s.method === 'PATCH')!.body).toEqual({ body: 'Now with a menu.' });
  });

  it('says there is no open pull request from a branch, on either host', async () => {
    for (const [repo, route] of [
      [gh, () => []],
      [bb, () => ({ values: [] })],
    ] as const) {
      const res = await editPullRequest([repo], { branch: 'agent/none', title: 'x' }, { env, pushed, fetchImpl: fakeFetch(route, []) });
      expect(res).toMatchObject({ ok: false, error: expect.stringContaining("There's no open pull request from agent/none") });
    }
  });

  it('says when the host won’t give the pull request, or won’t take the change', async () => {
    expect(await editPullRequest([bb], { pr: 12, title: 'x' }, { env, pushed, fetchImpl: fakeFetch(() => 500, []) })).toMatchObject({ ok: false, error: expect.stringContaining("Bitbucket wouldn't give pull request #12 (500)") });
    expect(await editPullRequest([gh], { pr: 7, title: 'x' }, { env, pushed, fetchImpl: fakeFetch(() => 404, []) })).toMatchObject({ ok: false, error: expect.stringContaining("GitHub wouldn't give pull request #7 (404)") });
    const rejected = await editPullRequest([gh], { pr: 7, title: 'x' }, { env, pushed, fetchImpl: fakeFetch((_u, m) => (m === 'GET' ? ghPr : 422), []) });
    expect(rejected).toMatchObject({ ok: false, error: expect.stringContaining('GitHub said 422') });
  });

  it('refuses what it can’t send, before asking the host anything', async () => {
    const sent: Sent[] = [];
    const deps = { env, pushed, fetchImpl: fakeFetch(() => ({}), sent) };
    expect(await editPullRequest([bb], { pr: 12, title: '   ' }, deps)).toMatchObject({ ok: false, error: expect.stringContaining('Say what to change') });
    expect(await editPullRequest([bb], { pr: 12, title: '   ', description: 'x' }, deps)).toMatchObject({ ok: false, error: expect.stringContaining('title can’t be empty') });
    expect(await editPullRequest([bb], { pr: 12, description: 'x'.repeat(40_000) }, deps)).toMatchObject({ ok: false, error: expect.stringContaining('Keep the description under') });
    expect(await editPullRequest([bb], { branch: 'agent/"x', title: 'x' }, deps)).toMatchObject({ ok: false, error: expect.stringContaining("isn't a branch name that can be looked up") });
    expect(await editPullRequest([bb], { pr: 12, title: 'x' }, { ...deps, env: () => undefined })).toMatchObject({ ok: false, error: expect.stringContaining('no token') });
    const lab = { ...bb, name: 'docs', url: 'https://git.acme.example/acme/docs.git', host: 'other' } as ConnectedRepo;
    expect(await editPullRequest([lab], { pr: 1, title: 'x' }, deps)).toMatchObject({ ok: false, error: expect.stringContaining('Only Bitbucket and GitHub') });
    expect(sent).toEqual([]);
  });

  it('sends a Bitbucket pull request with no reviewers or destination back without inventing them', async () => {
    const sent: Sent[] = [];
    const bare = bbPr({ reviewers: undefined, destination: undefined });
    await editPullRequest([bb], { pr: 12, title: 'New' }, { env, pushed, fetchImpl: fakeFetch((_u, m) => (m === 'GET' ? bare : {}), sent) });
    expect(sent.find((s) => s.method === 'PUT')!.body).toEqual({ title: 'New', description: 'Old words', reviewers: [] });
  });
});

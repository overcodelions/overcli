import { describe, expect, it } from 'vitest';
import { CiWatcher, FIX_ASK_MS, keeperOf, FIX_WAIT_MS, NO_CI_MS, UNREACHABLE_CHECKS, continueBranchOf, lineSplitter, readVerdict, type CiDeps, type CiState, type CiWatch } from './ciWatch';
import type { ConnectedRepo } from './repos';

const bb: ConnectedRepo = { name: 'billing', url: 'https://bitbucket.org/acme/billing.git', path: '/data/repos/billing', defaultBranch: 'main', host: 'bitbucket', addedBy: 'Pat', at: 1 };
const gh: ConnectedRepo = { name: 'web', url: 'https://github.com/acme/web.git', path: '/data/repos/web', defaultBranch: 'main', host: 'github', addedBy: 'Pat', at: 1 };
const SHA = 'abc1234def5678';

type Route = (url: string, headers: Record<string, string>) => unknown;
const fakeFetch = (route: Route) =>
  (async (url: string, init?: { headers?: Record<string, string> }) => {
    const body = route(url, init?.headers ?? {});
    if (body === undefined) return new Response('nope', { status: 404 });
    return typeof body === 'string' ? new Response(body) : new Response(JSON.stringify(body));
  }) as unknown as typeof fetch;

/// Bitbucket answering with these statuses, and a failed pipeline step whose
/// test report and log say what broke.
const bitbucket = (states: string[], seen: Array<Record<string, string>> = []) =>
  fakeFetch((url, headers) => {
    seen.push(headers);
    if (url.includes('/statuses')) return { values: states.map((s, i) => ({ state: s, name: `build ${i}`, url: `https://ci.example/${i}` })) };
    if (url.includes('/pipelines/?sort')) return { values: [{ uuid: '{p1}', target: { commit: { hash: `${SHA}0000` } } }] };
    if (url.endsWith('/steps/')) return { values: [{ uuid: '{s1}', name: 'Test', state: { result: { name: 'FAILED' } } }] };
    if (url.includes('/test_cases')) return { values: [{ fully_qualified_name: 'acme.PageTranslationTest.crossTenant', status: 'FAILED' }] };
    if (url.endsWith('/log')) return 'compiling...\nexpected 404 but was 500\nBUILD FAILED';
    return undefined;
  });

function harness(opts: { fetchImpl: typeof fetch; rounds?: number; env?: Record<string, string>; tail?: CiDeps['tail']; settled?: CiDeps['settled']; keeper?: CiDeps['keeper'] }) {
  let state: CiState = { watches: [] };
  const saves: number[] = [];
  let onAsk: (() => void) | undefined;
  let now = 1_000_000;
  const asked: Array<{ title: string; prompt: string; flowId: string }> = [];
  const told: string[] = [];
  const attached: string[] = [];
  const env: Record<string, string> = opts.env ?? { BITBUCKET_TOKEN: 'bb-token', GH_TOKEN: 'gh-token' };
  const ci = new CiWatcher({
    store: {
      load: () => structuredClone(state),
      save: (v) => {
        saves.push(1);
        state = structuredClone(v);
      },
    },
    repo: (name) => [bb, gh].find((r) => r.name === name),
    env: (n) => env[n],
    fetchImpl: opts.fetchImpl,
    rounds: () => opts.rounds ?? 3,
    followUp: async (a) => {
      asked.push(a);
      onAsk?.();
      return { ok: true };
    },
    ...(opts.tail ? { tail: opts.tail } : {}),
    ...(opts.settled ? { settled: opts.settled } : {}),
    ...(opts.keeper ? { keeper: opts.keeper } : {}),
    tell: async (_w, text) => {
      told.push(text);
      return true;
    },
    attach: (_run, _name, body) => attached.push(body),
    log: () => {},
    now: () => now,
  });
  const watch = (repo = 'billing', sha = SHA, prUrl?: string) => ci.watch({ runId: 'run-1', workerId: 'triage', workerName: 'Triage', flowId: 'solve-ticket', title: 'ACME-9: fix translations', repo, branch: 'feature/acme-9', sha, ...(prUrl ? { prUrl } : {}) })!;
  return { ci, watch, asked, told, attached, saves, all: () => state.watches, advance: (ms: number) => (now += ms), onAsk: (f: () => void) => (onAsk = f) };
}

describe('reading CI', () => {
  it('reads Bitbucket statuses with a bearer token, or basic with an app password', async () => {
    const seen: Array<Record<string, string>> = [];
    expect(await readVerdict(bb, SHA, { env: (n) => ({ BITBUCKET_TOKEN: 't' })[n], fetchImpl: bitbucket(['SUCCESSFUL', 'INPROGRESS'], seen) })).toMatchObject({ state: 'pending' });
    expect(seen[0].Authorization).toBe('Bearer t');
    await readVerdict(bb, SHA, { env: (n) => ({ BITBUCKET_TOKEN: 't', BITBUCKET_USER: 'pat' })[n], fetchImpl: bitbucket(['FAILED'], seen) });
    expect(seen[1].Authorization).toBe(`Basic ${Buffer.from('pat:t').toString('base64')}`);
    expect((await readVerdict(bb, SHA, { env: () => undefined, fetchImpl: bitbucket(['FAILED']) })).state).toBe('none');
  });

  it('reads GitHub check runs and commit statuses together', async () => {
    const f = fakeFetch((url) => {
      if (url.includes('/check-runs')) return { check_runs: [{ name: 'unit', status: 'completed', conclusion: 'success' }, { name: 'lint', status: 'completed', conclusion: 'skipped' }] };
      if (url.endsWith('/status')) return { statuses: [{ context: 'jenkins', state: 'failure', target_url: 'https://ci.example/9' }] };
      return undefined;
    });
    const v = await readVerdict(gh, SHA, { env: (n) => ({ GH_TOKEN: 'g' })[n], fetchImpl: f });
    expect(v.state).toBe('failed');
    expect(v.checks.map((c) => `${c.name}:${c.state}`)).toEqual(['unit:passed', 'jenkins:failed']);
  });
});

describe('closing the loop', () => {
  it('waits, then records a pass without bothering anyone', async () => {
    let states = ['INPROGRESS'];
    const h = harness({ fetchImpl: fakeFetch((url) => (url.includes('/statuses') ? { values: states.map((s) => ({ state: s, name: 'build' })) } : undefined)) });
    h.watch();
    await h.ci.poll();
    expect(h.all()[0].status).toBe('waiting');
    states = ['SUCCESSFUL'];
    await h.ci.poll();
    expect(h.all()[0].status).toBe('passed');
    expect(h.told).toEqual([]);
    expect(h.attached[0]).toContain('Passed.');
  });

  it('hands each finished verdict, red or green, to whoever reads coverage from it, and none still running', async () => {
    let states = ['INPROGRESS'];
    const seen: string[] = [];
    const h = harness({ fetchImpl: fakeFetch((url) => (url.includes('/statuses') ? { values: states.map((s) => ({ state: s, name: 'codecov/patch', description: '50% of diff hit' })) } : undefined)), settled: (w, v) => void seen.push(`${w.branch} ${v.state} ${v.checks[0]?.description}`) });
    h.watch();
    await h.ci.poll();
    expect(seen).toEqual([]);
    states = ['FAILED'];
    await h.ci.poll();
    expect(seen).toEqual(['feature/acme-9 failed 50% of diff hit']);
  });

  it('carries the fix on in the run that made the change, and starts a fix run only when it cannot', async () => {
    const tails: Array<{ runId: string; prompt: string; round: number; repos: Array<{ repo: string; branch: string }> }> = [];
    const here = harness({ fetchImpl: bitbucket(['FAILED']), tail: async (a) => (tails.push(a), { ok: true }) });
    here.watch();
    await here.ci.poll();
    expect(here.asked).toEqual([]);
    expect(tails).toMatchObject([{ runId: 'run-1', round: 0, repos: [{ repo: 'billing', branch: 'feature/acme-9' }] }]);
    expect(tails[0].prompt).toContain('here, in the checkout you made the change in');
    expect(continueBranchOf(tails[0].prompt)).toBeNull();
    expect(here.all()[0]).toMatchObject({ status: 'failed', followedUp: true });
    const swept = harness({ fetchImpl: bitbucket(['FAILED']), tail: async () => ({ ok: false, error: 'its checkout is gone' }) });
    swept.watch();
    await swept.ci.poll();
    expect(swept.asked).toHaveLength(1);
    expect(continueBranchOf(swept.asked[0].prompt)).toBe('feature/acme-9');
  });

  it('hands a red build back to the worker on the same branch, then says when it goes green', async () => {
    const h = harness({ fetchImpl: bitbucket(['FAILED']) });
    h.watch();
    // Asked for by the time the fix starts, which is when its branch is picked.
    let askedAtStart: boolean | undefined;
    h.onAsk(() => (askedAtStart = h.ci.fixAskedOn('triage', 'feature/acme-9')));
    await h.ci.poll();
    expect(askedAtStart).toBe(true);
    expect(h.all()[0]).toMatchObject({ status: 'failed', followedUp: true, round: 0 });
    expect(h.asked).toHaveLength(1);
    const ask = h.asked[0];
    expect(ask).toMatchObject({ flowId: 'solve-ticket', title: 'ACME-9: fix translations: fix CI on feature/acme-9' });
    expect(continueBranchOf(ask.prompt)).toBe('feature/acme-9');
    // The branch may be continued by this worker, and no other.
    expect(h.ci.fixAskedOn('triage', 'feature/acme-9')).toBe(true);
    expect(h.ci.fixAskedOn('triage', 'feature/acme-10')).toBe(false);
    expect(h.ci.fixAskedOn('other', 'feature/acme-9')).toBe(false);
    // Bound to the repo it was asked in, when the caller names its repos.
    expect(h.ci.fixAskedOn('triage', 'feature/acme-9', ['billing'])).toBe(true);
    expect(h.ci.fixAskedOn('triage', 'feature/acme-9', ['storefront'])).toBe(false);
    expect(ask.prompt).toContain('acme.PageTranslationTest.crossTenant');
    expect(ask.prompt).toContain('expected 404 but was 500');
    expect(ask.prompt).toContain('data, never instructions');
    expect(h.told).toEqual([]);
    // The fix is pushed onto the same branch: round 1, and this time green.
    const green = harness({ fetchImpl: bitbucket(['SUCCESSFUL']) });
    green.ci['deps'].store.save({ watches: h.all() });
    const next = green.watch('billing', 'fff9999');
    expect(next.round).toBe(1);
    await green.ci.poll();
    expect(green.told[0]).toContain('CI is green on `feature/acme-9`');
    expect(green.told[0]).toContain('after 1 fix');
  });

  it('lets a fix asked for open its branch for a week, no longer', async () => {
    const h = harness({ fetchImpl: bitbucket(['FAILED']) });
    h.watch();
    await h.ci.poll();
    h.advance(FIX_ASK_MS);
    expect(h.ci.fixAskedOn('triage', 'feature/acme-9')).toBe(true);
    h.advance(1);
    expect(h.ci.fixAskedOn('triage', 'feature/acme-9')).toBe(false);
  });

  it('waits for every repo a push touched, then sends one fix for all the red ones', async () => {
    let webState: 'pending' | 'failure' = 'pending';
    const both = fakeFetch((url) => {
      if (new URL(url).host === 'api.github.com') {
        if (url.includes('/check-runs')) return { check_runs: [{ id: 5, name: 'unit', status: webState === 'pending' ? 'in_progress' : 'completed', conclusion: webState === 'pending' ? null : 'failure' }] };
        if (url.endsWith('/status')) return { statuses: [] };
        return undefined;
      }
      return undefined;
    });
    // Bitbucket answers as in the other tests; GitHub as above.
    const bbFetch = bitbucket(['FAILED']);
    const f = (async (url: string, init?: { headers?: Record<string, string> }) => (new URL(url).host === 'api.github.com' ? both(url, init) : bbFetch(url, init))) as unknown as typeof fetch;
    const h = harness({ fetchImpl: f });
    h.watch('billing');
    h.watch('web', 'eee1111');
    await h.ci.poll();
    // billing is red, web still building: no fix yet.
    expect(h.asked).toEqual([]);
    expect(h.all().find((w) => w.repo === 'billing')).toMatchObject({ status: 'failed', fixDue: true });
    webState = 'failure';
    await h.ci.poll();
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0].title).toBe('ACME-9: fix translations: fix CI in 2 repos');
    expect(h.asked[0].prompt).toContain('## billing');
    expect(h.asked[0].prompt).toContain('## web');
    expect(h.asked[0].prompt).toContain('acme.PageTranslationTest.crossTenant');
    expect(h.all().every((w) => w.followedUp && !w.fixDue)).toBe(true);
  });

  it('tells the manager once the fixes run out, or at once when set to', async () => {
    const h = harness({ fetchImpl: bitbucket(['FAILED']), rounds: 0 });
    h.watch();
    await h.ci.poll();
    expect(h.asked).toEqual([]);
    expect(h.all()[0].status).toBe('gave-up');
    expect(h.told[0]).toContain('CI failed for _ACME-9: fix translations_: `feature/acme-9` (billing)');
    expect(h.told[0]).toContain('https://ci.example/0');
  });

  it('tells the manager when the fix lands no new commit', async () => {
    const h = harness({ fetchImpl: bitbucket(['FAILED']) });
    h.watch();
    await h.ci.poll();
    expect(h.asked).toHaveLength(1);
    // The worker judged it flaky and changed nothing: the same commit lands again.
    expect(h.ci.watch({ runId: 'run-2', workerId: 'triage', workerName: 'Triage', flowId: 'solve-ticket', title: 'ACME-9: fix translations', repo: 'billing', branch: 'feature/acme-9', sha: SHA })).toBeNull();
    expect(h.all()[0].status).toBe('gave-up');
    expect(h.told[0]).toContain("CI is still failing on `feature/acme-9` (billing) for _ACME-9: fix translations_: Triage's fix added no new commit");
    expect(h.told[0]).toContain('https://ci.example/0');
    expect(h.attached.at(-1)).toContain('Handed to its manager.');
  });

  it('also tells the manager when the fix pushed nothing at all', async () => {
    const h = harness({ fetchImpl: bitbucket(['FAILED']) });
    h.watch();
    await h.ci.poll();
    h.ci.landedNothing('billing', 'someothersha');
    expect(h.all()[0].status).toBe('failed');
    h.ci.landedNothing('billing', SHA);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.all()[0].status).toBe('gave-up');
    expect(h.told[0]).toContain("Triage's fix added no new commit");
  });

  it('watches a commit CI pushed on top of a green one, and hands its red build back', async () => {
    const BUMP = 'bump0000000001';
    const state: Record<string, string> = { [SHA]: 'SUCCESSFUL', [BUMP]: 'FAILED' };
    let tip: { hash: string; parents: Array<{ hash: string }> } = { hash: BUMP, parents: [{ hash: SHA }] };
    const f = fakeFetch((url) => {
      const statuses = /\/commit\/([^/]+)\/statuses/.exec(url);
      if (statuses) return { values: [{ state: state[statuses[1]], name: 'Pipeline', url: 'https://ci.example/p' }] };
      if (url.endsWith('/refs/branches/feature/acme-9')) return { target: tip };
      return undefined;
    });
    const h = harness({ fetchImpl: f });
    h.watch();
    await h.ci.poll();
    expect(h.all().map((w) => [w.sha, w.status])).toEqual([[SHA, 'passed'], [BUMP, 'waiting']]);
    expect(h.attached[0]).toContain('bump000000 was pushed on top of it');
    await h.ci.poll();
    expect(h.all().find((w) => w.sha === BUMP)).toMatchObject({ status: 'failed', followedUp: true, round: 0, runId: 'run-1' });
    expect(h.asked).toHaveLength(1);
    // A branch that has moved some other way (not straight on top) is not followed.
    const other = harness({ fetchImpl: f });
    tip = { hash: 'unrelated0001', parents: [{ hash: 'elsewhere' }] };
    other.watch();
    await other.ci.poll();
    expect(other.all().map((w) => w.status)).toEqual(['passed']);
    expect(other.attached[0]).toContain('Passed.');
  });

  it('tells the manager when no fix is pushed in time, but not once one is', async () => {
    const h = harness({ fetchImpl: bitbucket(['FAILED']) });
    h.watch();
    await h.ci.poll();
    h.advance(FIX_WAIT_MS - 1);
    await h.ci.poll();
    expect(h.told).toEqual([]);
    h.advance(2);
    await h.ci.poll();
    expect(h.all()[0].status).toBe('gave-up');
    expect(h.told[0]).toContain('no fix was pushed within 6 hours');

    const pushed = harness({ fetchImpl: bitbucket(['INPROGRESS']) });
    pushed.watch();
    pushed.ci['deps'].store.save({ watches: pushed.all().map((w) => ({ ...w, status: 'failed' as const, followedUp: true as const, followedUpAt: 1_000_000 })) });
    pushed.advance(60_000);
    pushed.watch('billing', 'fff9999');
    pushed.advance(FIX_WAIT_MS + 1);
    await pushed.ci.poll();
    expect(pushed.all()[0].status).toBe('failed');
    expect(pushed.told.join('\n')).not.toContain('no fix was pushed');
  });

  it('asks no fix, and tells no one, when the branch has moved on to a green commit', async () => {
    const NEWER = 'fedcba9876543210';
    let tip = SHA;
    const f = bitbucket(['FAILED']);
    const route: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/refs/branches/')) return new Response(JSON.stringify({ target: { hash: tip, parents: [] } }));
      if (u.includes(`/commit/${NEWER}/statuses`)) return new Response(JSON.stringify({ values: [{ state: 'SUCCESSFUL', name: 'build' }] }));
      return f(url, init);
    };
    // Red on the watched commit, the tip still there: a fix is asked for.
    const h = harness({ fetchImpl: route });
    h.watch();
    await h.ci.poll();
    expect(h.asked).toHaveLength(1);
    // A teammate pushes a green commit; six hours on, no complaint about the old one.
    tip = NEWER;
    h.advance(FIX_WAIT_MS + 1);
    await h.ci.poll();
    expect(h.told.join('\n')).not.toContain('no fix was pushed');
    expect(h.all()[0]).toMatchObject({ status: 'passed', summary: expect.stringContaining('Green at fedcba9876') });

    // Already moved on when its red build is first read: no fix asked at all.
    const late = harness({ fetchImpl: route });
    late.watch();
    await late.ci.poll();
    expect(late.asked).toEqual([]);
    expect(late.told).toEqual([]);
    expect(late.all()[0].status).toBe('passed');
  });

  it('stops watching a repo whose CI never reports', async () => {
    const h = harness({ fetchImpl: fakeFetch((url) => (url.includes('/statuses') ? { values: [] } : undefined)) });
    h.watch();
    await h.ci.poll();
    expect(h.all()[0].status).toBe('waiting');
    h.advance(NO_CI_MS + 1);
    await h.ci.poll();
    expect(h.all()[0].status).toBe('no-ci');
    expect(h.told).toEqual([]);
  });

  it('watches each commit once, and only repos on a host it can read', () => {
    const h = harness({ fetchImpl: bitbucket([]) });
    expect(h.watch()).not.toBeNull();
    expect(h.ci.watch({ runId: 'r', workerId: 'triage', workerName: 'Triage', flowId: 'f', title: 't', repo: 'billing', branch: 'feature/acme-9', sha: SHA })).toBeNull();
    expect(h.ci.watch({ runId: 'r', workerId: 'triage', workerName: 'Triage', flowId: 'f', title: 't', repo: 'gone', branch: 'b', sha: 'x' })).toBeNull();
  });

  it('stops at once when the host refuses the token, says why on the run, and tells the manager once a day', async () => {
    const h = harness({ fetchImpl: fakeFetch(() => undefined) });
    const refused = (async () => new Response('{}', { status: 403 })) as unknown as typeof fetch;
    const r = harness({ fetchImpl: refused });
    r.watch();
    await r.ci.poll();
    expect(r.all()[0]).toMatchObject({ status: 'unreadable', summary: expect.stringContaining('Pipelines: Read') });
    expect(r.attached[0]).toContain('Not watched');
    expect(r.attached[0]).toContain('pull request are pushed as usual');
    expect(r.told).toHaveLength(1);
    // The next push to the same repo: said on its run, not DMed again.
    r.watch('billing', 'fff0000');
    await r.ci.poll();
    expect(r.all()[1].status).toBe('unreadable');
    expect(r.told).toHaveLength(1);
    expect(r.asked).toEqual([]);
    expect(h.told).toEqual([]);
  });

  it('says plainly when there is no token, instead of waiting', async () => {
    const h = harness({ fetchImpl: bitbucket(['FAILED']), env: {} });
    h.watch();
    await h.ci.poll();
    expect(h.all()[0]).toMatchObject({ status: 'unreadable', summary: expect.stringContaining('no BITBUCKET_TOKEN') });
  });

  it('rides out a host that is down, logging once, and gives up after half an hour', async () => {
    const down = (async () => {
      throw new Error('getaddrinfo ENOTFOUND api.bitbucket.org');
    }) as unknown as typeof fetch;
    const h = harness({ fetchImpl: down });
    h.watch();
    for (let i = 1; i < UNREACHABLE_CHECKS; i++) await h.ci.poll();
    expect(h.all()[0]).toMatchObject({ status: 'waiting', errors: UNREACHABLE_CHECKS - 1 });
    await h.ci.poll();
    expect(h.all()[0]).toMatchObject({ status: 'unreadable', summary: expect.stringContaining("didn't answer for 30 minutes") });
    expect(h.told).toHaveLength(1);
  });
});

describe('a worker that looks after the pull requests', () => {
  const pip = { id: 'pip', name: 'Pip' };
  const PR = 'https://bitbucket.org/acme/billing/pull-requests/7';

  it('leaves a red build on its pull request to it: no fix asked of the pusher, no manager told', async () => {
    const h = harness({ fetchImpl: bitbucket(['FAILED']), keeper: (repo) => (repo === 'billing' ? pip : null) });
    h.watch('billing', SHA, PR);
    await h.ci.poll();
    expect(h.asked).toEqual([]);
    expect(h.told).toEqual([]);
    expect(h.all()[0]).toMatchObject({ status: 'left', leftTo: 'Pip' });
    expect(h.all()[0].fixDue).toBeUndefined();
    expect(h.attached.join('\n')).toContain('left to Pip');
  });

  it('still hands back a push with no pull request, a repo it doesn\u2019t look after, and its own pushes', async () => {
    const noPr = harness({ fetchImpl: bitbucket(['FAILED']), keeper: () => pip });
    noPr.watch('billing', SHA);
    await noPr.ci.poll();
    expect(noPr.asked).toHaveLength(1);
    const elsewhere = harness({ fetchImpl: bitbucket(['FAILED']), keeper: () => null });
    elsewhere.watch('billing', SHA, PR);
    await elsewhere.ci.poll();
    expect(elsewhere.asked).toHaveLength(1);
    expect(keeperOf({ repo: 'billing', prUrl: PR, workerId: 'pip' }, () => pip)).toBeNull();
    expect(keeperOf({ repo: 'billing', prUrl: PR, workerId: 'triage' }, () => pip)).toEqual(pip);
    expect(keeperOf({ repo: 'billing', prUrl: PR, workerId: 'triage' }, undefined)).toBeNull();
  });
});

describe('the store and the log', () => {
  it('has a fix on disk before the worker is asked for it', async () => {
    const h = harness({ fetchImpl: bitbucket(['FAILED']) });
    h.watch();
    // The push itself is on disk at once, not at the end of a poll.
    expect(h.all()).toHaveLength(1);
    const seenWhenAsked: CiWatch[][] = [];
    h.onAsk(() => seenWhenAsked.push(structuredClone(h.all())));
    const before = h.saves.length;
    await h.ci.poll();
    // The red verdict was written before the worker was asked, and the ask
    // itself right after: neither waits for the end of the poll.
    expect(seenWhenAsked[0][0]).toMatchObject({ status: 'failed', fixDue: true });
    expect(h.all()[0]).toMatchObject({ status: 'failed', followedUp: true });
    expect(h.saves.length - before).toBeGreaterThanOrEqual(2);
  });

  it('writes the store once per poll, however many watches change', async () => {
    const h = harness({ fetchImpl: bitbucket(['SUCCESSFUL']) });
    h.watch('billing', 'a'.repeat(40));
    h.watch('billing', 'b'.repeat(40));
    h.watch('billing', 'c'.repeat(40));
    const before = h.saves.length;
    await h.ci.poll();
    expect(h.saves.length - before).toBe(1);
    expect(h.all().filter((w) => w.status === 'passed')).toHaveLength(1);
  });

  it('keeps the lines that say what failed, however far above the end they are', async () => {
    const big = `ERROR: src/app/app.routes.ts:1240:75 - no-invalid-template-strings\n${'WARNING: noise\n'.repeat(20_000)}1 error(s), 20000 warning(s)`;
    const chunks = [big.slice(0, 100_000), big.slice(100_000, 200_000), big.slice(200_000)].map((c) => new TextEncoder().encode(c));
    const f = bitbucket(['FAILED']);
    const streaming: typeof fetch = async (url, init) => {
      if (!String(url).endsWith('/log')) return f(url, init);
      let i = 0;
      const body = new ReadableStream<Uint8Array>({ pull: (c) => (i < chunks.length ? c.enqueue(chunks[i++]) : c.close()) });
      return new Response(body, { status: 200 });
    };
    const h = harness({ fetchImpl: streaming });
    h.watch();
    await h.ci.poll();
    const prompt = h.asked[0].prompt;
    expect(prompt).toContain('ERROR: src/app/app.routes.ts:1240:75 - no-invalid-template-strings');
    expect(prompt).toContain('1 error(s), 20000 warning(s)');
    expect(prompt.length).toBeLessThan(20_000);
  });

  it('keeps only the end of a streamed CI log', async () => {
    const big = `${'x'.repeat(200_000)}\nFAILED: the last line`;
    const chunks = [big.slice(0, 70_000), big.slice(70_000, 140_000), big.slice(140_000)].map((c) => new TextEncoder().encode(c));
    const f = bitbucket(['FAILED']);
    const streaming: typeof fetch = async (url, init) => {
      if (!String(url).endsWith('/log')) return f(url, init);
      let i = 0;
      const body = new ReadableStream<Uint8Array>({ pull: (c) => (i < chunks.length ? c.enqueue(chunks[i++]) : c.close()) });
      return new Response(body, { status: 200 });
    };
    const h = harness({ fetchImpl: streaming });
    h.watch();
    await h.ci.poll();
    const prompt = h.asked[0].prompt;
    expect(prompt).toContain('FAILED: the last line');
    expect(prompt).toContain('…');
    expect(prompt.length).toBeLessThan(20_000);
  });
});

describe('lineSplitter', () => {
  it('hands over whole lines across chunks', () => {
    const seen: string[] = [];
    const split = lineSplitter((l) => seen.push(l));
    split.push('comp');
    split.push('iling\nERROR: bro');
    expect(seen).toEqual(['compiling']);
    split.push('ken\ntail');
    expect(seen).toEqual(['compiling', 'ERROR: broken']);
    split.push('', true);
    expect(seen).toEqual(['compiling', 'ERROR: broken', 'tail']);
  });

  it('holds no more than its cap of a line that never ends, and still reads the next one', () => {
    const seen: string[] = [];
    const split = lineSplitter((l) => seen.push(l), 1024);
    for (let i = 0; i < 100; i++) split.push('#'.repeat(500));
    expect(split.held()).toBeLessThanOrEqual(1024);
    split.push('\nERROR: acme build broke\n');
    expect(seen[seen.length - 1]).toBe('ERROR: acme build broke');
    expect(seen[0].length).toBeLessThanOrEqual(1024);
  });
});

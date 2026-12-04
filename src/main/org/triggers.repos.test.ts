import { describe, expect, it } from 'vitest';
import type { ToolCall } from './mcpDirect';
import { TriggerService, argsFor, keepSeen, nextRepo, type Deliverable, type RepoRef, type WorkerTrigger } from './triggers';

/// Open pull requests by repo, as a Bitbucket-style tool answers.
function harness(opts: { connected?: RepoRef[]; each?: boolean; perPoll?: number } = {}) {
  let triggers: WorkerTrigger[] = [];
  let deliverables: Deliverable[] = [];
  let connected = opts.connected ?? [
    { owner: 'acme', name: 'web' },
    { owner: 'acme', name: 'api' },
  ];
  const prs: Record<string, Array<{ id: number; title: string }>> = { web: [{ id: 1, title: 'Old web change' }], api: [{ id: 1, title: 'Old api change' }] };
  const fails: Record<string, string> = {};
  const paths: string[] = [];
  const batches: number[] = [];
  const asked: string[] = [];
  // A host that answers `perPoll` calls a check, then says to slow down.
  let calls = 0;
  const answer = (args: Record<string, unknown>): ToolCall => {
    const path = String(args.path);
    paths.push(path);
    const repo = /\/repositories\/[^/]+\/([^/]+)\//.exec(path)?.[1] ?? '';
    if (opts.perPoll !== undefined && ++calls > opts.perPoll) return { ok: false, error: 'HTTP 429 Too Many Requests' };
    if (fails[repo]) return { ok: false, error: fails[repo] };
    const json = { values: prs[repo] ?? [] };
    return { ok: true, text: JSON.stringify(json), json };
  };
  const svc = new TriggerService({
    store: { list: () => structuredClone(triggers), save: (all) => (triggers = structuredClone(all)) },
    deliverables: { list: () => structuredClone(deliverables), save: (all) => (deliverables = structuredClone(all)) },
    worker: (id) => (id === 'reviewer' ? { id, name: 'Reviewer', enabled: true } : null),
    ask: (_w, _name, text) => {
      asked.push(text);
      return { ok: true, askId: `a${asked.length}`, done: Promise.resolve({ ok: true as const, reply: 'Reviewed.', launched: 0 }) };
    },
    toolConfig: (name) => (name === 'bitbucket' ? { command: 'npx' } : null),
    callTool: async (_c, _t, args) => answer(args),
    ...(opts.each
      ? {
          callToolEach: async (_c: unknown, _t: string, list: Array<Record<string, unknown>>, stop?: (c: ToolCall) => boolean) => {
            batches.push(list.length);
            calls = 0;
            const out: ToolCall[] = [];
            let halted = false;
            for (const a of list) {
              halted ||= out.length > 0 && !!stop?.(out[out.length - 1]);
              if (halted) out.push({ ok: false, error: 'skipped', skipped: true } as ToolCall);
              else out.push(answer(a));
            }
            return out;
          },
        }
      : {}),
    connectedRepos: () => connected,
    log: () => {},
  });
  return {
    svc,
    prs,
    fails,
    paths,
    batches,
    asked,
    triggers: () => triggers,
    connect: (r: RepoRef) => (connected = [...connected, r]),
  };
}

const openPrs = (over: Partial<NonNullable<WorkerTrigger['watch']>> = {}) => ({
  workerId: 'reviewer',
  name: 'Open pull requests',
  kind: 'watch' as const,
  enabled: true,
  instructions: 'Review the pull request and comment on it.',
  deliver: [],
  maxPerDay: 50,
  createdBy: 'Pat',
  watch: { server: 'bitbucket', tool: 'bb_get', args: { path: '/repositories/acme/{{repo}}/pullrequests', queryParams: { q: 'state="OPEN"' } }, everyMinutes: 10, repos: 'connected' as const, ...over },
});

describe('a watch across repos', () => {
  it('asks each connected repo, skips what is open already, and tells the same pull request number in two repos apart', async () => {
    const h = harness();
    const made = h.svc.create(openPrs());
    if (!made.ok) throw new Error(made.error);
    await h.svc.poll(made.trigger.id);
    expect(h.paths).toEqual(['/repositories/acme/web/pullrequests', '/repositories/acme/api/pullrequests']);
    expect(h.asked).toEqual([]);
    h.prs.web.push({ id: 2, title: 'Add search' });
    h.prs.api.push({ id: 2, title: 'Fix login' });
    await h.svc.poll(made.trigger.id);
    expect(h.asked).toHaveLength(2);
    expect(h.asked[0]).toContain('web: Add search');
    expect(h.asked[1]).toContain('api: Fix login');
    expect(h.asked[0]).toContain('"repo": "acme/web"');
    expect(h.triggers()[0].seen).toEqual(expect.arrayContaining(['acme/web#2', 'acme/api#2']));
  });

  it('records the open backlog of a repo connected later instead of firing it, then acts on what is new there', async () => {
    const h = harness();
    const made = h.svc.create(openPrs());
    if (!made.ok) throw new Error(made.error);
    await h.svc.poll(made.trigger.id);
    h.connect({ owner: 'acme', name: 'mobile' });
    h.prs.mobile = [{ id: 7, title: 'Old mobile change' }, { id: 8, title: 'Another old one' }];
    await h.svc.poll(made.trigger.id);
    expect(h.asked).toEqual([]);
    expect(h.triggers()[0].seededRepos).toEqual(['acme/web', 'acme/api', 'acme/mobile']);
    h.prs.mobile.push({ id: 9, title: 'Dark mode' });
    await h.svc.poll(made.trigger.id);
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0]).toContain('mobile: Dark mode');
  });

  it('keeps going when one repo can’t be read, and says which', async () => {
    const h = harness();
    const made = h.svc.create(openPrs());
    if (!made.ok) throw new Error(made.error);
    await h.svc.poll(made.trigger.id);
    h.fails.api = 'HTTP 403: forbidden';
    h.prs.web.push({ id: 3, title: 'Tidy footer' });
    await h.svc.poll(made.trigger.id);
    expect(h.asked).toHaveLength(1);
    expect(h.triggers()[0].lastError).toContain("1 of 2 repos couldn't be read: acme/api: HTTP 403: forbidden");
    // A repo that failed while others answered was already recorded: it fires as usual once it reads again.
    delete h.fails.api;
    h.prs.api.push({ id: 4, title: 'New endpoint' });
    await h.svc.poll(made.trigger.id);
    expect(h.asked).toHaveLength(2);
    expect(h.triggers()[0].lastError).toBeUndefined();
  });

  it('fails the poll only when no repo answers', async () => {
    const h = harness();
    const made = h.svc.create(openPrs());
    if (!made.ok) throw new Error(made.error);
    h.fails.web = 'HTTP 401';
    h.fails.api = 'HTTP 401';
    await h.svc.poll(made.trigger.id);
    expect(h.triggers()[0].lastError).toBe('None of the 2 repos could be read: HTTP 401.');
    expect(h.triggers()[0].seeded).toBeFalsy();
  });

  it('asks over one connection, and leaves the rest for the next check when the host rate-limits', async () => {
    const h = harness({ each: true, connected: ['a', 'b', 'c', 'd'].map((name) => ({ owner: 'acme', name })) });
    const made = h.svc.create(openPrs());
    if (!made.ok) throw new Error(made.error);
    h.fails.b = 'HTTP 429 Too Many Requests';
    await h.svc.poll(made.trigger.id);
    expect(h.batches).toEqual([4]);
    expect(h.paths).toEqual(['/repositories/acme/a/pullrequests', '/repositories/acme/b/pullrequests']);
    const err = h.triggers()[0].lastError ?? '';
    expect(err).toContain('rate-limiting: 2 repos wait for the next check');
    expect(h.triggers()[0].seededRepos).toEqual(['acme/a']);
  });

  it('takes a named list, with or without the owner', async () => {
    const h = harness();
    const made = h.svc.create(openPrs({ repos: ['web', 'acme/api'], args: { path: '/repositories/{{owner}}x/{{repo}}/pullrequests' } }));
    if (!made.ok) throw new Error(made.error);
    await h.svc.poll(made.trigger.id);
    expect(h.paths).toEqual(['/repositories/x/web/pullrequests', '/repositories/acmex/api/pullrequests']);
  });

  it('refuses a watch across repos that doesn’t say where the repo goes', () => {
    const h = harness();
    const made = h.svc.create(openPrs({ args: { path: '/repositories/acme/web/pullrequests' } }));
    expect(made).toMatchObject({ ok: false, error: expect.stringContaining('{{repo}}') });
    expect(h.svc.create(openPrs({ repos: ['bad name'] }))).toMatchObject({ ok: false });
    expect(h.svc.create(openPrs({ repos: [] }))).toMatchObject({ ok: false });
  });

  it('tests against the first few repos and says so', async () => {
    const h = harness({ connected: Array.from({ length: 8 }, (_, i) => ({ owner: 'acme', name: `r${i}` })) });
    const res = await h.svc.test(openPrs().watch);
    expect(h.paths).toHaveLength(5);
    expect(res).toMatchObject({ ok: true, note: expect.stringContaining('first 5 of 8 repos') });
  });

  it('says plainly when a test across repos has no {{repo}} to fill in', async () => {
    const h = harness();
    const res = await h.svc.test(openPrs({ args: {} }).watch);
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('{{repo}}') });
    expect(h.paths).toEqual([]);
  });

  it('starts the next check at the rate-limited repo, so the ones at the end of the list get asked too', async () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    const h = harness({ each: true, perPoll: 2, connected: names.map((name) => ({ owner: 'acme', name })) });
    for (const n of names) h.prs[n] = [{ id: 1, title: `Old ${n} change` }];
    const made = h.svc.create(openPrs());
    if (!made.ok) throw new Error(made.error);
    const repoOf = (p: string) => /\/acme\/([^/]+)\//.exec(p)![1];
    await h.svc.poll(made.trigger.id);
    expect(h.paths.map(repoOf)).toEqual(['a', 'b', 'c']);
    expect(h.triggers()[0].repoNext).toBe('acme/c');
    h.paths.length = 0;
    await h.svc.poll(made.trigger.id);
    expect(h.paths.map(repoOf)).toEqual(['c', 'd', 'e']);
    h.paths.length = 0;
    await h.svc.poll(made.trigger.id);
    expect(h.paths.map(repoOf)).toEqual(['e', 'f', 'a']);
    // Every repo has answered once: each one's backlog was recorded, not fired.
    expect(new Set(h.triggers()[0].seededRepos)).toEqual(new Set(names.map((n) => `acme/${n}`)));
    expect(h.asked).toEqual([]);
    // And something new at the far end is found on its turn.
    h.prs.f.push({ id: 2, title: 'Late change' });
    for (let i = 0; i < 3; i++) await h.svc.poll(made.trigger.id);
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0]).toContain('f: Late change');
  });

  it('keeps the same order every check when nothing is cut short', async () => {
    const h = harness({ each: true });
    const made = h.svc.create(openPrs());
    if (!made.ok) throw new Error(made.error);
    await h.svc.poll(made.trigger.id);
    await h.svc.poll(made.trigger.id);
    expect(h.paths).toEqual(['/repositories/acme/web/pullrequests', '/repositories/acme/api/pullrequests', '/repositories/acme/web/pullrequests', '/repositories/acme/api/pullrequests']);
  });

  it('asks the first 100 of more connected repos, then the rest on the next check, and says so', async () => {
    const h = harness({ each: true, connected: Array.from({ length: 150 }, (_, i) => ({ owner: 'acme', name: `r${i}` })) });
    const made = h.svc.create(openPrs());
    if (!made.ok) throw new Error(made.error);
    await h.svc.poll(made.trigger.id);
    expect(h.batches).toEqual([100]);
    expect(h.paths[0]).toContain('/r0/');
    expect(h.paths[99]).toContain('/r99/');
    expect(h.triggers()[0].lastError).toContain('It asks 100 of the 150 repos each check, taking turns');
    h.paths.length = 0;
    await h.svc.poll(made.trigger.id);
    expect(h.paths[0]).toContain('/r100/');
    expect(h.paths[49]).toContain('/r149/');
    expect(h.paths[50]).toContain('/r0/');
    expect(h.triggers()[0].seededRepos).toHaveLength(150);
  });

  it('stops after three repos in a row time out, says so, and carries on from there next time', async () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    const h = harness({ connected: names.map((name) => ({ owner: 'acme', name })) });
    const made = h.svc.create(openPrs());
    if (!made.ok) throw new Error(made.error);
    for (const n of ['b', 'c', 'd']) h.fails[n] = 'The tool did not answer within a minute.';
    await h.svc.poll(made.trigger.id);
    const repoOf = (p: string) => /\/acme\/([^/]+)\//.exec(p)![1];
    expect(h.paths.map(repoOf)).toEqual(['a', 'b', 'c', 'd']);
    expect(h.triggers()[0].lastError).toContain('The tool stopped answering (3 repos in a row timed out): 2 repos wait for the next check');
    expect(h.triggers()[0].repoNext).toBe('acme/e');
    h.paths.length = 0;
    await h.svc.poll(made.trigger.id);
    expect(h.paths.map(repoOf)).toEqual(['e', 'f', 'a', 'b', 'c', 'd']);
  });

  it('never forgets a pull request still open, however many there are, so none fires twice', async () => {
    const names = Array.from({ length: 11 }, (_, i) => `r${i}`);
    const h = harness({ each: true, connected: names.map((name) => ({ owner: 'acme', name })) });
    for (const n of names) h.prs[n] = Array.from({ length: 500 }, (_, i) => ({ id: i, title: `Old ${n} #${i}` }));
    const made = h.svc.create(openPrs());
    if (!made.ok) throw new Error(made.error);
    await h.svc.poll(made.trigger.id);
    expect(h.triggers()[0].seen).toHaveLength(5500);
    await h.svc.poll(made.trigger.id);
    await h.svc.poll(made.trigger.id);
    expect(h.asked).toEqual([]);
  });

  it('leaves {{repo}} alone on a watch of one question', () => {
    expect(argsFor({ server: 's', tool: 't', everyMinutes: 5, args: { path: '/x/{{repo}}' } })).toEqual({ path: '/x/{{repo}}' });
  });
});

describe('keepSeen', () => {
  const web = new Set(['acme/web']);
  const both = new Set(['acme/web', 'acme/api']);

  it('drops what a repo that answered no longer lists first, and never what is still listed', () => {
    const old = ['acme/web#1', 'acme/web#2', 'acme/web#3'];
    expect(keepSeen(old, ['acme/web#2', 'acme/web#3'], web, web, 2)).toEqual(['acme/web#2', 'acme/web#3']);
    expect(keepSeen(old, ['acme/web#2', 'acme/web#3', 'acme/web#4'], web, web, 2)).toHaveLength(3);
    expect(keepSeen(old, ['acme/web#3'], web, web, 3)).toEqual(['acme/web#1', 'acme/web#2', 'acme/web#3']);
  });

  it('keeps what a repo not asked this time holds, and lets a repo that left the watch go', () => {
    const old = ['acme/api#1', 'acme/gone#1', 'acme/web#1'];
    expect(keepSeen(old, ['acme/web#1'], web, both, 2)).toEqual(['acme/api#1', 'acme/web#1']);
  });

  it('moves an id seen again to the end, on a watch of one question', () => {
    expect(keepSeen(['x', 'y', 'z'], ['x'], null, null, 2)).toEqual(['z', 'x']);
  });
});

describe('nextRepo', () => {
  const order = ['a', 'b', 'c'].map((name) => ({ owner: 'acme', name }));
  const ok: ToolCall = { ok: true, text: '', json: null };
  const skip = { ok: false as const, error: 'Not asked', skipped: true as const };

  it('stays put when everything was asked', () => {
    expect(nextRepo(order, 3, [ok, ok, ok])).toBe('acme/a');
  });

  it('starts at the rate-limited repo, or past one that timed out', () => {
    expect(nextRepo(order, 3, [ok, { ok: false, error: 'HTTP 429' }, skip])).toBe('acme/b');
    expect(nextRepo(order, 3, [ok, { ok: false, error: 'The tool did not answer within a minute.' }, skip])).toBe('acme/c');
  });

  it('starts past the window when there are more repos than one check asks', () => {
    expect(nextRepo(order, 2, [ok, ok])).toBe('acme/c');
  });
});

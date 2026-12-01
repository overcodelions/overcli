import { describe, expect, it, vi } from 'vitest';
import { parseOrgPolicy } from '../../shared/org/policy';
import type { Worker } from '../../shared/flows/worker';
import { OWN_MARK } from './prWatch';
import {
  LISTEN_DAYS,
  TicketWatcher,
  githubHostFor,
  jiraHostFor,
  linearHostFor,
  ticketAsker,
  ticketConversation,
  ticketReplyText,
  ticketWatchersOf,
  type TicketComment,
  type TicketWatchDeps,
  type TicketWatchState,
} from './ticketWatch';

const PAT = 'U0ACMEPAT';
const SAM = 'U0ACMESAM';
const ADMIN = 'U0ACMEADM';
const DAY = 86_400_000;
const NOW = 100 * DAY;

function worker(id: string, over: Partial<Worker> = {}): Worker {
  return {
    id,
    name: id[0].toUpperCase() + id.slice(1),
    jobDescription: 'Fixes acme tickets.',
    projectPath: '/repo',
    cadence: null,
    trust: 'trusted',
    caps: { maxItemsPerShift: 3, runIn: 'worktree', allowExternalActions: false } as Worker['caps'],
    budgetUSDPerMonth: 20,
    heartbeatModel: 'claude-sonnet-5-5',
    flowIds: ['f'],
    enabled: true,
    createdAt: 0,
    manager: { name: 'Pat', slackUserId: PAT },
    mcpServers: ['atlassian'],
    ...over,
  };
}

const policy = parseOrgPolicy({ admins: [ADMIN], people: { 'Pat@Acme.example': PAT, 'sam@acme.example': SAM, 'ada@acme.example': ADMIN } }).policy;

describe('ticketAsker: who a comment may come from', () => {
  const ask = (roster: Worker[], author: TicketComment['author'], tracker: 'jira' | 'linear' | 'github' = 'jira') => ticketAsker({ policy, roster, workerId: 'triage', author, tracker });

  it('its manager, by their email in any case, asks as its manager', () => {
    expect(ask([worker('triage')], { name: 'Pat', email: 'PAT@acme.EXAMPLE' })).toEqual({ name: 'Pat', manages: true });
    expect(ask([worker('triage')], { name: 'Pat', email: 'pat@acme.example' }, 'linear')).toEqual({ name: 'Pat', manages: true });
  });

  it('someone else asks as someone who isn’t, and only when the worker is open to them', () => {
    expect(ask([worker('triage', { visibility: 'org' })], { name: 'Sam', email: 'sam@acme.example' })).toEqual({ name: 'Sam', manages: false });
    expect(ask([worker('triage', { visibility: 'private' })], { name: 'Sam', email: 'sam@acme.example' })).toBeNull();
  });

  it('nobody the org knows by that email, or no email at all, may not ask', () => {
    expect(ask([worker('triage', { visibility: 'org' })], { name: 'Mallory', email: 'mallory@elsewhere.example' })).toBeNull();
    expect(ask([worker('triage', { visibility: 'org' })], { name: 'Pat' })).toBeNull();
  });

  it('a retired worker hears nobody', () => {
    expect(ask([], { name: 'Pat', email: 'pat@acme.example' })).toBeNull();
  });

  it('an admin may ask any worker, as one who manages it', () => {
    expect(ask([worker('triage', { visibility: 'private' })], { name: 'Ada', email: 'ada@acme.example' })).toEqual({ name: 'Ada', manages: true });
  });

  it('on GitHub, someone on its comment or pull request people, by login in any case, never as its manager', () => {
    const roster = [worker('triage', { caps: { maxItemsPerShift: 3, runIn: 'worktree', allowExternalActions: false, prCommentAuthors: ['Octo-Pat'], prAuthors: ['sam-gh'] } as Worker['caps'] })];
    expect(ask(roster, { name: 'octo-pat', login: 'octo-pat' }, 'github')).toEqual({ name: 'octo-pat', manages: false });
    expect(ask(roster, { name: 'sam-gh', login: 'SAM-GH' }, 'github')).toEqual({ name: 'sam-gh', manages: false });
    expect(ask(roster, { name: 'stranger', login: 'stranger' }, 'github')).toBeNull();
    // An email doesn't count on GitHub: the lists say who it works for there.
    expect(ask(roster, { name: 'Pat', email: 'pat@acme.example' }, 'github')).toBeNull();
    expect(ask([worker('triage')], { name: 'octo-pat', login: 'octo-pat' }, 'github')).toBeNull();
  });
});

describe('ticketWatchersOf: who listens where', () => {
  const run = (workerId: string, title: string, daysAgo: number, over: Partial<{ trial: boolean; userPrompt: string }> = {}) => ({ workerId, title, createdAt: NOW - daysAgo * DAY, ...over });

  it('each worker with a tracker’s tool, on the tickets its recent runs named, newest first, each once', () => {
    const roster = [worker('triage', { mcpServers: ['atlassian', 'github'] }), worker('scout', { mcpServers: ['linear'] }), worker('quiet', { mcpServers: ['slack'] })];
    const runs = [
      run('triage', 'ACME-1: older', 5),
      run('triage', 'ACME-2: newer', 1),
      run('triage', 'ACME-1: again', 2),
      run('triage', 'Fix it', 3, { userPrompt: 'see https://github.com/acme/api/issues/9' }),
      run('scout', 'ENG-7 research', 1),
      run('quiet', 'ACME-3', 1),
    ];
    expect(ticketWatchersOf(roster, runs, NOW)).toEqual([
      { workerId: 'triage', name: 'Triage', tickets: [{ tracker: 'jira', key: 'ACME-2' }, { tracker: 'jira', key: 'ACME-1' }, { tracker: 'github', key: 'acme/api#9' }] },
      { workerId: 'scout', name: 'Scout', tickets: [{ tracker: 'linear', key: 'ENG-7' }] },
    ]);
  });

  it('leaves out old runs, trial runs, others’ runs and paused workers', () => {
    const runs = [run('triage', 'ACME-1', LISTEN_DAYS + 1), run('triage', 'ACME-2', 1, { trial: true }), run('scout', 'ACME-3', 1), { title: 'ACME-4', createdAt: NOW }];
    expect(ticketWatchersOf([worker('triage')], runs, NOW)).toEqual([{ workerId: 'triage', name: 'Triage', tickets: [] }]);
    expect(ticketWatchersOf([worker('triage', { enabled: false })], [run('triage', 'ACME-5', 1)], NOW)).toEqual([]);
  });
});

describe('the reply and its conversation', () => {
  it('posts its reply, with the one-tap answers as words to reply with', () => {
    expect(ticketReplyText({ reply: ' Done. ' })).toBe('Done.');
    expect(ticketReplyText({ reply: 'Keep it?', choices: ['Yes, keep doing this', 'No, just this once'] })).toBe('Keep it?\n\nReply with one of: “Yes, keep doing this”, “No, just this once”.');
  });

  it('answers each ticket in a conversation of its own', () => {
    expect(ticketConversation({ tracker: 'jira', key: 'ACME-412' })).toBe('jira:ACME-412');
    expect(ticketConversation({ tracker: 'github', key: 'acme/api#9' })).toBe('github:acme/api#9');
  });
});

describe('when a tracker or the worker fails', () => {
  const pat = (id: string, body: string): TicketComment => ({ id, author: { name: 'Pat', email: 'pat@acme.example' }, at: `2026-11-30T10:00:0${id.length}Z`, body });
  function setup(over: Partial<TicketWatchDeps> & { comments?: () => Promise<TicketComment[]>; post?: () => Promise<void> } = {}) {
    let state: TicketWatchState = { tickets: {} };
    const logs: string[] = [];
    let list: TicketComment[] = [];
    const host = { comments: over.comments ?? (async () => list), post: over.post ?? (async () => {}), self: async () => 'bot' };
    const deps: TicketWatchDeps = {
      store: { load: () => structuredClone(state), save: (v) => void (state = structuredClone(v)) },
      watchers: () => [{ workerId: 'w1', name: 'Triage', tickets: [{ tracker: 'jira', key: 'ACME-412' }] }],
      hosts: () => ({ jira: host }),
      asker: () => ({ name: 'Pat', manages: true }),
      wake: async () => 'Done.',
      log: (m) => logs.push(m),
      ...over,
    };
    return { watcher: new TicketWatcher(deps), logs, state: () => state, set: (cs: TicketComment[]) => void (list = cs) };
  }

  it('says once that a tracker can’t be read, and when it can again', async () => {
    let fail = true;
    const s = setup({ comments: async () => { if (fail) throw new Error('Jira said 401 Unauthorized'); return []; } });
    await s.watcher.poll();
    await s.watcher.poll();
    expect(s.logs.filter((l) => l.includes('401'))).toHaveLength(1);
    expect(s.state().tickets).toEqual({});
    fail = false;
    await s.watcher.poll();
    expect(s.logs.at(-1)).toBe('jira comments can be read again.');
    expect(s.state().tickets).toEqual({ 'w1|jira:ACME-412': { seen: [] } });
  });

  it('keeps the comments new when waking the worker throws', async () => {
    const wake = vi.fn(async () => { throw new Error('queue full'); });
    const s = setup({ wake });
    await s.watcher.poll();
    s.set([pat('1', 'Triage, any news?')]);
    await s.watcher.poll();
    expect(s.logs.some((l) => l.includes('queue full'))).toBe(true);
    await s.watcher.poll();
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it('counts the comments heard when the reply can’t be posted, so the worker isn’t asked again, and says so', async () => {
    const wake = vi.fn(async () => 'Done.');
    const s = setup({ wake, post: async () => { throw new Error('Jira said 403 Forbidden'); } });
    await s.watcher.poll();
    s.set([pat('1', 'Triage, any news?')]);
    await s.watcher.poll();
    expect(s.logs.some((l) => l.includes("Couldn't post the reply on ACME-412") && l.includes('403'))).toBe(true);
    await s.watcher.poll();
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it('posts nothing for an empty reply, and never reads twice at once', async () => {
    const post = vi.fn(async () => {});
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const s = setup({ post, wake: async () => '  ', comments: async () => (calls++, await gate, []) });
    const first = s.watcher.poll();
    await s.watcher.poll();
    release();
    await first;
    expect(calls).toBe(1);
    expect(post).not.toHaveBeenCalled();
  });

  it('starts and stops its two timers once', () => {
    vi.useFakeTimers();
    try {
      const poll = vi.spyOn(TicketWatcher.prototype, 'poll').mockResolvedValue();
      const s = setup();
      s.watcher.start();
      s.watcher.start();
      vi.advanceTimersByTime(3 * 60_000);
      expect(poll).toHaveBeenCalledWith('hot');
      expect(poll).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(3 * 60 * 60_000);
      expect(poll).toHaveBeenCalledWith('slow');
      s.watcher.stop();
      const n = poll.mock.calls.length;
      vi.advanceTimersByTime(6 * 60 * 60_000);
      expect(poll).toHaveBeenCalledTimes(n);
      poll.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('tracker adapters, the rest', () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, statusText: status === 200 ? 'OK' : 'Nope', headers: { 'Content-Type': 'application/json' } });

  it('Jira: a personal token signs as Bearer, an http address is refused, and an error status is said', async () => {
    expect(jiraHostFor((n) => ({ JIRA_URL: 'http://jira.acme.example', JIRA_PERSONAL_TOKEN: 'p' } as Record<string, string>)[n])).toBeNull();
    const seen: string[] = [];
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      seen.push(String((init?.headers as Record<string, string>).Authorization));
      return json({}, 404);
    }) as unknown as typeof fetch;
    const host = jiraHostFor((n) => ({ JIRA_URL: 'https://jira.acme.example', JIRA_PERSONAL_TOKEN: 'p' } as Record<string, string>)[n], fetchImpl)!;
    await expect(host.comments('ACME-1')).rejects.toThrow('Jira said 404 Nope');
    expect(seen[0]).toBe('Bearer p');
    // Its own account can't be read: no account, not a failure.
    expect(await host.self()).toBeNull();
  });

  it('Jira: skips a comment with no id, and names an author with no name', async () => {
    const fetchImpl = (async () => json({ comments: [{ body: 'no id' }, { id: 7, body: 'x', created: '2026-11-30T10:00:00Z', author: { name: 'jdoe' } }] })) as unknown as typeof fetch;
    const host = jiraHostFor((n) => ({ JIRA_URL: 'https://jira.acme.example', JIRA_USERNAME: 'u', JIRA_API_TOKEN: 't' } as Record<string, string>)[n], fetchImpl)!;
    expect(await host.comments('ACME-1')).toEqual([{ id: '7', at: '2026-11-30T10:00:00Z', body: 'x', author: { name: 'Someone', accountId: 'jdoe' } }]);
  });

  it('Linear: says what it refused, finds the issue’s id before posting, and knows its own account', async () => {
    const queries: string[] = [];
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      const q = JSON.parse(String(init?.body)).query as string;
      queries.push(q);
      if (q.includes('viewer')) return json({ data: { viewer: { id: 'me' } } });
      if (q.includes('comments(')) return json({ errors: [{ message: 'Entity not found' }] });
      if (q.includes('commentCreate')) return json({ data: { commentCreate: { success: true } } });
      return json({ data: { issue: { id: 'uuid-9' } } });
    }) as unknown as typeof fetch;
    const host = linearHostFor((n) => (n === 'LINEAR_API_KEY' ? 'k' : undefined), fetchImpl)!;
    await expect(host.comments('ENG-9')).rejects.toThrow('Linear said Entity not found');
    await host.post('ENG-9', 'Done.');
    expect(queries.at(-2)).toContain('issue(id: $id) { id }');
    expect(await host.self()).toBe('me');
  });

  it('Linear: refuses to post on an issue it can’t find, and says an error status', async () => {
    const fetchImpl = (async () => json({ data: { issue: null } })) as unknown as typeof fetch;
    const host = linearHostFor((n) => (n === 'LINEAR_API_KEY' ? 'k' : undefined), fetchImpl)!;
    await expect(host.post('ENG-404', 'x')).rejects.toThrow('Linear has no ENG-404');
    const down = linearHostFor((n) => (n === 'LINEAR_API_KEY' ? 'k' : undefined), (async () => json({}, 500)) as unknown as typeof fetch)!;
    await expect(down.comments('ENG-1')).rejects.toThrow('Linear said 500 Nope');
  });

  it('GitHub: posts signed, knows its own login, takes GITHUB_TOKEN too, and refuses a key that isn’t owner/repo#number', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const fetchImpl = (async (u: string, init?: RequestInit) => {
      calls.push([u, init]);
      return u.endsWith('/user') ? json({ login: 'overgo-bot' }) : json({ id: 1 });
    }) as unknown as typeof fetch;
    const host = githubHostFor((n) => (n === 'GITHUB_TOKEN' ? 'g' : undefined), fetchImpl)!;
    await host.post('acme/api#9', 'Done.');
    expect(calls[0][0]).toBe('https://api.github.com/repos/acme/api/issues/9/comments');
    expect(JSON.parse(String(calls[0][1]?.body)).body).toBe(`Done.\n\n${OWN_MARK}`);
    expect(await host.self()).toBe('overgo-bot');
    await expect(host.comments('ACME-1')).rejects.toThrow("ACME-1 isn't an owner/repo#number");
    const down = githubHostFor(() => 'g', (async () => json({}, 502)) as unknown as typeof fetch)!;
    await expect(down.comments('acme/api#9')).rejects.toThrow('GitHub said 502 Nope');
  });
});

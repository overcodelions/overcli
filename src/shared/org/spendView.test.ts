import { describe, expect, it } from 'vitest';
import { DEFAULT_ORG_POLICY, otherPeopleLimit, otherPeopleLimitFor, parseOrgPolicy } from './policy';
import { type DatedRunCost, limitState, managerBudgets, paceFor, personSpendOn, runTracer, useOfOthers, usersByWorker, spendBreakdown, spendByDay, spendDayWindow } from './spendView';

describe('who a worker’s month went on', () => {
  const asks = [
    { workerId: 'w', orchestrationId: 'o-sam', by: 'Sam', slackUserId: 'U0SAM' },
    { workerId: 'w', orchestrationId: 'o-sam-2', by: 'Sam', slackUserId: 'U0SAM' },
    { workerId: 'w', orchestrationId: 'o-pat', by: 'Pat', slackUserId: 'U0PAT' },
    { workerId: 'w', by: 'Nobody started anything' },
  ];
  const runs = [
    { id: 'r1', workerId: 'w', costUSD: 5, parentOrchestrationId: 'o-sam' },
    { id: 'r2', workerId: 'w', costUSD: 7, parentOrchestrationId: 'o-sam-2' },
    { id: 'r3', workerId: 'w', costUSD: 20, parentOrchestrationId: 'o-pat' },
    { id: 'r4', workerId: 'w', costUSD: 3 },
    { id: 'r5', workerId: 'w', costUSD: 2, parentOrchestrationId: 'from-a-schedule' },
    { id: 'r6', workerId: 'w', costUSD: 4, parentOrchestrationId: 'team-batch' },
    { id: 'r7', workerId: 'x', costUSD: 1, parentOrchestrationId: 'team-batch' },
  ];
  const team = [{ runId: 'r6', teamName: 'Launch Team', by: 'Sam', slackUserId: 'U0SAM' }, { runId: 'r7', teamName: 'Launch Team' }];
  const users = usersByWorker(runs, asks, team);

  it('adds up each person’s asks, biggest first, and lists a team’s task apart', () => {
    expect(users.get('w')).toEqual([
      { label: 'Pat', by: 'Pat', slackUserId: 'U0PAT', spentUSD: 20, bySource: { console: 20 } },
      { label: 'Sam', by: 'Sam', slackUserId: 'U0SAM', spentUSD: 12, bySource: { console: 12 } },
      { label: 'Launch Team, for Sam', by: 'Sam', slackUserId: 'U0SAM', teamName: 'Launch Team', spentUSD: 4, bySource: { team: 4 } },
    ]);
  });

  it('leaves out what it can’t trace, which is what’s left of the total', () => {
    const traced = users.get('w')!.reduce((s, u) => s + u.spentUSD, 0);
    expect(traced).toBe(36);
    expect(users.get('x')).toEqual([{ label: 'Launch Team, for someone', by: 'someone', teamName: 'Launch Team', spentUSD: 1, bySource: { team: 1 } }]);
  });

  it('counts a person’s asks and team tasks together toward their limit', () => {
    expect(personSpendOn(users.get('w'), { name: 'Sam', slackUserId: 'U0SAM' })).toBe(16);
    expect(personSpendOn(users.get('w'), { name: 'Riley', slackUserId: 'U0RILEY' })).toBe(0);
    expect(personSpendOn(undefined, { name: 'Sam' })).toBe(0);
  });

  it('tells two people with one name apart by their Slack id', () => {
    const two = usersByWorker([{ id: 'a', workerId: 'w', costUSD: 1, parentOrchestrationId: 'x' }, { id: 'b', workerId: 'w', costUSD: 2, parentOrchestrationId: 'y' }],
      [{ workerId: 'w', orchestrationId: 'x', by: 'Sam', slackUserId: 'U1' }, { workerId: 'w', orchestrationId: 'y', by: 'Sam', slackUserId: 'U2' }], []);
    expect(two.get('w')).toHaveLength(2);
  });

  it('splits a person’s spend by where they asked', () => {
    const mixed = usersByWorker(
      [{ id: 'a', workerId: 'w', costUSD: 9, parentOrchestrationId: 'x' }, { id: 'b', workerId: 'w', costUSD: 1, parentOrchestrationId: 'y' }],
      [{ workerId: 'w', orchestrationId: 'x', by: 'Sam', slackUserId: 'U1', via: 'mcp' }, { workerId: 'w', orchestrationId: 'y', by: 'Sam', slackUserId: 'U1', via: 'slack' }],
      [],
    );
    expect(mixed.get('w')).toEqual([{ label: 'Sam', by: 'Sam', slackUserId: 'U1', spentUSD: 10, bySource: { mcp: 9, slack: 1 } }]);
  });
});

describe('where a run came from', () => {
  const trace = runTracer(
    [
      { workerId: 'w', orchestrationId: 'o-mcp', by: 'Sam', slackUserId: 'U1', via: 'mcp' },
      { workerId: 'w', orchestrationId: 'o-trig', by: 'A trigger', via: 'trigger' },
      { workerId: 'w', orchestrationId: 'o-old', by: 'Pat' },
    ],
    [{ runId: 'r-team', teamName: 'Launch Team', by: 'Sam', slackUserId: 'U1' }],
  );

  it('follows the ask that launched it, else its team task, else nothing', () => {
    expect(trace({ id: 'r1', parentOrchestrationId: 'o-mcp' })).toEqual({ source: 'mcp', by: 'Sam', slackUserId: 'U1' });
    expect(trace({ id: 'r2', parentOrchestrationId: 'o-trig' }).source).toBe('trigger');
    expect(trace({ id: 'r-team', parentOrchestrationId: 'o-mcp' })).toMatchObject({ source: 'team', teamName: 'Launch Team' });
    expect(trace({ id: 'r3', parentOrchestrationId: 'from-a-schedule' })).toEqual({ source: 'other' });
    expect(trace({})).toEqual({ source: 'other' });
  });

  it('counts an ask from before asks said where they came from as the console', () => {
    expect(trace({ parentOrchestrationId: 'o-old' }).source).toBe('console');
  });
});

describe('what people cost workers that aren’t theirs', () => {
  const users = new Map([
    ['triage', [
      { label: 'Sam', by: 'Sam', slackUserId: 'U1', spentUSD: 101, bySource: { mcp: 95, slack: 6 } },
      { label: 'Boss', by: 'Boss', slackUserId: 'UBOSS', spentUSD: 12, bySource: { console: 12 } },
    ]],
    ['ada', [{ label: 'Sam', by: 'Sam', slackUserId: 'U1', spentUSD: 14, bySource: { mcp: 14 } }]],
    ['own', [{ label: 'Sam', by: 'Sam', slackUserId: 'U1', spentUSD: 50, bySource: { console: 50 } }]],
    ['x', [{ label: 'Nobody', by: 'Nobody', spentUSD: 3, bySource: { console: 3 } }]],
  ]);
  const boss: Record<string, string> = { triage: 'UBOSS', ada: 'UBOSS', own: 'U1' };
  const use = useOfOthers(users, (id) => boss[id]);

  it('adds up each person across workers they don’t manage, biggest first', () => {
    expect(use.get('U1')).toEqual({
      totalUSD: 115,
      workers: [
        { workerId: 'triage', spentUSD: 101, bySource: { mcp: 95, slack: 6 } },
        { workerId: 'ada', spentUSD: 14, bySource: { mcp: 14 } },
      ],
    });
  });

  it('leaves out a manager on their own workers, and anyone without a Slack id', () => {
    expect(use.has('UBOSS')).toBe(false);
    expect([...use.keys()]).toEqual(['U1']);
  });
});

describe('the limit on a worker that isn’t yours', () => {
  it('warns at the alert share and stops at the limit', () => {
    expect(limitState(79, 100, 80)).toBe('ok');
    expect(limitState(80, 100, 80)).toBe('warn');
    expect(limitState(99.99, 100, 80)).toBe('warn');
    expect(limitState(100, 100, 80)).toBe('stop');
    expect(limitState(150, 100, 80)).toBe('stop');
  });

  it('never warns when warnings are off, still stops, and has no say with no limit', () => {
    expect(limitState(99, 100, 0)).toBe('ok');
    expect(limitState(100, 100, 0)).toBe('stop');
    expect(limitState(1_000_000, null, 80)).toBe('ok');
  });

  it('is $100 until someone says otherwise, and 0 means none', () => {
    expect(otherPeopleLimit(DEFAULT_ORG_POLICY)).toBe(100);
    expect(otherPeopleLimit({ otherPeopleLimitUSD: 25 })).toBe(25);
    expect(otherPeopleLimit({ otherPeopleLimitUSD: 0 })).toBeNull();
    expect(parseOrgPolicy({ otherPeopleLimitUSD: 25 }).policy.otherPeopleLimitUSD).toBe(25);
    expect(parseOrgPolicy({ otherPeopleLimitUSD: 0 }).policy.otherPeopleLimitUSD).toBe(0);
    expect(otherPeopleLimit(parseOrgPolicy({}).policy)).toBe(100);
    expect(parseOrgPolicy({ otherPeopleLimitUSD: 'lots' }).warnings.length).toBeGreaterThan(0);
  });

  it('takes someone’s own limit over the org’s, where 0 is none for them', () => {
    const policy = parseOrgPolicy({ otherPeopleLimitUSD: 50, otherPeopleLimits: { U0AAAAAAA: 300, U0BBBBBBB: 0 } }).policy;
    expect(otherPeopleLimitFor(policy, 'U0AAAAAAA')).toBe(300);
    expect(otherPeopleLimitFor(policy, 'U0BBBBBBB')).toBeNull();
    expect(otherPeopleLimitFor(policy, 'U0CCCCCCC')).toBe(50);
    expect(otherPeopleLimitFor(policy)).toBe(50);
    expect(otherPeopleLimitFor(DEFAULT_ORG_POLICY, 'U0AAAAAAA')).toBe(100);
    expect(parseOrgPolicy({ otherPeopleLimits: { 'not-an-id': 5 } }).warnings.length).toBeGreaterThan(0);
  });
});

describe('budgets by manager', () => {
  const rules = { allowanceFor: (id: string) => (id === 'U0SAM' ? 40 : 20), ownAllowance: (id: string) => id === 'U0SAM', isAdmin: (id: string) => id === 'U0PAT' };
  const now = new Date(2026, 3, 16).getTime();
  const rows = managerBudgets(
    [
      { id: 'a', manager: 'Sam', managerSlackUserId: 'U0SAM', capUSD: 30, spentUSD: 5 },
      { id: 'b', manager: 'Sam', managerSlackUserId: 'U0SAM', capUSD: 30, spentUSD: 10 },
      { id: 'c', manager: 'Riley', managerSlackUserId: 'U0RILEY', capUSD: 15, spentUSD: 1 },
      { id: 'd', manager: 'Pat', managerSlackUserId: 'U0PAT', capUSD: 500, spentUSD: 100 },
      { id: 'e', manager: 'Browser', capUSD: 50, spentUSD: 2 },
    ],
    rules,
    now,
  );

  it('groups workers by who answers for them, biggest first', () => {
    expect(rows.map((r) => [r.name, r.capsUSD, r.workerIds])).toEqual([['Pat', 500, ['d']], ['Sam', 60, ['a', 'b']], ['Browser', 50, ['e']], ['Riley', 15, ['c']]]);
    expect(rows[1].spentUSD).toBe(15);
    expect(rows[1].paceUSD).toBeCloseTo(30, 0);
  });

  it('flags a manager over their allowance, and shows whose is their own', () => {
    expect(rows[1]).toMatchObject({ allowanceUSD: 40, ownAllowance: true, over: true, exempt: false });
    expect(rows[3]).toMatchObject({ allowanceUSD: 20, ownAllowance: false, over: false });
  });

  it('holds neither an admin nor someone with no Slack id to an allowance', () => {
    expect(rows[0]).toMatchObject({ exempt: true, over: false });
    expect(rows[0].allowanceUSD).toBeUndefined();
    expect(rows[2]).toMatchObject({ exempt: true, over: false });
    expect(rows[2].slackUserId).toBeUndefined();
  });
});

describe('where the month ends at this rate', () => {
  it('projects from how far through the month it is', () => {
    expect(paceFor(50, new Date(2026, 3, 16).getTime())).toBeCloseTo(100, 0);
  });
  it('won’t guess in the first two days', () => {
    expect(paceFor(50, new Date(2026, 3, 2).getTime())).toBeNull();
  });
});

describe('spendByDay', () => {
  const at = (iso: string) => Date.parse(iso);

  it('buckets into the viewer’s days, every day present', () => {
    // New York (UTC-5 in November): 03:00Z on the 3rd is still the 2nd there.
    const days = spendByDay(
      [
        { workerId: 'a', costUSD: 2, at: at('2026-11-03T03:00:00Z') },
        { workerId: 'b', costUSD: 1, at: at('2026-11-02T15:00:00Z') },
        { workerId: 'a', costUSD: 4, at: at('2026-11-03T15:00:00Z') },
      ],
      '2026-11-01',
      '2026-11-03',
      300,
    );
    expect(days.map((d) => [d.date, d.totalUSD])).toEqual([['2026-11-01', 0], ['2026-11-02', 3], ['2026-11-03', 4]]);
    expect(days[1].byWorker).toEqual([{ workerId: 'a', costUSD: 2 }, { workerId: 'b', costUSD: 1 }]);
  });

  it('splits each day by where its runs came from, in a fixed order', () => {
    const runs = [
      { id: 'a', workerId: 'a', costUSD: 2, at: at('2026-11-02T10:00:00Z') },
      { id: 'b', workerId: 'a', costUSD: 5, at: at('2026-11-02T11:00:00Z') },
      { id: 'c', workerId: 'b', costUSD: 1, at: at('2026-11-02T12:00:00Z') },
    ];
    const src = { a: 'slack', b: 'mcp', c: 'slack' } as const;
    const [day] = spendByDay(runs, '2026-11-02', '2026-11-02', 0, (r) => src[r.id as keyof typeof src]);
    expect(day.bySource).toEqual([{ source: 'mcp', costUSD: 5 }, { source: 'slack', costUSD: 3 }]);
    expect(spendByDay(runs, '2026-11-02', '2026-11-02', 0)[0].bySource).toEqual([{ source: 'other', costUSD: 8 }]);
  });

  it('leaves out runs outside the range', () => {
    const days = spendByDay([{ workerId: 'a', costUSD: 5, at: at('2026-11-04T01:00:00Z') }], '2026-11-01', '2026-11-03', 0);
    expect(days.reduce((n, d) => n + d.totalUSD, 0)).toBe(0);
  });

  it('refuses a backwards, unreal or over-long range', () => {
    expect(spendDayWindow('2026-11-05', '2026-11-01', 0)).toBeNull();
    expect(spendDayWindow('2026-02-30', '2026-03-01', 0)).toBeNull();
    expect(spendDayWindow('2024-01-01', '2026-01-01', 0)).toBeNull();
    expect(spendDayWindow('2026-11-01', '2026-11-01', -60)).toEqual({ fromMs: at('2026-10-31T23:00:00Z'), toMs: at('2026-11-01T23:00:00Z'), days: 1 });
  });
});

describe('spendBreakdown', () => {
  const trace = runTracer([{ workerId: 'w1', orchestrationId: 'o1', by: 'Riley', slackUserId: 'U0ACMERILEY', via: 'slack' }], []);
  const rows: DatedRunCost[] = [
    // One run spending on two days.
    { id: 'r1', workerId: 'w1', costUSD: 3, at: 1, kind: 'run', name: 'Triage', parentOrchestrationId: 'o1', models: { 'ergo-1.0': 3 } },
    { id: 'r1', workerId: 'w1', costUSD: 1, at: 2, kind: 'run', name: 'Triage', parentOrchestrationId: 'o1', models: { 'ergo-1.0': 1 } },
    { id: 'r2', workerId: 'w2', costUSD: 5, at: 3, kind: 'run', name: 'Release notes' },
    { id: 'turn:t1', workerId: 'w1', costUSD: 0.5, at: 4, kind: 'turn', name: 'slack', parentOrchestrationId: 'o1', models: { 'claude-opus-4-7': 0.5 } },
  ];

  it('counts a run spread over days once, and turns apart', () => {
    const b = spendBreakdown(rows, trace);
    expect(b).toMatchObject({ totalUSD: 9.5, runs: 2, turns: 1, runsUSD: 9, turnsUSD: 0.5 });
    expect(b.topRuns.map((r) => [r.id, r.costUSD, r.by])).toEqual([['r2', 5, undefined], ['r1', 4, 'Riley']]);
    expect(b.byWorker.find((w) => w.workerId === 'w1')).toMatchObject({ spentUSD: 4.5, runs: 1, turns: 1, users: [{ by: 'Riley', spentUSD: 4.5 }] });
  });

  it('splits by model, process and person', () => {
    const b = spendBreakdown(rows, trace);
    expect(b.byModel.map((m) => [m.key, m.costUSD])).toEqual([['', 5], ['ergo-1.0', 4], ['claude-opus-4-7', 0.5]]);
    expect(b.byFlow.map((f) => [f.key, f.costUSD, f.count])).toEqual([['Release notes', 5, 1], ['Triage', 4, 1]]);
    expect(b.byPerson.map((p) => [p.key, p.costUSD])).toEqual([['', 5], ['Riley', 4.5]]);
  });
});

import { describe, expect, it } from 'vitest';
import type { FlowRun } from '../../shared/flows/schema';
import type { Worker } from '../../shared/flows/worker';
import { buildWorkerReport, WORKER_HUMAN_TIME_SAVED_MULTIPLIER, type WorkerReport, type WorkerRunFact } from '../../shared/flows/workerReport';
import { DEFAULT_ORG_POLICY, type OrgCaller } from '../../shared/org/policy';
import { OrgService, type OrgServiceDeps } from './orgService';

const PAT = 'U0ACMEPAT';
const SAM = 'U0ACMESAM';
const pat: OrgCaller = { slackUserId: PAT, name: 'Pat', admin: false };
const admin: OrgCaller = { name: 'admin', admin: true };

const NOW = new Date(2026, 8, 10, 12).getTime();

function worker(id: string, over: Partial<Worker> = {}): Worker {
  return {
    id,
    name: id[0].toUpperCase() + id.slice(1),
    jobDescription: 'Watches acme competitor sites and reports changes each week.',
    projectPath: '/repo',
    cadence: null,
    trust: 'probation',
    caps: { maxItemsPerShift: 1, runIn: 'worktree', allowExternalActions: false } as Worker['caps'],
    budgetUSDPerMonth: 20,
    heartbeatModel: 'sonnet',
    flowIds: ['f'],
    enabled: true,
    createdAt: 0,
    ...over,
  };
}

function run(workerId: string, costUSD: number, at = NOW - 60_000): WorkerRunFact {
  return { workerId, completed: true, turns: 1, inputTokens: 10, outputTokens: 5, costUSD, wallClockMs: 120_000, terminalAt: at };
}

function harness(opts: { withReport?: boolean; facts?: WorkerRunFact[]; flowRuns?: FlowRun[]; summaries?: OrgServiceDeps['runSummaries']; runCost?: OrgServiceDeps['runCost'] } = {}) {
  const roster = [
    worker('ana', { manager: { name: 'Pat', slackUserId: PAT }, budgetUSDPerMonth: 15 }),
    worker('ben', { manager: { name: 'Sam', slackUserId: SAM }, visibility: 'org' }),
    worker('cal', { manager: { name: 'Sam', slackUserId: SAM }, visibility: 'private' }),
  ];
  const facts = opts.facts ?? [run('ana', 1), run('ben', 2), run('cal', 40)];
  const asked: number[] = [];
  const report = (sinceMs: number): WorkerReport => {
    asked.push(sinceMs);
    return buildWorkerReport({ workers: roster, journal: () => [], orchestrations: [], runs: facts, sinceMs, generatedAt: NOW });
  };
  const deps: OrgServiceDeps = {
    workers: {
      roster: () => roster,
      get: (id) => roster.find((w) => w.id === id) ?? null,
      save: (w) => ({ ok: true, worker: w }),
      setEnabled: () => ({ ok: true }),
      remove: () => ({ ok: true }),
      runErrand: async () => ({ ok: false, error: 'no' }),
      journalFor: () => [],
      spentThisMonth: () => new Map(),
      workerNames: () => roster.map((w) => w.name),
    },
    runs: { listRuns: () => opts.flowRuns ?? [], getRun: () => null, steerRun: () => ({ ok: true }), resumeRun: () => ({ ok: true }) },
    ...(opts.summaries ? { runSummaries: opts.summaries } : {}),
    ...(opts.runCost ? { runCost: opts.runCost } : {}),
    rejectRun: () => ({ ok: true }),
    policy: () => ({ ...DEFAULT_ORG_POLICY }),
    draft: async () => ({ ok: false, error: 'not in this test' }),
    saveHire: () => ({ ok: false, error: 'not in this test' }),
    hires: { list: () => [], save: () => {} },
    now: () => NOW,
    ...(opts.withReport === false ? {} : { report }),
  };
  return { svc: new OrgService(deps), asked };
}

describe('OrgService.report', () => {
  it('counts the pull requests runs opened in the window, by worker and in total', () => {
    const landed = (id: string, workerId: string, createdAt: number, lines: string[]) =>
      ({ id, workerId, createdAt, state: { kind: 'done', success: true }, attempts: [], flowSnapshot: { name: 'f', steps: [] }, artifacts: { 'pull-requests.md': { name: 'pull-requests.md', body: lines.join('\n'), producedAt: createdAt } } }) as unknown as FlowRun;
    const open = (n: number) => `- Opened a pull request for acme-api: https://bitbucket.org/acme/acme-api/pull-requests/${n} (branch fix/acme-${n})`;
    const { svc } = harness({
      flowRuns: [
        landed('a1', 'ana', NOW - 3_600_000, [open(1)]),
        // A draft counts; one it only added commits to, or found open, doesn't.
        landed('a2', 'ana', NOW - 7_200_000, ['- Opened a draft pull request for acme-web: https://bitbucket.org/acme/acme-web/pull-requests/2 (branch fix/acme-web)', '- acme-api: added to fix/acme-1, so its open pull request has the new commits: https://bitbucket.org/acme/acme-api/pull-requests/1']),
        landed('a3', 'ana', NOW - 60 * 86_400_000, [open(3)]),
        landed('c1', 'cal', NOW - 3_600_000, [open(4)]),
      ],
    });
    const month = svc.report(pat, 30);
    if (!month.ok) throw new Error(month.error);
    expect(month.report.byWorker.map((r) => [r.workerId, r.pullRequests])).toEqual([['ana', 2], ['ben', 0]]);
    expect(month.report.totals.pullRequests).toBe(2);
    const all = svc.report(admin, 0);
    expect(all.ok && all.report.totals.pullRequests).toBe(4);
  });

  it('still counts the pull requests of runs the runtime has evicted, once each', () => {
    const live = { id: 'a1', workerId: 'ana', createdAt: NOW - 3_600_000, state: { kind: 'done', success: true }, attempts: [], flowSnapshot: { name: 'f', steps: [] },
      artifacts: { 'pull-requests.md': { name: 'pull-requests.md', body: '- Opened a pull request for acme-api: https://bitbucket.org/acme/acme-api/pull-requests/1 (branch fix/acme-1)', producedAt: NOW } } } as unknown as FlowRun;
    const { svc } = harness({
      flowRuns: [live],
      summaries: () => [
        // Live too: counted once, from the run.
        { id: 'a1', workerId: 'ana', createdAt: NOW - 3_600_000, terminalAt: NOW, wallClockMs: 60_000, pullRequestsOpened: 1 },
        // Evicted: only the log has it.
        { id: 'a0', workerId: 'ana', createdAt: NOW - 5 * 86_400_000, terminalAt: NOW - 5 * 86_400_000, wallClockMs: 60_000, pullRequestsOpened: 2 },
        // Evicted, before the window.
        { id: 'a9', workerId: 'ana', createdAt: NOW - 90 * 86_400_000, terminalAt: NOW - 90 * 86_400_000, wallClockMs: 60_000, pullRequestsOpened: 4 },
        // A line from before the field existed.
        { id: 'a8', workerId: 'ana', terminalAt: NOW - 86_400_000, wallClockMs: 60_000 },
      ],
    });
    const month = svc.report(pat, 30);
    if (!month.ok) throw new Error(month.error);
    expect(month.report.byWorker.find((r) => r.workerId === 'ana')!.pullRequests).toBe(3);
    expect(month.saved.prRuns).toBe(2);
    const all = svc.report(admin, 0);
    expect(all.ok && all.report.totals.pullRequests).toBe(7);
  });

  it('costs a pull request by the runs that opened it, not by all the spend', () => {
    const run = (id: string, createdAt: number, costUSD: number, body = '') =>
      ({ id, workerId: 'ana', createdAt, costUSD, state: { kind: 'done', success: true }, attempts: [], flowSnapshot: { name: 'f', steps: [] }, artifacts: body ? { 'pull-requests.md': { name: 'pull-requests.md', body, producedAt: createdAt } } : {} }) as unknown as FlowRun;
    const open = (n: number) => `- Opened a pull request for acme-api: https://bitbucket.org/acme/acme-api/pull-requests/${n} (branch fix/acme-${n})`;
    const { svc } = harness({
      flowRuns: [
        run('p1', NOW - 3_600_000, 4, open(1)),
        run('p2', NOW - 7_200_000, 2, [open(2), open(3)].join('\n')),
        // Triage and review jobs that opened nothing: not part of the PR cost.
        run('t1', NOW - 3_600_000, 50),
        run('t2', NOW - 3_600_000, 50),
      ],
      // Evicted from the runtime: its cost comes from the run log.
      summaries: () => [{ id: 'p0', workerId: 'ana', createdAt: NOW - 86_400_000, terminalAt: NOW - 86_400_000, wallClockMs: 60_000, pullRequestsOpened: 1 }],
      runCost: (id: string) => (id === 'p0' ? 3 : undefined),
    });
    const res = svc.report(pat, 30);
    if (!res.ok) throw new Error(res.error);
    const ana = res.report.byWorker.find((r) => r.workerId === 'ana')!;
    expect([ana.pullRequests, ana.prCostUSD]).toEqual([4, 9]);
    expect(res.report.totals.prCostUSD).toBe(9);
  });

  it('counts time saved at 1.5× agent time, and a run that opened a pull request at 6× or 1 hour, whichever is more', () => {
    const minute = 60_000;
    const pr = (id: string, workerId: string, ms: number) =>
      ({ id, workerId, createdAt: NOW - 3_600_000, state: { kind: 'done', success: true }, flowSnapshot: { name: 'f', steps: [] },
        attempts: [{ startedAt: NOW - 3_600_000, endedAt: NOW - 3_600_000 + ms }],
        artifacts: { 'pull-requests.md': { name: 'pull-requests.md', body: `- Opened a pull request for acme-api: https://bitbucket.org/acme/acme-api/pull-requests/${id} (branch fix/${id})`, producedAt: NOW } } }) as unknown as FlowRun;
    // Facts: 2 minutes of agent time each for ana and ben (the run() helper), and hidden cal.
    const { svc } = harness({ flowRuns: [pr('1', 'ana', 20 * minute), pr('2', 'ana', 3 * minute), pr('3', 'cal', 30 * minute)] });
    const res = svc.report(pat, 30);
    if (!res.ok) throw new Error(res.error);
    const base = res.report.totals.workedMs * 1.5;
    // 20 min → 120 min (6×) less the 30 it already had; 3 min → 60 min (the floor) less 4.5. Cal's is hidden.
    expect(res.saved).toEqual({ ms: base + (120 - 30) * minute + (60 - 4.5) * minute, prRuns: 2, prMultiplier: 6, prMinHours: 1 });
  });

  it('gives each worker its month so far: runs started, runs failed, pull requests opened', () => {
    const at = (id: string, createdAt: number, state: Record<string, unknown>, body = '') =>
      ({ id, workerId: 'ana', createdAt, state, attempts: [], flowSnapshot: { name: 'f', steps: [] }, artifacts: body ? { 'pull-requests.md': { name: 'pull-requests.md', body, producedAt: createdAt } } : {} }) as unknown as FlowRun;
    const { svc } = harness({
      flowRuns: [
        at('m1', NOW - 3_600_000, { kind: 'done', success: true }, '- Opened a pull request for acme-api: https://bitbucket.org/acme/acme-api/pull-requests/9 (branch fix/acme-9)'),
        at('m2', NOW - 7_200_000, { kind: 'done', success: false }),
        at('m3', NOW - 60_000, { kind: 'running', currentStepId: 's' }),
        // Last month: not counted.
        at('m4', new Date(2026, 7, 20).getTime(), { kind: 'done', success: true }, '- Opened a pull request for acme-api: https://bitbucket.org/acme/acme-api/pull-requests/8 (branch fix/acme-8)'),
      ],
    });
    const ana = svc.listWorkers(admin).find((w) => w.id === 'ana')!;
    expect(ana.month).toEqual({ runs: 3, failed: 1, pullRequests: 1, prCostUSD: 0 });
    expect(svc.listWorkers(admin).find((w) => w.id === 'ben')!.month).toEqual({ runs: 0, failed: 0, pullRequests: 0, prCostUSD: 0 });
  });

  it('gives each worker its last 30 days: jobs ended, failed, the 30 before, and its newest run', () => {
    const DAY = 86_400_000;
    const at = (id: string, createdAt: number, state: Record<string, unknown>, endedAt?: number) =>
      ({ id, workerId: 'ana', createdAt, state, attempts: endedAt ? [{ startedAt: createdAt, endedAt }] : [], flowSnapshot: { name: 'f', steps: [] }, artifacts: {} }) as unknown as FlowRun;
    const { svc } = harness({
      flowRuns: [
        at('r1', NOW - 2 * DAY, { kind: 'done', success: true }),
        at('r2', NOW - 3 * DAY, { kind: 'aborted' }),
        at('r3', NOW - 3_600_000, { kind: 'done', success: false }, NOW - 1_800_000),
        // Still going: not a job yet.
        at('r4', NOW - 60_000, { kind: 'running', currentStepId: 's' }),
        at('r5', NOW - 40 * DAY, { kind: 'done', success: true }),
        // Past 60 days: in neither window.
        at('r6', NOW - 90 * DAY, { kind: 'done', success: true }),
      ],
    });
    const list = svc.listWorkers(admin);
    expect(list.find((w) => w.id === 'ana')!.last30).toEqual({ jobs: 3, failed: 1, prior: 1, lastRun: { at: NOW - 1_800_000, outcome: 'failed' } });
    expect(list.find((w) => w.id === 'ben')!.last30).toEqual({ jobs: 0, failed: 0, prior: 0 });
  });

  it('shows only the workers the caller can see, and leaves the hidden ones out of the totals', () => {
    const { svc } = harness();
    const res = svc.report(pat, 30);
    if (!res.ok) throw new Error(res.error);
    expect(res.report.byWorker.map((r) => r.workerId)).toEqual(['ana', 'ben']);
    expect(res.report.totals.costUSD).toBe(3);
    expect(res.report.totals.runs).toBe(2);
    expect(res.report.daily.reduce((n, d) => n + d.costUSD, 0)).toBe(3);
    expect(res.savedMultiplier).toBe(WORKER_HUMAN_TIME_SAVED_MULTIPLIER);

    const ana = res.report.byWorker.find((r) => r.workerId === 'ana')!;
    expect(ana).toMatchObject({ manager: 'Pat', youManage: true, budgetUSDPerMonth: 15 });
    const ben = res.report.byWorker.find((r) => r.workerId === 'ben')!;
    expect(ben).toMatchObject({ manager: 'Sam', youManage: false, budgetUSDPerMonth: 20 });
  });

  it('gives an admin the whole roster', () => {
    const res = harness().svc.report(admin, 0);
    if (!res.ok) throw new Error(res.error);
    expect(res.report.byWorker).toHaveLength(3);
    expect(res.report.totals.costUSD).toBe(43);
    expect(res.report.days).toBe(0);
    expect(res.report.sinceMs).toBe(0);
  });

  it('snaps 7 and 30 days to whole local days, and refuses any other window', () => {
    const { svc, asked } = harness();
    const week = svc.report(pat, 7);
    if (!week.ok) throw new Error(week.error);
    expect(week.report.daily).toHaveLength(7);
    expect(new Date(asked[0]).getHours()).toBe(0);
    // Each window asks again from the start of the one before it, for "vs prior".
    expect(asked[1] < asked[0]).toBe(true);
    expect(svc.report(pat, 30).ok && asked[2] < asked[0]).toBe(true);
    // Not a number: the default window.
    const fallback = svc.report(pat, Number('soon'));
    expect(fallback.ok && fallback.report.days).toBe(30);
    expect(svc.report(pat, 14)).toEqual({ ok: false, error: 'Pick 7 days, 30 days, this month or all time (0).' });
    expect(svc.report(pat, -7).ok).toBe(false);
  });

  it('reports this month from the 1st, against last month to the same date', () => {
    const DAY = 86_400_000;
    // NOW is Sep 10: this month is Sep 1-10, the prior Aug 1-10.
    const { svc } = harness({ facts: [run('ana', 1), run('ana', 3, new Date(2026, 7, 5, 12).getTime()), run('ana', 100, new Date(2026, 7, 20, 12).getTime()), run('ana', 50, NOW - 12 * DAY)] });
    const month = svc.report(pat, 'month');
    if (!month.ok) throw new Error(month.error);
    expect(month.report.daily).toHaveLength(10);
    expect(month.report.daily[0].day).toBe('2026-09-01');
    expect(month.report.totals.costUSD).toBe(1);
    // Aug 5 counts; Aug 20 and Aug 29 are past the same date last month.
    expect(month.prior?.costUSD).toBe(3);
    expect(new Date(month.prior!.sinceMs).getDate()).toBe(1);
    expect(new Date(month.prior!.untilMs).getDate()).toBe(11);
  });

  it('adds up the window of equal length before, for the visible workers only', () => {
    const DAY = 86_400_000;
    const minute = 60_000;
    const pr = (id: string, workerId: string, createdAt: number) =>
      ({ id, workerId, createdAt, state: { kind: 'done', success: true }, flowSnapshot: { name: 'f', steps: [] },
        attempts: [{ startedAt: createdAt, endedAt: createdAt + 10 * minute }],
        artifacts: { 'pull-requests.md': { name: 'pull-requests.md', body: `- Opened a pull request for acme-api: https://bitbucket.org/acme/acme-api/pull-requests/${id} (branch fix/${id})`, producedAt: createdAt } } }) as unknown as FlowRun;
    const { svc } = harness({
      // This week: ana $1. The week before: ana $4, ben $2, hidden cal $40. Before that: ana $8.
      facts: [run('ana', 1), run('ana', 4, NOW - 9 * DAY), run('ben', 2, NOW - 10 * DAY), run('cal', 40, NOW - 9 * DAY), run('ana', 8, NOW - 20 * DAY)],
      flowRuns: [pr('1', 'ana', NOW - 9 * DAY), pr('2', 'cal', NOW - 9 * DAY), pr('3', 'ana', NOW - 30 * DAY)],
    });
    const week = svc.report(pat, 7);
    if (!week.ok) throw new Error(week.error);
    expect(week.report.totals.costUSD).toBe(1);
    const prior = week.prior!;
    expect(prior.untilMs).toBe(week.report.sinceMs);
    expect(new Date(prior.sinceMs).getHours()).toBe(0);
    expect(Math.round((prior.untilMs - prior.sinceMs) / DAY)).toBe(7);
    expect(prior).toMatchObject({ costUSD: 6, itemsDone: 0, tokens: 30, workedMs: 4 * minute, pullRequests: 1 });
    // 4 minutes at 1.5×, and the pull request run's 10 minutes topped up to an hour (the floor) from the 15 it had.
    expect(prior.savedMs).toBe(4 * minute * 1.5 + (60 - 15) * minute);
    // All time has nothing before it.
    const all = svc.report(pat, 0);
    expect(all.ok && all.prior).toBeUndefined();
  });

  it('says so when the host has no report', () => {
    expect(harness({ withReport: false }).svc.report(pat, 30)).toEqual({ ok: false, error: 'Reports are not available on this server.' });
  });

  it("does not let a hidden worker's earlier first activity stretch the all-time axis", () => {
    const DAY = 86_400_000;
    const { svc } = harness({ facts: [run('ana', 1, NOW - 2 * DAY), run('ben', 2, NOW), run('cal', 40, NOW - 20 * DAY)] });
    const mine = svc.report(pat, 0);
    if (!mine.ok) throw new Error(mine.error);
    expect(mine.report.daily).toHaveLength(3);
    expect(mine.report.daily[0].costUSD).toBe(1);
    for (const r of mine.report.byWorker) expect(r.daily.map((d) => d.day)).toEqual(mine.report.daily.map((d) => d.day));
    expect(mine.report.totals.costUSD).toBe(3);
    // Someone who can see the early worker still gets the whole span.
    const all = svc.report(admin, 0);
    expect(all.ok && all.report.daily).toHaveLength(21);
  });

  it('keeps one day when nothing visible ever happened', () => {
    const { svc } = harness({ facts: [run('cal', 40, NOW - 5 * 86_400_000)] });
    const res = svc.report(pat, 0);
    if (!res.ok) throw new Error(res.error);
    expect(res.report.daily).toHaveLength(1);
    expect(res.report.totals.costUSD).toBe(0);
    expect(res.report.byWorker.every((r) => r.daily.length === 1)).toBe(true);
  });
});

describe('OrgService.workerSpend', () => {
  it('returns the biggest rows, says what it left out, and totals every row', () => {
    const roster = [worker('ana', { manager: { name: 'Pat', slackUserId: PAT } })];
    // 60 runs and 5 turns, a cent apart: more than one page.
    const items = [
      ...Array.from({ length: 60 }, (_, i) => ({ kind: 'run' as const, id: `r${i}`, name: 'acme-check', chargedUSD: (i + 1) / 100, totalUSD: (i + 1) / 100, endedAt: NOW - i })),
      ...Array.from({ length: 5 }, (_, i) => ({ kind: 'turn' as const, id: `t${i}`, name: 'planning', chargedUSD: 1, totalUSD: 1, endedAt: NOW - i })),
    ].sort((a, b) => b.chargedUSD - a.chargedUSD);
    const deps: OrgServiceDeps = {
      workers: {
        roster: () => roster,
        get: (id) => roster.find((w) => w.id === id) ?? null,
        save: (w) => ({ ok: true, worker: w }),
        setEnabled: () => ({ ok: true }),
        remove: () => ({ ok: true }),
        runErrand: async () => ({ ok: false, error: 'no' }),
        journalFor: () => [],
        spentThisMonth: () => new Map(),
        spendItems: () => items,
        workerNames: () => roster.map((w) => w.name),
      },
      runs: { listRuns: () => [], getRun: () => null, steerRun: () => ({ ok: true }), resumeRun: () => ({ ok: true }) },
      rejectRun: () => ({ ok: true }),
      policy: () => ({ ...DEFAULT_ORG_POLICY }),
      draft: async () => ({ ok: false, error: 'not in this test' }),
      saveHire: () => ({ ok: false, error: 'not in this test' }),
      hires: { list: () => [], save: () => {} },
      now: () => NOW,
    };
    const svc = new OrgService(deps);
    const runsUSD = (60 * 61) / 2 / 100;
    const all = svc.workerSpend(pat, 'ana');
    if (!all.ok) throw new Error(all.error);
    expect(all.items).toHaveLength(50);
    expect(all.items[0]).toMatchObject({ kind: 'turn', chargedUSD: 1 });
    expect(all.runsUSD).toBeCloseTo(runsUSD);
    expect(all.turnsUSD).toBeCloseTo(5);
    expect(all.chargedUSD).toBeCloseTo(runsUSD + 5);
    // The 15 smallest runs, 1 to 15 cents.
    expect(all.omitted?.count).toBe(15);
    expect(all.omitted?.chargedUSD).toBeCloseTo((15 * 16) / 2 / 100);
    const few = svc.workerSpend(pat, 'ana', { limit: 3 });
    expect(few.ok && few.items.map((r) => r.id)).toEqual(['t0', 't1', 't2']);
    expect(few.ok && few.omitted?.count).toBe(62);
    const every = svc.workerSpend(pat, 'ana', { limit: 10_000 });
    expect(every.ok && every.items).toHaveLength(65);
    expect(every.ok && every.omitted).toBeUndefined();
  });
});

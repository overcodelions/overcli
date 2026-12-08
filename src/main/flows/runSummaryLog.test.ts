import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTestHost } from '../testHost';

let userDataDir = '';
const { mockGetPath } = vi.hoisted(() => ({
  mockGetPath: vi.fn(() => userDataDir),
}));

useTestHost(mockGetPath);

vi.mock('../diagnostics', () => ({
  log: vi.fn(),
}));

import type { FlowRun } from '../../shared/flows/schema';

// Re-imported fresh per test (resetModules) so the module-level id cache
// doesn't bleed state between cases.
type Store = typeof import('./runSummaryLog');

async function freshStore(): Promise<Store> {
  vi.resetModules();
  return import('./runSummaryLog');
}

function makeRun(overrides: Partial<FlowRun> = {}): FlowRun {
  return {
    id: 'run-1',
    flowId: 'flow-1',
    flowSnapshot: { name: 'Review flow' },
    state: { kind: 'done', success: true },
    createdAt: 1,
    attempts: [
      { stepId: 's1', costUSD: 2, startedAt: 1, endedAt: 10 },
    ],
    ...overrides,
  } as unknown as FlowRun;
}

beforeEach(() => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-run-summaries-'));
});

afterEach(() => {
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe('summarizeRun', () => {
  it('carries worker attribution into a terminal summary', async () => {
    const store = await freshStore();
    expect(
      store.summarizeRun(makeRun({ workerId: 'worker-1', workerName: 'Scout' })),
    ).toMatchObject({
      id: 'run-1',
      workerId: 'worker-1',
    });
  });
});

describe('summarizeRun · aborted runs', () => {
  it('summarizes an aborted run as not completed — its spend was real', async () => {
    const store = await freshStore();
    const summary = store.summarizeRun(
      makeRun({ state: { kind: 'aborted' }, workerId: 'w1' }),
    );
    expect(summary).toMatchObject({ id: 'run-1', completed: false, costUSD: 2, workerId: 'w1' });
  });

  it('counts aborted spend in the worker budget rollup', async () => {
    const store = await freshStore();
    store.appendRunSummary(
      makeRun({
        id: 'ok-run',
        workerId: 'w1',
        attempts: [{ stepId: 's', costUSD: 3, startedAt: 1, endedAt: 100 }] as never,
      }),
    );
    store.appendRunSummary(
      makeRun({
        id: 'dead-run',
        workerId: 'w1',
        state: { kind: 'aborted' },
        attempts: [{ stepId: 's', costUSD: 4, startedAt: 1, endedAt: 100 }] as never,
      }),
    );
    expect(store.workerSpendSince('w1', 0)).toBe(7);
  });
});

describe('workerSpendSince', () => {
  it('sums only the named worker’s runs at or after the cutoff', async () => {
    const store = await freshStore();
    // Two Scout runs in-window, one before the cutoff, one for another
    // worker, one untagged — only the first two may count.
    const runs: Array<[string, Partial<FlowRun>]> = [
      ['a', { workerId: 'w1', attempts: [{ stepId: 's', costUSD: 2, startedAt: 1, endedAt: 100 }] as never }],
      ['b', { workerId: 'w1', attempts: [{ stepId: 's', costUSD: 3, startedAt: 1, endedAt: 200 }] as never }],
      ['c', { workerId: 'w1', attempts: [{ stepId: 's', costUSD: 5, startedAt: 1, endedAt: 40 }] as never }],
      ['d', { workerId: 'w2', attempts: [{ stepId: 's', costUSD: 7, startedAt: 1, endedAt: 150 }] as never }],
      ['e', { attempts: [{ stepId: 's', costUSD: 11, startedAt: 1, endedAt: 150 }] as never }],
    ];
    for (const [id, over] of runs) store.appendRunSummary(makeRun({ id, ...over }));

    expect(store.workerSpendSince('w1', 50)).toBe(5);
    expect(store.workerSpendSince('w1', 0)).toBe(10);
    expect(store.workerSpendSince('w2', 0)).toBe(7);
    expect(store.workerSpendSince('missing', 0)).toBe(0);
  });
});

describe('appendRunSummary · pull requests opened', () => {
  const note = (n: number) => ({
    'pull-requests.md': {
      name: 'pull-requests.md',
      kind: 'markdown' as const,
      producedByStepId: 'overcli',
      producedAt: 1,
      body: Array.from({ length: n }, (_, i) => `- Opened a pull request for acme-api: https://bitbucket.org/acme/acme-api/pull-requests/${i + 1} (branch fix/acme-${i + 1})`).join('\n'),
    },
  });

  it('writes the line again when the landing note arrives after the run ended, and not otherwise', async () => {
    const store = await freshStore();
    store.appendRunSummary(makeRun({ workerId: 'w' }));
    store.appendRunSummary(makeRun({ workerId: 'w' }));
    expect(store.loadRunSummaries()).toMatchObject([{ id: 'run-1', pullRequestsOpened: 0 }]);
    store.appendRunSummary(makeRun({ workerId: 'w', artifacts: note(2) } as unknown as unknown as Partial<FlowRun>));
    store.appendRunSummary(makeRun({ workerId: 'w', artifacts: note(2) } as unknown as unknown as Partial<FlowRun>));
    expect(store.loadRunSummaries()).toMatchObject([{ id: 'run-1', pullRequestsOpened: 2, createdAt: 1 }]);
    const lines = fs.readFileSync(path.join(userDataDir, 'flow-run-summaries.jsonl'), 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(2);
    // A restart reads the newest line back, so it doesn't write a third.
    const again = await freshStore();
    again.appendRunSummary(makeRun({ workerId: 'w', artifacts: note(2) } as unknown as unknown as Partial<FlowRun>));
    expect(fs.readFileSync(path.join(userDataDir, 'flow-run-summaries.jsonl'), 'utf-8').trim().split('\n')).toHaveLength(2);
  });
});

describe('spend by the day it was spent', () => {
  const day = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime();
  const dec1 = new Date(2026, 11, 1).getTime();

  it('charges a month only the days of a run that fall in it', async () => {
    const store = await freshStore();
    // Started in November, picked up again on Dec 2: $300 of it was last month's.
    store.appendRunSummary(makeRun({
      id: 'long', workerId: 'w1', createdAt: day(2026, 11, 28), costUSD: 305,
      costByDay: { '2026-11-28': 300, '2026-12-02': 5 },
      attempts: [{ stepId: 's', costUSD: 300, startedAt: day(2026, 11, 28), endedAt: day(2026, 12, 2) }],
    } as unknown as unknown as Partial<FlowRun>));
    expect(store.workerSpendSince('w1', dec1)).toBeCloseTo(5);
    expect(store.workerSpendByWorkerSince(dec1).get('w1')).toBeCloseTo(5);
    expect(store.workerRunCostsSince(dec1)).toEqual([{ id: 'long', workerId: 'w1', costUSD: 5 }]);
    expect(store.workerRunCostsBetween(day(2026, 11, 1, 0), dec1)).toEqual([expect.objectContaining({ id: 'long', costUSD: 300 })]);
    expect(store.workerSpendSince('w1', 0)).toBeCloseTo(305);
  });

  // The spend report read the run log twice, once for its range and once
  // for the days before; one read gives each range what its own read gave.
  it('reads several ranges at once, each as on its own', async () => {
    const store = await freshStore();
    store.appendRunSummary(makeRun({
      id: 'long', workerId: 'w1', createdAt: day(2026, 11, 28), costUSD: 305,
      costByDay: { '2026-11-28': 300, '2026-12-02': 5 },
      attempts: [{ stepId: 's', costUSD: 300, startedAt: day(2026, 11, 28), endedAt: day(2026, 12, 2) }],
    } as unknown as unknown as Partial<FlowRun>));
    const ranges = [[dec1, day(2026, 12, 31)], [day(2026, 11, 1, 0), dec1]] as const;
    expect(store.workerRunCostsIn(ranges)).toEqual(ranges.map(([f, t]) => store.workerRunCostsBetween(f, t)));
  });

  it('still counts a line written before days were kept whole, on the day it ended', async () => {
    const store = await freshStore();
    store.appendRunSummary(makeRun({ id: 'old', workerId: 'w1', attempts: [{ stepId: 's', costUSD: 9, startedAt: day(2026, 11, 28), endedAt: day(2026, 12, 2) }] } as unknown as unknown as Partial<FlowRun>));
    expect(store.workerSpendSince('w1', dec1)).toBe(9);
    expect(store.workerSpendItems('w1', dec1)).toEqual([expect.objectContaining({ id: 'old', chargedUSD: 9, wholeOnEnd: true })]);
  });

  it('takes the run’s own total over an attempt’s conversation total', async () => {
    const store = await freshStore();
    // The attempt resumed a conversation that had already spent $380 elsewhere.
    const s = store.summarizeRun(makeRun({ costUSD: 0.4, attempts: [{ stepId: 's', costUSD: 380, startedAt: 1, endedAt: 10 }] } as unknown as unknown as Partial<FlowRun>));
    expect(s?.costUSD).toBe(0.4);
  });

  it('writes the line again when a finished run spends more, and not otherwise', async () => {
    const store = await freshStore();
    const base = { workerId: 'w1', createdAt: day(2026, 11, 30), attempts: [{ stepId: 's', startedAt: day(2026, 11, 30), endedAt: day(2026, 11, 30, 13) }] };
    store.appendRunSummary(makeRun({ ...base, costUSD: 2, costByDay: { '2026-11-30': 2 } } as unknown as unknown as Partial<FlowRun>));
    store.appendRunSummary(makeRun({ ...base, costUSD: 2, costByDay: { '2026-11-30': 2 } } as unknown as unknown as Partial<FlowRun>));
    store.appendRunSummary(makeRun({ ...base, costUSD: 3, costByDay: { '2026-11-30': 2, '2026-12-02': 1 } } as unknown as unknown as Partial<FlowRun>));
    const lines = fs.readFileSync(path.join(userDataDir, 'flow-run-summaries.jsonl'), 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(store.workerSpendSince('w1', dec1)).toBe(1);
  });

  it('repairs on restart a line written under the old rule, once', async () => {
    const file = path.join(userDataDir, 'flow-run-summaries.jsonl');
    // The old line took a resumed conversation's whole $380 as the run's cost.
    fs.writeFileSync(file, JSON.stringify({ id: 'run-1', flowId: 'flow-1', flowName: 'x', completed: true, turns: 1, inputTokens: 0, outputTokens: 0, costUSD: 380, wallClockMs: 9, terminalAt: day(2026, 12, 2), workerId: 'w1', pullRequestsOpened: 0 }) + '\n');
    const store = await freshStore();
    expect(store.workerSpendSince('w1', dec1)).toBe(380);
    const run = makeRun({ workerId: 'w1', costUSD: 0.4, attempts: [{ stepId: 's', costUSD: 380, startedAt: day(2026, 12, 2), endedAt: day(2026, 12, 2, 13) }] } as unknown as Partial<FlowRun>);
    store.appendRunSummary(run);
    expect(store.workerSpendSince('w1', dec1)).toBe(0.4);
    const again = await freshStore();
    again.appendRunSummary(run);
    expect(fs.readFileSync(file, 'utf-8').trim().split('\n')).toHaveLength(2);
  });

  it('itemises a worker’s spend, runs and turns, biggest first', async () => {
    const store = await freshStore();
    store.appendRunSummary(makeRun({ id: 'a', workerId: 'w1', createdAt: day(2026, 12, 1), costUSD: 2, costByDay: { '2026-12-01': 2 } } as unknown as unknown as Partial<FlowRun>));
    store.appendRunSummary(makeRun({ id: 'b', workerId: 'w1', createdAt: day(2026, 11, 20), costUSD: 50, costByDay: { '2026-11-20': 40, '2026-12-02': 10 } } as unknown as unknown as Partial<FlowRun>));
    store.appendRunSummary(makeRun({ id: 'c', workerId: 'w2', costUSD: 99, costByDay: { '2026-12-02': 99 } } as unknown as unknown as Partial<FlowRun>));
    const items = store.workerSpendItems('w1', dec1);
    expect(items.map((i) => [i.id, i.chargedUSD, i.totalUSD])).toEqual([['b', 10, 50], ['a', 2, 2]]);
    expect(items[0].days).toEqual([{ day: '2026-12-02', costUSD: 10 }]);
  });

  it('splits each day of a run by the models its cost went on', async () => {
    const store = await freshStore();
    store.appendRunSummary(makeRun({ id: 'm', workerId: 'w1', flowSnapshot: { name: 'Triage' }, costUSD: 4, costByDay: { '2026-12-02': 4 }, costByModel: { 'ergo-1.0': 1, 'claude-opus-4-7': 3 } } as unknown as Partial<FlowRun>));
    const rows = store.workerRunCostsBetween(dec1, Infinity).filter((r) => r.id === 'm');
    expect(rows).toMatchObject([{ kind: 'run', name: 'Triage', costUSD: 4, models: { 'ergo-1.0': 1, 'claude-opus-4-7': 3 } }]);
  });
});

describe('a day of worker runs, by the hour', () => {
  const local = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime();
  const from = local(7, 0), to = local(8, 0);

  it('gives cost kept by hour exactly, and the time the run worked', async () => {
    const store = await freshStore();
    const h14 = new Date(local(7, 14)).toISOString().slice(0, 13), h15 = new Date(local(7, 15)).toISOString().slice(0, 13);
    store.appendRunSummary(makeRun({
      id: 'r', workerId: 'w1', createdAt: local(7, 14), costUSD: 4,
      costByHour: { [h14]: 3, [h15]: 1 },
      attempts: [{ stepId: 'a', startedAt: local(7, 14), endedAt: local(7, 14, 30) }, { stepId: 'b', startedAt: local(7, 14, 30, ), endedAt: local(7, 15, 30) }],
    } as unknown as Partial<FlowRun>));
    const { runs } = store.workerDayActivity(from, to);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: 'r', name: 'Review flow', completed: true, totalUSD: 4, spans: [[local(7, 14), local(7, 15, 30)]] });
    expect(runs[0].costs).toEqual([
      { at: Date.parse(`${h14}:30:00Z`), costUSD: 3, exact: true },
      { at: Date.parse(`${h15}:30:00Z`), costUSD: 1, exact: true },
    ]);
  });

  it('spreads cost from before hours were kept over the time the run worked that day', async () => {
    const store = await freshStore();
    store.appendRunSummary(makeRun({
      id: 'old', workerId: 'w1', createdAt: local(7, 10), costUSD: 2, costByDay: { '2026-12-07': 2 },
      attempts: [{ stepId: 's', startedAt: local(7, 10), endedAt: local(7, 11) }],
    } as unknown as Partial<FlowRun>));
    const costs = store.workerDayActivity(from, to).runs[0].costs;
    expect(costs.every((c) => !c.exact && c.at >= local(7, 10) && c.at < local(7, 11))).toBe(true);
    expect(costs.reduce((n, c) => n + c.costUSD, 0)).toBeCloseTo(2);
  });

  it('puts a day’s cost the run didn’t work for at noon, and leaves out other days’ runs', async () => {
    const store = await freshStore();
    // Ended on the 5th, a follow-up spent $1 on the 7th.
    store.appendRunSummary(makeRun({
      id: 'follow', workerId: 'w1', createdAt: local(5, 9), costUSD: 3, costByDay: { '2026-12-05': 2, '2026-12-07': 1 },
      attempts: [{ stepId: 's', startedAt: local(5, 9), endedAt: local(5, 10) }],
    } as unknown as Partial<FlowRun>));
    store.appendRunSummary(makeRun({ id: 'gone', workerId: 'w1', createdAt: local(3, 9), costUSD: 5, costByDay: { '2026-12-03': 5 }, attempts: [{ stepId: 's', startedAt: local(3, 9), endedAt: local(3, 10) }] } as unknown as Partial<FlowRun>));
    const { runs } = store.workerDayActivity(from, to);
    expect(runs.map((r) => r.id)).toEqual(['follow']);
    expect(runs[0].costs).toEqual([{ at: local(7, 12), costUSD: 1, exact: false }]);
    expect(runs[0].spans).toEqual([]);
  });
});

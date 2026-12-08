import { describe, expect, it } from 'vitest';
import { MAX_HOUR_EVENTS, summarizeDay, type DayActivity, type DayRun } from './dayView';
import type { RunTrace } from './spendView';

const at = (iso: string) => Date.parse(iso);
const nobody = (): RunTrace => ({ source: 'other' });
// New York in December: five hours behind UTC, so its 7 Dec runs 05:00Z to 05:00Z.
const NY = { date: '2026-12-07', tzOffsetMin: 300, trace: nobody };

const run = (over: Partial<DayRun>): DayRun => ({ id: 'r', workerId: 'w', name: 'Fix', endedAt: 0, completed: true, totalUSD: 0, pullRequests: 0, spans: [], costs: [], ...over });

describe('one day, hour by hour', () => {
  it('puts cost in the viewer’s hour, not the server’s', () => {
    const day = summarizeDay({ runs: [run({ costs: [{ at: at('2026-12-07T15:30:00Z'), costUSD: 3, exact: true }] })], turns: [] }, [], NY)!;
    expect(day.hours).toHaveLength(24);
    expect(day.hours[10].costUSD).toBe(3);
    expect(day.totalUSD).toBe(3);
    expect(day.estimatedUSD).toBe(0);
    expect(day.costliest).toBe(10);
  });

  it('tells the busiest hour from the costliest', () => {
    const activity: DayActivity = {
      runs: [
        // Two workers busy all of 09:00 local, cheaply.
        run({ id: 'a', workerId: 'a', spans: [[at('2026-12-07T14:00:00Z'), at('2026-12-07T15:00:00Z')]], costs: [{ at: at('2026-12-07T14:30:00Z'), costUSD: 1, exact: true }] }),
        run({ id: 'b', workerId: 'b', spans: [[at('2026-12-07T14:00:00Z'), at('2026-12-07T15:00:00Z')]], costs: [{ at: at('2026-12-07T14:30:00Z'), costUSD: 1, exact: true }] }),
        // One short, dear run at 14:00 local.
        run({ id: 'c', workerId: 'c', name: 'Deep review', spans: [[at('2026-12-07T19:00:00Z'), at('2026-12-07T19:20:00Z')]], costs: [{ at: at('2026-12-07T19:30:00Z'), costUSD: 6, exact: true }] }),
      ],
      turns: [],
    };
    const day = summarizeDay(activity, [], NY)!;
    expect(day.busiest).toBe(9);
    expect(day.hours[9].activeMs).toBe(2 * 3_600_000);
    expect(day.costliest).toBe(14);
    expect(day.topRuns[0]).toMatchObject({ id: 'c', name: 'Deep review', costUSD: 6 });
    expect(day.byWorker.map((w) => w.workerId)).toEqual(['c', 'a', 'b']);
  });

  it('counts only the part of a run that crosses midnight inside the day', () => {
    const span: [number, number] = [at('2026-12-07T04:30:00Z'), at('2026-12-07T05:30:00Z')];
    const day = summarizeDay({ runs: [run({ startedAt: span[0], endedAt: span[1], spans: [span] })], turns: [] }, [], NY)!;
    expect(day.hours[0].activeMs).toBe(30 * 60_000);
    expect(day.counts).toMatchObject({ runs: 1, started: 0, finished: 1 });
    expect(day.events.map((e) => e.kind)).toEqual(['finished']);
  });

  it('marks cost spread over working time as estimated', () => {
    const day = summarizeDay({ runs: [run({ costs: [{ at: at('2026-12-07T16:00:00Z'), costUSD: 2, exact: false }, { at: at('2026-12-07T17:00:00Z'), costUSD: 1, exact: true }] })], turns: [] }, [], NY)!;
    expect(day.totalUSD).toBe(3);
    expect(day.estimatedUSD).toBe(2);
  });

  it('lists what happened in order: runs, failures, asks, and answers one line per worker an hour', () => {
    const trace = (r: { parentOrchestrationId?: string }): RunTrace => (r.parentOrchestrationId === 'o1' ? { source: 'slack', by: 'Pat' } : { source: 'other' });
    const activity: DayActivity = {
      runs: [
        run({ id: 'r1', parentOrchestrationId: 'o1', startedAt: at('2026-12-07T14:00:00Z'), endedAt: at('2026-12-07T14:40:00Z'), totalUSD: 2, pullRequests: 1 }),
        run({ id: 'r2', startedAt: at('2026-12-07T18:00:00Z'), endedAt: at('2026-12-07T18:05:00Z'), completed: false }),
      ],
      turns: [
        { id: 't1', workerId: 'w', kind: 'slack', at: at('2026-12-07T15:10:00Z'), costUSD: 0.2 },
        { id: 't2', workerId: 'w', kind: 'slack', at: at('2026-12-07T15:40:00Z'), costUSD: 0.3 },
        { id: 't3', workerId: 'x', kind: 'slack', at: at('2026-12-07T15:50:00Z'), costUSD: 0.1 },
      ],
    };
    const asks = [{ workerId: 'w', by: 'Pat', via: 'slack', text: '  why are invoices slow?  ', at: at('2026-12-07T13:59:00Z') }];
    const day = summarizeDay(activity, asks, { ...NY, trace })!;
    // One row a run, where it ended, saying when it started.
    expect(day.events.map((e) => [e.kind, e.workerId])).toEqual([['asked', 'w'], ['finished', 'w'], ['turns', 'w'], ['turns', 'x'], ['failed', 'w']]);
    expect(day.events[0]).toMatchObject({ title: 'why are invoices slow?', by: 'Pat', source: 'slack' });
    expect(day.events[1]).toMatchObject({ by: 'Pat', source: 'slack', costUSD: 2, pullRequests: 1, startedAt: at('2026-12-07T14:00:00Z') });
    expect(day.events[2]).toMatchObject({ count: 2 });
    expect(day.events[2].costUSD).toBeCloseTo(0.5);
    expect(day.counts).toMatchObject({ started: 2, finished: 1, failed: 1, turns: 3, asks: 1, pullRequests: 1 });
    expect(day.hours[13].events).toEqual({ total: 1, runs: 1, asks: 0, answers: 0, failed: 1 });
  });

  it('lists a run that runs past midnight where it started', () => {
    const day = summarizeDay({ runs: [run({ startedAt: at('2026-12-08T04:00:00Z'), endedAt: at('2026-12-08T06:00:00Z') })], turns: [] }, [], NY)!;
    expect(day.events.map((e) => [e.kind, e.at])).toEqual([['started', at('2026-12-08T04:00:00Z')]]);
  });

  it('sends each hour’s first rows, so a busy morning never hides the evening, and one hour whole on asking', () => {
    const morning = Array.from({ length: 100 }, (_, i) => ({ workerId: 'w', by: 'Riley', text: `ask ${i}`, at: at('2026-12-07T15:00:00Z') + i * 1000 }));
    const evening = { workerId: 'w', by: 'Riley', text: 'late', at: at('2026-12-08T03:00:00Z'), failed: true };
    const asks = [...morning, evening];
    const day = summarizeDay({ runs: [], turns: [] }, asks, NY)!;
    expect(day.events).toHaveLength(MAX_HOUR_EVENTS + 1);
    expect(day.events[day.events.length - 1]).toMatchObject({ title: 'late', failed: true });
    expect(day.hours[10].events).toEqual({ total: 100, runs: 0, asks: 100, answers: 0, failed: 0 });
    expect(day.hours[22].events).toMatchObject({ total: 1, failed: 1 });
    const hour = summarizeDay({ runs: [], turns: [] }, asks, { ...NY, onlyHour: 10 })!;
    expect(hour.events).toHaveLength(100);
    expect(hour.hours[10].events.total).toBe(100);
  });

  it('finds the longest quiet stretch, only up to now on today', () => {
    const activity: DayActivity = { runs: [], turns: [{ id: 't', workerId: 'w', kind: 'slack', at: at('2026-12-07T10:30:00Z'), costUSD: 0.1 }] };
    // The only thing is at 05:30 local: quiet 00–05, then 06 to the end of the day.
    expect(summarizeDay(activity, [], NY)!.quiet).toEqual({ from: 6, to: 24 });
    // At 09:15 local only 06–09 has gone by after it, so the night wins.
    expect(summarizeDay(activity, [], { ...NY, now: at('2026-12-07T14:15:00Z') })!.quiet).toEqual({ from: 0, to: 5 });
  });

  it('leaves out workers the viewer can’t see, and turns down a bad date', () => {
    const activity: DayActivity = { runs: [run({ workerId: 'theirs', costs: [{ at: at('2026-12-07T15:00:00Z'), costUSD: 5, exact: true }] })], turns: [] };
    const day = summarizeDay(activity, [], { ...NY, include: (id) => id !== 'theirs' })!;
    expect(day.totalUSD).toBe(0);
    expect(day.busiest).toBeNull();
    expect(day.costliest).toBeNull();
    expect(summarizeDay(activity, [], { ...NY, date: '2026-02-30' })).toBeNull();
  });
});

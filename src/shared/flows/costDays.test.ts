import { describe, expect, it } from 'vitest';

import { addCostToDay, costDayEnd, costDayKey, costDayStart, costDaysBetween } from './costDays';

describe('costDays', () => {
  it('buckets by local day and ignores non-positive amounts', () => {
    const days = addCostToDay(undefined, new Date(2026, 11, 2, 9).getTime(), 1.5);
    addCostToDay(days, new Date(2026, 11, 2, 23).getTime(), 0.5);
    addCostToDay(days, new Date(2026, 11, 3, 1).getTime(), -4);
    expect(days).toEqual({ '2026-12-02': 2 });
    expect(costDayKey(costDayStart('2026-12-02'))).toBe('2026-12-02');
    expect(costDayStart('nope')).toBeNaN();
  });

  it('keeps the days that overlap the window', () => {
    const days = { '2026-11-30': 3, '2026-12-01': 4, '2026-12-05': 5 };
    const dec1 = new Date(2026, 11, 1).getTime();
    expect(costDaysBetween(days, dec1).map((d) => d.day)).toEqual(['2026-12-01', '2026-12-05']);
    expect(costDaysBetween(days, dec1 + 3_600_000, new Date(2026, 11, 2).getTime()).map((d) => d.day)).toEqual(['2026-12-01']);
  });

  // The host's own clock changes, if it has any: none to test where it has none.
  const lengths = Array.from({ length: 366 }, (_, i) => costDayKey(new Date(2026, 0, 1 + i, 12).getTime()))
    .map((day) => ({ day, ms: costDayEnd(day) - costDayStart(day) }));
  const short = lengths.find((d) => d.ms < 86_400_000);
  const long = lengths.find((d) => d.ms > 86_400_000);

  it('ends each day at the next local midnight', () => {
    expect(costDayEnd('2026-12-31')).toBe(costDayStart('2027-01-01'));
    expect(costDayEnd('nope')).toBeNaN();
  });

  it.runIf(short)('leaves a short day the clocks go forward on out of the next day\u2019s window', () => {
    const next = costDayKey(costDayEnd(short!.day));
    const days = { [short!.day]: 1, [next]: 2 };
    expect(costDaysBetween(days, costDayStart(next)).map((d) => d.day)).toEqual([next]);
    expect(costDaysBetween(days, 0, costDayStart(next)).map((d) => d.day)).toEqual([short!.day]);
  });

  it.runIf(long)('keeps a long day the clocks go back on in a window that opens in its last hour', () => {
    const lastHour = costDayEnd(long!.day) - 1_800_000;
    expect(costDaysBetween({ [long!.day]: 1 }, lastHour).map((d) => d.day)).toEqual([long!.day]);
  });
});

import { describe, expect, it } from 'vitest';

import { addCostToDay, costDayKey, costDayStart, costDaysBetween } from './costDays';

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
});

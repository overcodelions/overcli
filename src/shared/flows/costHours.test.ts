import { describe, expect, it } from 'vitest';
import { activeSpans, addCostToHour, clipSpans, costHourKey, costHourStart, costHoursBetween, spreadOverSpans } from './costHours';

const at = (iso: string) => Date.parse(iso);

describe('cost by hour', () => {
  it('keys a moment by its UTC hour, and reads the key back', () => {
    expect(costHourKey(at('2026-12-07T14:59:59Z'))).toBe('2026-12-07T14');
    expect(costHourStart('2026-12-07T14')).toBe(at('2026-12-07T14:00:00Z'));
    expect(costHourStart('2026-12-07')).toBeNaN();
  });

  it('adds cost to the hour it was spent, ignoring nothing and nonsense', () => {
    let h = addCostToHour(undefined, at('2026-12-07T14:10:00Z'), 1);
    h = addCostToHour(h, at('2026-12-07T14:50:00Z'), 0.5);
    h = addCostToHour(h, at('2026-12-07T15:00:00Z'), 2);
    h = addCostToHour(h, at('2026-12-07T15:00:00Z'), 0);
    h = addCostToHour(h, at('2026-12-07T15:00:00Z'), Number.NaN);
    expect(h).toEqual({ '2026-12-07T14': 1.5, '2026-12-07T15': 2 });
  });

  it('lists the hours that start inside a window, oldest first', () => {
    const h = { '2026-12-07T15': 2, '2026-12-07T14': 1, '2026-12-08T00': 4, bad: 9 };
    expect(costHoursBetween(h, at('2026-12-07T14:00:00Z'), at('2026-12-08T00:00:00Z'))).toEqual([
      { at: at('2026-12-07T14:00:00Z'), costUSD: 1 },
      { at: at('2026-12-07T15:00:00Z'), costUSD: 2 },
    ]);
  });
});

describe('when a run was working', () => {
  it('joins overlapping steps and gaps under a minute, and skips steps with no end', () => {
    expect(activeSpans([
      { startedAt: 0, endedAt: 100_000 },
      { startedAt: 50_000, endedAt: 120_000 },
      { startedAt: 150_000, endedAt: 200_000 },
      { startedAt: 400_000, endedAt: 500_000 },
      { startedAt: 600_000 },
    ])).toEqual([[0, 200_000], [400_000, 500_000]]);
  });

  it('closes the shortest gaps first when there are too many stretches', () => {
    const steps = [{ startedAt: 0, endedAt: 1 }, { startedAt: 100_000, endedAt: 100_001 }, { startedAt: 1_000_000, endedAt: 1_000_001 }];
    expect(activeSpans(steps, 2)).toEqual([[0, 100_001], [1_000_000, 1_000_001]]);
  });

  it('clips stretches to a window', () => {
    expect(clipSpans([[0, 10], [20, 30], [40, 50]], 5, 45)).toEqual([[5, 10], [20, 30], [40, 45]]);
  });

  it('spreads cost over working time by quarter hour, keeping what falls in the window', () => {
    const q = 900_000;
    const pieces = spreadOverSpans(4, [[0, 4 * q]], 0, 2 * q);
    expect(pieces).toEqual([{ at: q / 2, costUSD: 1 }, { at: q + q / 2, costUSD: 1 }]);
    expect(spreadOverSpans(4, [], 0, q)).toEqual([]);
  });
});

// A run's cost by the day it was spent.
//
// A run's total is one number, but a run can spend across days and months: a
// long run, one paused over a weekend, a finished one picked up again by a
// follow-up. Charging the whole total to the day it last ended put last
// month's dollars on this month's budget. Each priced turn's cost lands in
// the bucket for the day it arrived, so a window counts only what was spent
// inside it.
//
// Days are the host's local calendar days, the same ones a month's budget
// starts on (`monthStart` in workerEngine.ts).

export type CostByDay = Record<string, number>;

/// `YYYY-MM-DD` for the local day `ms` falls on.
export function costDayKey(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/// Local midnight that starts the day `key` names, or NaN for a bad key.
export function costDayStart(key: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) return NaN;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

/// Local midnight that ends the day `key` names (the next day's start), or
/// NaN for a bad key. Not start + 24h: a day the clocks change on is 23 or
/// 25 hours long.
export function costDayEnd(key: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) return NaN;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1).getTime();
}

/// Add `usd` to the day `at` falls on. Mutates and returns `days`.
export function addCostToDay(days: CostByDay | undefined, at: number, usd: number): CostByDay {
  const out = days ?? {};
  if (!(usd > 0) || !Number.isFinite(usd)) return out;
  const key = costDayKey(at);
  out[key] = (out[key] ?? 0) + usd;
  return out;
}

/// The days that fall in [fromMs, toMs), each with its cost. A day counts
/// when it starts inside the window or the window starts inside it, so a
/// window that opens mid-day still sees that day.
export function costDaysBetween(days: CostByDay, fromMs: number, toMs = Infinity): Array<{ day: string; at: number; costUSD: number }> {
  const out: Array<{ day: string; at: number; costUSD: number }> = [];
  for (const [day, costUSD] of Object.entries(days)) {
    const at = costDayStart(day);
    if (!Number.isFinite(at) || !(costUSD > 0)) continue;
    const end = costDayEnd(day);
    if (end > fromMs && at < toMs) out.push({ day, at, costUSD });
  }
  return out.sort((a, b) => a.at - b.at);
}

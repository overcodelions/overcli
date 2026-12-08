// A run's cost by the hour it was spent, and the stretches it was working.
//
// `costDays.ts` is enough for budgets and the spend-by-day chart, but the
// Reports Day view asks which hour was busiest and which cost the most. A
// day's bucket can't say: its dollars would all sit at noon. Each priced
// turn's cost also lands in the bucket for the hour it arrived.
//
// Hours are UTC hours (`YYYY-MM-DDTHH`), so a run's record means the same
// whatever zone the server or the viewer is in; the viewer's day is cut from
// them when the page is drawn.

export type CostByHour = Record<string, number>;

const HOUR_MS = 3_600_000;
const KEY = /^(\d{4}-\d{2}-\d{2}T\d{2})$/;

/// `YYYY-MM-DDTHH` for the UTC hour `ms` falls in.
export function costHourKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 13);
}

/// The instant the hour `key` names starts, or NaN for a bad key.
export function costHourStart(key: string): number {
  return KEY.test(key) ? Date.parse(`${key}:00:00Z`) : NaN;
}

/// Add `usd` to the hour `at` falls in. Mutates and returns `hours`.
export function addCostToHour(hours: CostByHour | undefined, at: number, usd: number): CostByHour {
  const out = hours ?? {};
  if (!(usd > 0) || !Number.isFinite(usd)) return out;
  const key = costHourKey(at);
  out[key] = (out[key] ?? 0) + usd;
  return out;
}

/// The hours that start in [fromMs, toMs), each with its cost, oldest first.
export function costHoursBetween(hours: CostByHour, fromMs: number, toMs = Infinity): Array<{ at: number; costUSD: number }> {
  const out: Array<{ at: number; costUSD: number }> = [];
  for (const [key, costUSD] of Object.entries(hours)) {
    const at = costHourStart(key);
    if (Number.isFinite(at) && costUSD > 0 && at >= fromMs && at < toMs) out.push({ at, costUSD });
  }
  return out.sort((a, b) => a.at - b.at);
}

export type Span = [number, number];

/// Most stretches a run's summary keeps: closest ones are joined past it.
export const MAX_SPANS = 48;

/// The stretches a run was working, from its steps' start and end: overlaps
/// and gaps under a minute joined, at most `MAX_SPANS` (the shortest gaps
/// closed first), oldest first.
export function activeSpans(attempts: ReadonlyArray<{ startedAt?: number; endedAt?: number }>, max = MAX_SPANS): Span[] {
  const raw = attempts
    .filter((a) => typeof a.startedAt === 'number' && typeof a.endedAt === 'number' && a.endedAt > a.startedAt)
    .map((a): Span => [a.startedAt!, a.endedAt!])
    .sort((a, b) => a[0] - b[0]);
  const out: Span[] = [];
  for (const s of raw) {
    const last = out[out.length - 1];
    if (last && s[0] - last[1] < 60_000) last[1] = Math.max(last[1], s[1]);
    else out.push([s[0], s[1]]);
  }
  while (out.length > Math.max(1, max)) {
    let best = 1;
    for (let i = 2; i < out.length; i++) if (out[i][0] - out[i - 1][1] < out[best][0] - out[best - 1][1]) best = i;
    out[best - 1][1] = out[best][1];
    out.splice(best, 1);
  }
  return out;
}

/// The part of the spans inside [fromMs, toMs).
export function clipSpans(spans: readonly Span[], fromMs: number, toMs: number): Span[] {
  return spans.flatMap(([a, b]): Span[] => {
    const s = Math.max(a, fromMs), e = Math.min(b, toMs);
    return e > s ? [[s, e]] : [];
  });
}

/// Spread `usd` over the spans by how long each part of them lasted, in
/// quarter hours (so a viewer in a :30 or :45 zone still gets the right
/// hour), keeping only what falls in [fromMs, toMs). Each piece is placed at
/// its middle. No time in the spans: nothing comes back.
export function spreadOverSpans(usd: number, spans: readonly Span[], fromMs: number, toMs: number): Array<{ at: number; costUSD: number }> {
  const total = spans.reduce((n, [a, b]) => n + Math.max(0, b - a), 0);
  if (!(usd > 0) || !(total > 0)) return [];
  const Q = HOUR_MS / 4;
  const out: Array<{ at: number; costUSD: number }> = [];
  for (const [a, b] of spans) {
    for (let s = a; s < b;) {
      const e = Math.min(b, (Math.floor(s / Q) + 1) * Q);
      const at = s + (e - s) / 2;
      if (at >= fromMs && at < toMs) out.push({ at, costUSD: (usd * (e - s)) / total });
      s = e;
    }
  }
  return out;
}

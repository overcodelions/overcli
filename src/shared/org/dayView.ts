// One day of an org's workers, hour by hour: the Reports Day view.
//
// The spend report answers "how much, on what" over days and months. This
// answers "what happened today": which hour was busiest (most agent time),
// which cost the most, when it was quiet, and the runs, asks and answers in
// order. The two often differ: a morning of cheap Slack answers is busy, one
// long review on a large model is dear.

import type { Span } from '../flows/costHours';
import { SPEND_SOURCES, spendDayWindow, type RunTrace, type SpendSource } from './spendView';

/// A worker run as the day sees it (`runSummaryLog.workerDayActivity`).
export interface DayRun {
  id: string;
  workerId: string;
  /// The flow's name.
  name: string;
  startedAt?: number;
  endedAt: number;
  /// False: it was aborted or failed.
  completed: boolean;
  /// Its whole cost, in the day or not.
  totalUSD: number;
  pullRequests: number;
  parentOrchestrationId?: string;
  /// When it was working, inside the window.
  spans: Span[];
  /// Its cost inside the window, by when it was spent. `exact` is false for
  /// cost from before hours were kept, spread over its working time.
  costs: Array<{ at: number; costUSD: number; exact: boolean }>;
}

/// A priced turn outside a run: an answer, planning, a team's turn.
export interface DayTurn {
  id: string;
  workerId: string;
  kind: string;
  at: number;
  costUSD: number;
}

export interface DayActivity {
  runs: DayRun[];
  turns: DayTurn[];
}

/// Someone asking a worker something.
export interface DayAsk {
  workerId: string;
  by: string;
  via?: string;
  text: string;
  at: number;
  failed?: boolean;
}

export interface DayHour {
  /// 0–23 in the viewer's day.
  hour: number;
  costUSD: number;
  /// Where it came from, in `SPEND_SOURCES` order, only sources with any.
  bySource: Array<{ source: SpendSource; costUSD: number }>;
  /// Largest first.
  byWorker: Array<{ workerId: string; costUSD: number }>;
  /// Every worker's working time in the hour added up: can pass an hour.
  activeMs: number;
  runsStarted: number;
  runsEnded: number;
  turns: number;
  asks: number;
  /// The timeline's rows in the hour, all of them, by what they are (a
  /// failed run or ask counts under `failed` as well): the list says how
  /// many more there are than it was sent.
  events: { total: number; runs: number; asks: number; answers: number; failed: number };
}

export type DayEventKind = 'started' | 'finished' | 'failed' | 'asked' | 'turns';

export interface DayEvent {
  at: number;
  kind: DayEventKind;
  workerId: string;
  source: SpendSource;
  /// The flow's name for a run, what was asked for an ask.
  title?: string;
  by?: string;
  via?: string;
  costUSD?: number;
  runId?: string;
  pullRequests?: number;
  /// Turns: how many in the hour.
  count?: number;
  /// A finished or failed run: when it started, which may be the day before.
  startedAt?: number;
  /// An ask the worker couldn't answer.
  failed?: boolean;
}

export interface DaySummary {
  date: string;
  fromMs: number;
  toMs: number;
  totalUSD: number;
  /// Of the total, what was spread over working time (spent before hours were kept).
  estimatedUSD: number;
  hours: DayHour[];
  /// The hour with the most agent time (else the most going on); null: a day with nothing.
  busiest: number | null;
  /// The hour that cost the most; null: nothing spent.
  costliest: number | null;
  /// The longest stretch of two hours or more with nothing going on, up to
  /// now: [from, to) in hours.
  quiet: { from: number; to: number } | null;
  counts: { runs: number; started: number; finished: number; failed: number; turns: number; asks: number; pullRequests: number };
  /// Largest spend first.
  byWorker: Array<{ workerId: string; costUSD: number; activeMs: number; runs: number; turns: number }>;
  /// The day's costliest runs, what they spent inside it.
  topRuns: Array<{ id: string; workerId: string; name: string; costUSD: number; at: number; source: SpendSource; by?: string }>;
  /// Oldest first: each hour's first `MAX_HOUR_EVENTS`, so a busy morning
  /// never pushes the evening off the list (`hours[].events` has the full
  /// counts). With `onlyHour`, every row of that hour, up to `MAX_ONE_HOUR_EVENTS`.
  events: DayEvent[];
}

const HOUR_MS = 3_600_000;
const TOP_RUNS = 5;
export const MAX_HOUR_EVENTS = 60;
export const MAX_ONE_HOUR_EVENTS = 2000;

/// Which of the timeline's groups an event is in.
export function eventGroup(e: DayEvent): 'runs' | 'asks' | 'answers' {
  return e.kind === 'asked' ? 'asks' : e.kind === 'turns' ? 'answers' : 'runs';
}
export const eventFailed = (e: DayEvent): boolean => e.kind === 'failed' || !!e.failed;

/// The day's hours from its runs, turns and asks, for the workers `include`
/// lets through. `tzOffsetMin` is as `Date#getTimezoneOffset` gives it.
/// `now` stops the quiet stretch at the current hour on today. `onlyHour`
/// sends that hour's whole list instead of every hour's first rows. Null:
/// not a real date.
export function summarizeDay(
  activity: DayActivity,
  asks: readonly DayAsk[],
  opts: { date: string; tzOffsetMin: number; trace: (r: { id?: string; parentOrchestrationId?: string }) => RunTrace; include?: (workerId: string) => boolean; now?: number; onlyHour?: number },
): DaySummary | null {
  const win = spendDayWindow(opts.date, opts.date, opts.tzOffsetMin);
  if (!win) return null;
  const { fromMs, toMs } = win;
  const n = Math.round((toMs - fromMs) / HOUR_MS);
  const inDay = (at: number | undefined): at is number => at !== undefined && at >= fromMs && at < toMs;
  const hourOf = (at: number) => Math.min(n - 1, Math.floor((at - fromMs) / HOUR_MS));
  const ok = opts.include ?? (() => true);
  const hours = Array.from({ length: n }, (_, hour) => ({ hour, costUSD: 0, sources: new Map<SpendSource, number>(), workers: new Map<string, number>(), activeMs: 0, runsStarted: 0, runsEnded: 0, turns: 0, asks: 0 }));
  const workers = new Map<string, DaySummary['byWorker'][number]>();
  const worker = (id: string) => {
    const w = workers.get(id) ?? { workerId: id, costUSD: 0, activeMs: 0, runs: 0, turns: 0 };
    workers.set(id, w);
    return w;
  };
  const charge = (at: number, workerId: string, source: SpendSource, usd: number) => {
    const h = hours[hourOf(at)];
    h.costUSD += usd;
    h.sources.set(source, (h.sources.get(source) ?? 0) + usd);
    h.workers.set(workerId, (h.workers.get(workerId) ?? 0) + usd);
    worker(workerId).costUSD += usd;
  };
  const events: DayEvent[] = [];
  const topRuns: DaySummary['topRuns'] = [];
  const counts = { runs: 0, started: 0, finished: 0, failed: 0, turns: 0, asks: 0, pullRequests: 0 };
  let totalUSD = 0, estimatedUSD = 0;

  for (const r of activity.runs) {
    if (!ok(r.workerId)) continue;
    const t = opts.trace(r);
    const by = t.by ? { by: t.by } : {};
    let spent = 0, firstAt = Infinity;
    for (const c of r.costs) {
      if (!inDay(c.at) || !(c.costUSD > 0)) continue;
      charge(c.at, r.workerId, t.source, c.costUSD);
      spent += c.costUSD;
      if (!c.exact) estimatedUSD += c.costUSD;
      firstAt = Math.min(firstAt, c.at);
    }
    totalUSD += spent;
    for (const [a, b] of r.spans) {
      for (let s = Math.max(a, fromMs); s < Math.min(b, toMs);) {
        const e = Math.min(b, toMs, fromMs + (hourOf(s) + 1) * HOUR_MS);
        hours[hourOf(s)].activeMs += e - s;
        worker(r.workerId).activeMs += e - s;
        s = e;
      }
    }
    counts.runs++;
    worker(r.workerId).runs++;
    if (spent > 0) topRuns.push({ id: r.id, workerId: r.workerId, name: r.name, costUSD: spent, at: firstAt, source: t.source, ...by });
    // One row a run: where it ended, with when it started; a run that
    // started today and ends another day is a row where it started.
    const startIn = inDay(r.startedAt), endIn = inDay(r.endedAt);
    if (startIn) {
      counts.started++;
      hours[hourOf(r.startedAt!)].runsStarted++;
    }
    if (endIn) {
      hours[hourOf(r.endedAt)].runsEnded++;
      if (r.completed) counts.finished++;
      else counts.failed++;
      counts.pullRequests += r.pullRequests;
      events.push({ at: r.endedAt, kind: r.completed ? 'finished' : 'failed', workerId: r.workerId, source: t.source, title: r.name, runId: r.id, costUSD: r.totalUSD, ...(r.startedAt !== undefined ? { startedAt: r.startedAt } : {}), ...(r.pullRequests ? { pullRequests: r.pullRequests } : {}), ...by });
    } else if (startIn) {
      events.push({ at: r.startedAt!, kind: 'started', workerId: r.workerId, source: t.source, title: r.name, runId: r.id, ...by });
    }
  }

  // Answers and planning: one line per worker per hour, or a busy Slack
  // morning is a hundred lines.
  const turnGroups = new Map<string, DayEvent>();
  for (const t of activity.turns) {
    if (!ok(t.workerId) || !inDay(t.at)) continue;
    const source = opts.trace(t).source;
    if (t.costUSD > 0) {
      charge(t.at, t.workerId, source, t.costUSD);
      totalUSD += t.costUSD;
    }
    const h = hourOf(t.at);
    hours[h].turns++;
    counts.turns++;
    worker(t.workerId).turns++;
    const key = `${h}:${t.workerId}`;
    const g = turnGroups.get(key) ?? { at: t.at, kind: 'turns' as const, workerId: t.workerId, source, count: 0, costUSD: 0 };
    g.count! += 1;
    g.costUSD! += t.costUSD;
    turnGroups.set(key, g);
  }
  events.push(...turnGroups.values());

  for (const a of asks) {
    if (!ok(a.workerId) || !inDay(a.at)) continue;
    hours[hourOf(a.at)].asks++;
    counts.asks++;
    const source: SpendSource = a.via === 'mcp' || a.via === 'slack' || a.via === 'trigger' ? a.via : 'console';
    events.push({ at: a.at, kind: 'asked', workerId: a.workerId, source, title: a.text.trim().slice(0, 160), by: a.by, ...(a.via ? { via: a.via } : {}), ...(a.failed ? { failed: true } : {}) });
  }

  events.sort((x, y) => x.at - y.at);
  const tally = hours.map(() => ({ total: 0, runs: 0, asks: 0, answers: 0, failed: 0 }));
  const sent = new Map<number, number>();
  const shown = events.filter((e) => {
    const h = hourOf(e.at);
    const t = tally[h];
    t.total++;
    t[eventGroup(e)]++;
    if (eventFailed(e)) t.failed++;
    if (opts.onlyHour !== undefined) return h === opts.onlyHour && t.total <= MAX_ONE_HOUR_EVENTS;
    sent.set(h, (sent.get(h) ?? 0) + 1);
    return sent.get(h)! <= MAX_HOUR_EVENTS;
  });
  const out: DayHour[] = hours.map((h) => ({
    hour: h.hour,
    costUSD: h.costUSD,
    bySource: SPEND_SOURCES.flatMap((source) => (h.sources.has(source) ? [{ source, costUSD: h.sources.get(source)! }] : [])),
    byWorker: [...h.workers].map(([workerId, costUSD]) => ({ workerId, costUSD })).sort((a, b) => b.costUSD - a.costUSD),
    activeMs: h.activeMs,
    runsStarted: h.runsStarted,
    runsEnded: h.runsEnded,
    turns: h.turns,
    asks: h.asks,
    events: tally[h.hour],
  }));
  return {
    date: opts.date,
    fromMs,
    toMs,
    totalUSD,
    estimatedUSD,
    hours: out,
    busiest: busiestHour(out),
    costliest: argMax(out, (h) => h.costUSD, 0.005),
    quiet: quietStretch(out, opts.now === undefined || opts.now >= toMs ? n : opts.now < fromMs ? 0 : hourOf(opts.now)),
    counts,
    byWorker: [...workers.values()].sort((a, b) => b.costUSD - a.costUSD || b.activeMs - a.activeMs),
    topRuns: topRuns.sort((a, b) => b.costUSD - a.costUSD).slice(0, TOP_RUNS),
    events: shown,
  };
}

const goingOn = (h: DayHour) => h.runsStarted + h.runsEnded + h.turns + h.asks;

/// Most agent time; with none anywhere, the most going on.
function busiestHour(hours: readonly DayHour[]): number | null {
  return argMax(hours, (h) => h.activeMs, 0) ?? argMax(hours, goingOn, 0);
}

/// The first hour with the highest score above `min`, or null.
function argMax(hours: readonly DayHour[], score: (h: DayHour) => number, min: number): number | null {
  let best: number | null = null;
  for (const h of hours) if (score(h) > min && (best === null || score(h) > score(hours[best]))) best = h.hour;
  return best;
}

/// The longest run of hours before `upTo` with no spend, no working time and
/// nothing started, ended or asked; two hours at least.
function quietStretch(hours: readonly DayHour[], upTo: number): { from: number; to: number } | null {
  let best: { from: number; to: number } | null = null;
  let start = -1;
  for (let i = 0; i <= upTo; i++) {
    const still = i < upTo && hours[i].costUSD < 0.005 && hours[i].activeMs === 0 && goingOn(hours[i]) === 0;
    if (still && start < 0) start = i;
    if (!still && start >= 0) {
      if (i - start >= 2 && (!best || i - start > best.to - best.from)) best = { from: start, to: i };
      start = -1;
    }
  }
  return best;
}

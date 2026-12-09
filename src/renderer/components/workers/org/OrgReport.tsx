// overgo's Report: was the org's crew worth it?
//
// The same question the local Report asks of this Mac's workers, asked of the
// org server's: the answer first, in one sentence (what they delivered, what
// it cost, how much of it was useful), then the working: delivered and spend
// day by day, each on its own chart, and every worker in a row, with cost per
// delivery flagged when it runs past twice the crew's own median.
//
// Everything comes from the server's own report (/api/report: counts, cost,
// pull requests, the window before for comparison, only the workers you can
// see) and its work log (/api/work: the ratings). Nothing is added up here
// that the server didn't count.

import { useEffect, useMemo, useState } from 'react';
import type { OrgServerStatus } from '@shared/types';
import { money, orgCall, useOrgTab, type OrgWorkItem } from './orgTabStore';

type Range = '7' | '30' | 'month';
const RANGES: Array<[Range, string]> = [['7', '7 days'], ['30', '30 days'], ['month', 'This month']];

interface Day {
  day: string;
  itemsDone: number;
  costUSD: number;
}

/// One row of the server's report (OrgReportRow): only what this page reads.
interface Row {
  workerId: string;
  name: string;
  itemsDone: number;
  itemsFailed: number;
  costUSD: number;
  pullRequests: number;
  budgetUSDPerMonth: number;
  youManage: boolean;
}

interface ServerReport {
  byWorker: Row[];
  totals: { itemsDone: number; itemsFailed: number; costUSD: number; pullRequests: number };
  daily: Day[];
  prior?: { itemsDone: number; costUSD: number };
}

type Loaded = { server: OrgServerStatus; report?: ServerReport; work: OrgWorkItem[]; error?: string };

export function OrgReport() {
  const servers = useOrgTab((s) => s.servers);
  const filter = useOrgTab((s) => s.filter);
  const select = useOrgTab((s) => s.select);
  const [range, setRange] = useState<Range>('30');
  const [loaded, setLoaded] = useState<Loaded[] | null>(null);
  const shown = useMemo(() => servers.filter((s) => s.tokenConfigured && (filter === 'all' || s.id === filter)), [servers, filter]);

  useEffect(() => {
    let live = true;
    setLoaded(null);
    // This month counts as many days back as today's date: the work log is
    // asked for the same window, so the ratings match the counts.
    const days = range === 'month' ? new Date().getDate() : Number(range);
    void Promise.all(
      shown.map(async (server): Promise<Loaded> => {
        const [r, w] = await Promise.all([
          orgCall(server.id, 'GET', `/api/report?days=${range}`),
          orgCall(server.id, 'GET', `/api/work?days=${days}&limit=${WORK_LIMIT}`),
        ]);
        const work = w.ok ? (Array.isArray(w.data) ? w.data : (w.data as { items?: OrgWorkItem[] }).items ?? []) : [];
        if (!r.ok) return { server, work, error: r.error };
        const d = r.data as { report?: ServerReport; prior?: ServerReport['prior'] };
        if (!d?.report) return { server, work, error: 'This server sent no report.' };
        return { server, work, report: { ...d.report, ...(d.prior ? { prior: d.prior } : {}) } };
      }),
    ).then((x) => live && setLoaded(x));
    return () => {
      live = false;
    };
  }, [range, shown.map((s) => s.id).join(',')]);

  const view = useMemo(() => (loaded ? summarize(loaded) : null), [loaded]);
  const span = range === 'month' ? 'this month' : `the last ${range} days`;
  const priorSpan = range === 'month' ? 'the same days last month' : `the ${range} days before`;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-8 pb-12 pt-7">
      <header className="flex flex-wrap items-center gap-3">
        <div className="min-w-[240px] flex-1">
          <div className="text-xs text-ink-faint">
            <span className="font-semibold uppercase tracking-widest text-accent">overgo</span>
            {shown.length === 1 && shown[0].name ? ` · ${shown[0].name}` : ''} · Report
          </div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink">Was the crew worth it?</h1>
        </div>
        <div role="group" aria-label="Range" className="flex gap-0.5 rounded-lg bg-card p-0.5">
          {RANGES.map(([id, l]) => (
            <button key={id} aria-pressed={range === id} onClick={() => setRange(id)} className={'rounded-md px-3 py-1 text-xs ' + (range === id ? 'bg-surface text-ink shadow-sm' : 'text-ink-muted hover:text-ink')}>
              {l}
            </button>
          ))}
        </div>
      </header>

      {loaded?.filter((l) => l.error).map((l) => (
        <div key={l.server.id} role="alert" className="mt-4 rounded-md border border-red-400/40 bg-red-500/5 px-3 py-2 text-xs text-red-700 dark:text-red-300">
          <span className="font-medium">{l.server.name ?? l.server.url}:</span> {l.error}
        </div>
      ))}

      {!view ? (
        <div className="mt-6 text-sm text-ink-muted">{shown.length ? 'Asking your org servers…' : 'Sign in to an org to see its report.'}</div>
      ) : (
        <>
          <p className="mt-5 max-w-4xl text-lg leading-relaxed text-ink">
            {view.delivered === 0 ? (
              <>Nothing was delivered in {span}.</>
            ) : (
              <>
                In {span}, <b>{view.busy} {view.busy === 1 ? 'worker' : 'workers'}</b> delivered <b>{view.delivered} {view.delivered === 1 ? 'thing' : 'things'}</b> for <b>{money(view.cost)}</b>, about <b>{money(view.cost / view.delivered)} each</b>.{' '}
                {view.rated ? (
                  <>{view.rated} of them {view.rated === 1 ? 'was' : 'were'} rated{view.ratingsCapped ? ` (counting each server’s newest ${WORK_LIMIT})` : ''}; <b>{Math.round((view.useful / view.rated) * 100)}% were useful</b>.</>
                ) : (
                  <>None rated yet: rating what they deliver is how they learn.</>
                )}{' '}
                {view.failed ? `${view.failed} failed` : 'None failed'}
                {view.prs ? `, and their runs opened ${view.prs} pull ${view.prs === 1 ? 'request' : 'requests'}` : ''}.
              </>
            )}
            {view.prior && view.prior.itemsDone > 0 && (
              <span className="mt-1 block text-sm text-ink-muted">
                {change(view.delivered, view.prior.itemsDone)} delivered and {change(view.cost, view.prior.costUSD)} spent against {priorSpan}.
              </span>
            )}
          </p>

          <section aria-label="Day by day" className="mt-6 grid grid-cols-[repeat(auto-fit,minmax(360px,1fr))] gap-4">
            <Bars title="Delivered per day" sub={`${view.delivered} in all`} days={view.daily} value={(d) => d.itemsDone} format={(n) => String(n)} />
            <Bars title="Spend per day" sub={`${money(view.cost)} in all`} days={view.daily} value={(d) => d.costUSD} format={money} />
          </section>

          <section className="mt-7">
            <div className="mb-2.5 flex flex-wrap items-baseline gap-2">
              <h2 className="text-sm font-semibold text-ink">By worker</h2>
              {view.median > 0 && <span className="text-xs text-ink-faint">cost per delivery is flagged past twice the crew’s median ({money(view.median)})</span>}
            </div>
            <div className="overflow-x-auto rounded-xl border border-card">
              <table className="w-full min-w-[820px] border-collapse text-sm tabular-nums">
                <thead>
                  <tr className="bg-card text-left text-[11px] uppercase tracking-wider text-ink-faint">
                    <th className="px-4 py-2 font-medium">Worker</th>
                    <th className="px-3 py-2 text-right font-medium">Delivered</th>
                    <th className="px-3 py-2 text-right font-medium">Failed</th>
                    <th className="px-3 py-2 text-right font-medium">PRs</th>
                    <th className="px-3 py-2 text-right font-medium">Useful</th>
                    <th className="px-3 py-2 text-right font-medium">$ / delivery</th>
                    <th className="px-4 py-2 text-right font-medium">Spent</th>
                  </tr>
                </thead>
                <tbody>
                  {view.rows.map((r) => {
                    const per = r.row.itemsDone ? r.row.costUSD / r.row.itemsDone : null;
                    const flagged = per !== null && view.median > 0 && view.rows.length >= 3 && per > view.median * 2;
                    return (
                      <tr key={`${r.server.id}/${r.row.workerId}`} className="border-t border-card hover:bg-card/60">
                        <td className="px-4 py-2">
                          <button onClick={() => select({ serverId: r.server.id, workerId: r.row.workerId })} className="text-left font-medium text-ink hover:underline">
                            {r.row.name}
                          </button>
                          {view.many && <span className="ml-1.5 text-[10px] text-ink-faint">{r.server.name ?? r.server.url}</span>}
                        </td>
                        <td className="px-3 py-2 text-right text-ink">{r.row.itemsDone}</td>
                        <td className={'px-3 py-2 text-right ' + (r.row.itemsFailed ? 'text-ink' : 'text-ink-faint')}>{r.row.itemsFailed}</td>
                        <td className={'px-3 py-2 text-right ' + (r.row.pullRequests ? 'text-ink' : 'text-ink-faint')}>{r.row.pullRequests || '—'}</td>
                        <td className="px-3 py-2 text-right text-ink">{r.rated ? `${Math.round((r.useful / r.rated) * 100)}%` : <span className="text-ink-faint">—</span>}</td>
                        <td className={'px-3 py-2 text-right ' + (flagged ? 'font-semibold text-amber-700 dark:text-amber-300' : 'text-ink')} title={flagged ? 'More than twice the crew’s median' : undefined}>
                          {per === null ? <span className="text-ink-faint">—</span> : money(per)}
                          {flagged && <span className="sr-only"> (more than twice the median)</span>}
                        </td>
                        <td className="px-4 py-2 text-right text-ink">
                          {money(r.row.costUSD)}
                          {r.row.budgetUSDPerMonth > 0 && <span className="ml-1 text-[11px] text-ink-faint">of {money(r.row.budgetUSDPerMonth)}/mo</span>}
                        </td>
                      </tr>
                    );
                  })}
                  {!view.rows.length && (
                    <tr>
                      <td colSpan={7} className="px-4 py-3 text-ink-muted">No worker you can see ran in {span}.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}

/// "▲ 18% more" / "▼ 4% less" / "the same", against the window before.
function change(now: number, before: number): string {
  if (!before) return 'more';
  const pct = Math.round(((now - before) / before) * 100);
  if (pct === 0) return 'the same amount';
  return pct > 0 ? `▲ ${pct}% more` : `▼ ${-pct}% less`;
}

/// The most work a server sends in one answer (its own ceiling). A window
/// with more than this has only its newest counted for ratings, and the page
/// says so.
const WORK_LIMIT = 200;

/// Every server's report as one: rows side by side, days added up by date.
export function summarize(loaded: Loaded[]) {
  const ratings = new Map<string, { rated: number; useful: number }>();
  for (const l of loaded) {
    for (const item of l.work) {
      if (!item.rating) continue;
      const key = `${l.server.id}/${item.workerId}`;
      const r = ratings.get(key) ?? { rated: 0, useful: 0 };
      r.rated++;
      if (item.rating.useful) r.useful++;
      ratings.set(key, r);
    }
  }
  const rows = loaded
    .flatMap((l) => (l.report?.byWorker ?? []).map((row) => ({ server: l.server, row, ...(ratings.get(`${l.server.id}/${row.workerId}`) ?? { rated: 0, useful: 0 }) })))
    .filter((r) => r.row.itemsDone || r.row.itemsFailed || r.row.costUSD)
    .sort((a, b) => b.row.itemsDone - a.row.itemsDone || b.row.costUSD - a.row.costUSD);
  const byDay = new Map<string, Day>();
  for (const l of loaded) {
    for (const d of l.report?.daily ?? []) {
      const x = byDay.get(d.day) ?? { day: d.day, itemsDone: 0, costUSD: 0 };
      x.itemsDone += d.itemsDone;
      x.costUSD += d.costUSD;
      byDay.set(d.day, x);
    }
  }
  const sum = (f: (r: ServerReport) => number) => loaded.reduce((n, l) => n + (l.report ? f(l.report) : 0), 0);
  const withPrior = loaded.filter((l) => l.report?.prior);
  const per = rows.filter((r) => r.row.itemsDone > 0).map((r) => r.row.costUSD / r.row.itemsDone).sort((a, b) => a - b);
  const median = per.length ? (per.length % 2 ? per[(per.length - 1) / 2] : (per[per.length / 2 - 1] + per[per.length / 2]) / 2) : 0;
  return {
    many: loaded.length > 1,
    rows,
    daily: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
    delivered: sum((r) => r.totals.itemsDone),
    failed: sum((r) => r.totals.itemsFailed),
    cost: sum((r) => r.totals.costUSD),
    prs: sum((r) => r.totals.pullRequests ?? 0),
    busy: rows.filter((r) => r.row.itemsDone > 0).length,
    rated: rows.reduce((n, r) => n + r.rated, 0),
    useful: rows.reduce((n, r) => n + r.useful, 0),
    ratingsCapped: loaded.some((l) => l.work.length >= WORK_LIMIT),
    median,
    prior: withPrior.length === loaded.length && withPrior.length
      ? { itemsDone: withPrior.reduce((n, l) => n + l.report!.prior!.itemsDone, 0), costUSD: withPrior.reduce((n, l) => n + l.report!.prior!.costUSD, 0) }
      : null,
  };
}

/// One measure, a bar a day, on its own axis. Hover a bar for its day.
function Bars({ title, sub, days, value, format }: { title: string; sub: string; days: Day[]; value: (d: Day) => number; format: (n: number) => string }) {
  const max = Math.max(0, ...days.map(value));
  const label = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const ticks = days.length > 2 ? [days[0], days[Math.floor(days.length / 2)], days[days.length - 1]] : days;
  return (
    <div className="rounded-xl border border-card bg-card p-4">
      <div className="flex items-baseline gap-2">
        <span className="text-sm font-semibold text-ink">{title}</span>
        <span className="text-xs text-ink-faint">{sub}</span>
      </div>
      <div className="mt-3 flex gap-2">
        <div className="flex h-28 w-10 flex-col justify-between text-right text-[10px] text-ink-faint">
          <span>{max ? format(max) : ''}</span>
          <span>0</span>
        </div>
        <div className="flex h-28 flex-1 items-end gap-[2px] border-b border-card-strong" role="img" aria-label={`${title}: ${days.map((d) => `${label(d.day)} ${format(value(d))}`).join(', ')}`}>
          {days.map((d) => {
            const v = value(d);
            return (
              <span
                key={d.day}
                title={`${label(d.day)}: ${format(v)}`}
                className="flex-1 rounded-t-[3px] bg-accent/80 hover:bg-accent"
                style={{ height: max ? `${Math.max(v > 0 ? 2 : 0, (v / max) * 100)}%` : 0 }}
              />
            );
          })}
        </div>
      </div>
      <div className="mt-1 flex justify-between pl-12 text-[10px] text-ink-faint">
        {ticks.map((d) => (
          <span key={d.day}>{label(d.day)}</span>
        ))}
      </div>
    </div>
  );
}

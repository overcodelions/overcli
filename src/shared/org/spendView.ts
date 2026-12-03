// Who a worker's month went on. A run's cost is charged to the worker that ran
// it. Here each run is traced back to why it ran: someone's ask, or a team task
// someone gave. What can't be traced is its own schedule, its manager's own
// work, or a run from before runs recorded where they came from.

/// One finished run's cost, from the run summaries.
export interface RunCost {
  id: string;
  workerId: string;
  costUSD: number;
  parentOrchestrationId?: string;
}

export interface SpendAsk {
  workerId: string;
  orchestrationId?: string;
  by: string;
  slackUserId?: string;
  /// Where it was asked: the console, Slack, a desktop's MCP tools, a trigger.
  via?: string;
}

/// Where a run's cost came from: how the ask that started it arrived, a team's
/// task, or nothing traceable (its schedule, its manager's own work).
export type SpendSource = 'mcp' | 'slack' | 'console' | 'trigger' | 'team' | 'other';

export const SPEND_SOURCES: readonly SpendSource[] = ['mcp', 'slack', 'console', 'trigger', 'team', 'other'];

const sourceOfVia = (via: string | undefined): SpendSource =>
  via === 'mcp' || via === 'slack' || via === 'trigger' ? via : 'console';

export interface SpendTeamRun {
  runId: string;
  teamName: string;
  by?: string;
  slackUserId?: string;
}

export interface WorkerUser {
  /// A person, or a team's task on behalf of one.
  label: string;
  by: string;
  slackUserId?: string;
  spentUSD: number;
  /// The same spend by where it was asked, only the sources that have any.
  bySource: Partial<Record<SpendSource, number>>;
  /// Set when it was a team's task, given by this person.
  teamName?: string;
}

/// Who a run is charged to and where it came from, traced through the ask
/// that launched it or the team task it was part of.
export interface RunTrace {
  source: SpendSource;
  by?: string;
  slackUserId?: string;
  teamName?: string;
}

/// A tracer for runs: by id, then by the batch an ask launched.
export function runTracer(asks: readonly SpendAsk[], teamRuns: readonly SpendTeamRun[]): (r: { id?: string; parentOrchestrationId?: string }) => RunTrace {
  const askBy = new Map<string, SpendAsk>();
  for (const a of asks) if (a.orchestrationId) askBy.set(a.orchestrationId, a);
  const teamBy = new Map(teamRuns.map((t) => [t.runId, t]));
  return (r) => {
    const team = r.id ? teamBy.get(r.id) : undefined;
    if (team) return { source: 'team', teamName: team.teamName, ...(team.by ? { by: team.by } : {}), ...(team.slackUserId ? { slackUserId: team.slackUserId } : {}) };
    const ask = r.parentOrchestrationId ? askBy.get(r.parentOrchestrationId) : undefined;
    if (ask) return { source: sourceOfVia(ask.via), by: ask.by, ...(ask.slackUserId ? { slackUserId: ask.slackUserId } : {}) };
    return { source: 'other' };
  };
}

const personKey = (p: { by: string; slackUserId?: string }) => p.slackUserId ?? `name:${p.by.trim().toLowerCase()}`;

/// Each worker's month by who caused it, biggest first. Runs traced to nobody
/// aren't listed: they're what's left of the worker's total.
export function usersByWorker(runs: readonly RunCost[], asks: readonly SpendAsk[], teamRuns: readonly SpendTeamRun[]): Map<string, WorkerUser[]> {
  return usersByWorkerTraced(runs, runTracer(asks, teamRuns));
}

/// What one person has cost one worker this month, across their asks and the
/// team tasks they gave.
export function personSpendOn(users: readonly WorkerUser[] | undefined, person: { name: string; slackUserId?: string }): number {
  const key = personKey({ by: person.name, slackUserId: person.slackUserId });
  return (users ?? []).filter((u) => personKey(u) === key).reduce((sum, u) => sum + u.spentUSD, 0);
}

/// What each person has cost workers they don't answer for this month, by
/// Slack id: the total, and each such worker biggest first. `managerOf` names
/// the Slack id a worker's spend is someone's own for.
export interface UseOfOthers {
  totalUSD: number;
  workers: Array<{ workerId: string; spentUSD: number; bySource: Partial<Record<SpendSource, number>> }>;
}

export function useOfOthers(users: ReadonlyMap<string, readonly WorkerUser[]>, managerOf: (workerId: string) => string | undefined): Map<string, UseOfOthers> {
  const out = new Map<string, Map<string, { spentUSD: number; bySource: Partial<Record<SpendSource, number>> }>>();
  for (const [workerId, rows] of users) {
    const boss = managerOf(workerId);
    for (const u of rows) {
      if (!u.slackUserId || u.slackUserId === boss) continue;
      const per = out.get(u.slackUserId) ?? new Map();
      const cell = per.get(workerId) ?? { spentUSD: 0, bySource: {} };
      cell.spentUSD += u.spentUSD;
      for (const [k, v] of Object.entries(u.bySource) as Array<[SpendSource, number]>) cell.bySource[k] = (cell.bySource[k] ?? 0) + v;
      per.set(workerId, cell);
      out.set(u.slackUserId, per);
    }
  }
  return new Map(
    [...out].map(([id, per]) => {
      const workers = [...per].map(([workerId, c]) => ({ workerId, ...c })).sort((a, b) => b.spentUSD - a.spentUSD);
      return [id, { totalUSD: workers.reduce((n, w) => n + w.spentUSD, 0), workers }];
    }),
  );
}

/// Where someone stands against the limit on a worker that isn't theirs.
export function limitState(spentUSD: number, limitUSD: number | null, alertAtPercent: number): 'ok' | 'warn' | 'stop' {
  if (limitUSD === null) return 'ok';
  if (spentUSD >= limitUSD) return 'stop';
  return alertAtPercent > 0 && spentUSD >= limitUSD * (alertAtPercent / 100) ? 'warn' : 'ok';
}

/// One manager's row on an org's budgets: what they've committed against what
/// they may, and what's been spent. Who has no Slack id has no allowance to set.
export interface ManagerBudget {
  name: string;
  slackUserId?: string;
  /// They answer to no allowance: an admin, or nobody the rule can name.
  exempt: boolean;
  allowanceUSD?: number;
  /// Set just for them, rather than the org's default.
  ownAllowance: boolean;
  capsUSD: number;
  spentUSD: number;
  paceUSD?: number;
  over: boolean;
  workerIds: string[];
}

/// Workers grouped by who answers for them, biggest commitment first.
export function managerBudgets(
  workers: ReadonlyArray<{ id: string; manager?: string; managerSlackUserId?: string; capUSD: number; spentUSD: number }>,
  rules: { allowanceFor(slackUserId: string): number; ownAllowance(slackUserId: string): boolean; isAdmin(slackUserId: string): boolean },
  now: number,
): ManagerBudget[] {
  const rows = new Map<string, ManagerBudget>();
  for (const w of workers) {
    const id = w.managerSlackUserId;
    const key = id ?? `name:${w.manager ?? ''}`;
    const exempt = !id || rules.isAdmin(id);
    const row = rows.get(key) ?? {
      name: w.manager ?? 'No manager',
      ...(id ? { slackUserId: id } : {}),
      exempt,
      ...(id && !exempt ? { allowanceUSD: rules.allowanceFor(id) } : {}),
      ownAllowance: !!id && rules.ownAllowance(id),
      capsUSD: 0,
      spentUSD: 0,
      over: false,
      workerIds: [],
    };
    row.capsUSD += w.capUSD;
    row.spentUSD += w.spentUSD;
    row.workerIds.push(w.id);
    rows.set(key, row);
  }
  return [...rows.values()]
    .map((r) => {
      const pace = paceFor(r.spentUSD, now);
      return { ...r, ...(pace !== null ? { paceUSD: pace } : {}), over: r.allowanceUSD !== undefined && r.capsUSD > r.allowanceUSD };
    })
    .sort((a, b) => b.capsUSD - a.capsUSD || a.name.localeCompare(b.name));
}

/// Where the month ends at this rate. Null in its first two days: a day's
/// spend says little about a month.
export function paceFor(spentUSD: number, now: number): number | null {
  const d = new Date(now);
  const start = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  const end = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
  const elapsed = now - start;
  if (elapsed < 2 * 86_400_000) return null;
  return spentUSD * ((end - start) / elapsed);
}

/// A run's cost and when it finished.
export interface DatedRunCost {
  workerId: string;
  costUSD: number;
  at: number;
  id?: string;
  parentOrchestrationId?: string;
  /// A flow run, or a turn outside one (an answer, planning).
  kind?: 'run' | 'turn';
  /// The flow's name for a run; the turn's kind for a turn.
  name?: string;
  /// The cost by model, where it was kept.
  models?: Record<string, number>;
}

export interface SpendDay {
  /// The viewer's calendar day, YYYY-MM-DD.
  date: string;
  totalUSD: number;
  /// Largest first.
  byWorker: Array<{ workerId: string; costUSD: number }>;
  /// Where it came from, in `SPEND_SOURCES` order, only sources with any.
  bySource: Array<{ source: SpendSource; costUSD: number }>;
}

/// The longest range the chart draws, in days.
export const MAX_SPEND_DAYS = 366;

const DAY_MS = 86_400_000;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

/// The instants a range of the viewer's days covers. `tzOffsetMin` is as
/// `Date#getTimezoneOffset` gives it: minutes behind UTC (New York is 300).
/// Null when the dates aren't real, run backwards or span too long.
export function spendDayWindow(from: string, to: string, tzOffsetMin: number): { fromMs: number; toMs: number; days: number } | null {
  if (!YMD.test(from) || !YMD.test(to) || !Number.isFinite(tzOffsetMin) || Math.abs(tzOffsetMin) > 14 * 60) return null;
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return null;
  if (new Date(a).toISOString().slice(0, 10) !== from || new Date(b).toISOString().slice(0, 10) !== to) return null;
  const days = Math.round((b - a) / DAY_MS) + 1;
  if (days > MAX_SPEND_DAYS) return null;
  const shift = tzOffsetMin * 60_000;
  return { fromMs: a + shift, toMs: b + DAY_MS + shift, days };
}

/// Spend per day over the range, every day present (a quiet day is zero).
/// `sourceOf` says where each run came from; without it, all is `other`.
export function spendByDay(runs: readonly DatedRunCost[], from: string, to: string, tzOffsetMin: number, sourceOf?: (r: DatedRunCost) => SpendSource): SpendDay[] {
  const win = spendDayWindow(from, to, tzOffsetMin);
  if (!win) return [];
  const start = Date.parse(`${from}T00:00:00Z`);
  const days = new Map<string, { workers: Map<string, number>; sources: Map<SpendSource, number> }>();
  const order: string[] = [];
  for (let i = 0; i < win.days; i++) {
    const d = new Date(start + i * DAY_MS).toISOString().slice(0, 10);
    order.push(d);
    days.set(d, { workers: new Map(), sources: new Map() });
  }
  for (const r of runs) {
    if (r.at < win.fromMs || r.at >= win.toMs) continue;
    const d = new Date(r.at - tzOffsetMin * 60_000).toISOString().slice(0, 10);
    const per = days.get(d);
    if (!per) continue;
    per.workers.set(r.workerId, (per.workers.get(r.workerId) ?? 0) + r.costUSD);
    const src = sourceOf?.(r) ?? 'other';
    per.sources.set(src, (per.sources.get(src) ?? 0) + r.costUSD);
  }
  return order.map((date) => {
    const per = days.get(date)!;
    const byWorker = [...per.workers].map(([workerId, costUSD]) => ({ workerId, costUSD })).sort((x, y) => y.costUSD - x.costUSD);
    const bySource = SPEND_SOURCES.flatMap((source) => (per.sources.has(source) ? [{ source, costUSD: per.sources.get(source)! }] : []));
    return { date, totalUSD: byWorker.reduce((n, w) => n + w.costUSD, 0), byWorker, bySource };
  });
}

/// One slice of a breakdown, biggest first.
export interface SpendSlice {
  key: string;
  costUSD: number;
  /// Runs and turns in it.
  count: number;
}

/// A range's spend, every way the Reports page splits it.
export interface SpendBreakdown {
  totalUSD: number;
  runs: number;
  turns: number;
  runsUSD: number;
  turnsUSD: number;
  byWorker: Array<{ workerId: string; spentUSD: number; runs: number; turns: number; bySource: Partial<Record<SpendSource, number>>; users: WorkerUser[]; otherUSD: number }>;
  /// By model; spend with no model kept is under the empty key.
  byModel: SpendSlice[];
  /// By process (flow), runs only.
  byFlow: SpendSlice[];
  /// By who asked; spend traced to no one is under the empty key.
  byPerson: Array<SpendSlice & { slackUserId?: string }>;
  /// The costliest runs in the range, what fell in it.
  topRuns: Array<{ id: string; workerId: string; name: string; costUSD: number; lastAt: number; source: SpendSource; by?: string }>;
}

const TOP_RUNS = 10;

/// Split a range's rows by worker, model, process, person and run.
export function spendBreakdown(rows: readonly DatedRunCost[], trace: (r: DatedRunCost) => RunTrace): SpendBreakdown {
  const add = (m: Map<string, SpendSlice>, key: string, usd: number, count = 1) => {
    const s = m.get(key) ?? { key, costUSD: 0, count: 0 };
    s.costUSD += usd;
    s.count += count;
    m.set(key, s);
  };
  const models = new Map<string, SpendSlice>();
  const flows = new Map<string, SpendSlice>();
  const people = new Map<string, SpendSlice & { slackUserId?: string }>();
  const workers = new Map<string, SpendBreakdown['byWorker'][number]>();
  const runs = new Map<string, SpendBreakdown['topRuns'][number]>();
  const runIdsByWorker = new Map<string, Set<string>>();
  let totalUSD = 0, runsUSD = 0, turnsUSD = 0, turns = 0;
  for (const r of rows) {
    if (!(r.costUSD > 0)) continue;
    const isTurn = r.kind === 'turn' || (r.id ?? '').startsWith('turn:');
    const t = trace(r);
    totalUSD += r.costUSD;
    // A run spread over several days is several rows but one run.
    const runKey = r.id ?? `${r.workerId}:${r.at}`;
    const firstOfRun = isTurn || !runs.has(runKey);
    if (isTurn) { turnsUSD += r.costUSD; turns += 1; } else runsUSD += r.costUSD;
    let split = 0;
    for (const [m, v] of Object.entries(r.models ?? {})) { add(models, m, v, firstOfRun ? 1 : 0); split += v; }
    if (r.costUSD - split > 0.000_001) add(models, '', r.costUSD - split, split ? 0 : firstOfRun ? 1 : 0);
    if (!isTurn) {
      add(flows, r.name || '', r.costUSD, firstOfRun ? 1 : 0);
      const run = runs.get(runKey) ?? { id: runKey, workerId: r.workerId, name: r.name || '', costUSD: 0, lastAt: 0, source: t.source, ...(t.by ? { by: t.by } : {}) };
      run.costUSD += r.costUSD;
      run.lastAt = Math.max(run.lastAt, r.at);
      runs.set(runKey, run);
    }
    const pKey = t.source === 'other' ? '' : t.slackUserId ?? `name:${(t.by ?? 'someone').trim().toLowerCase()}`;
    const person = people.get(pKey) ?? { key: pKey ? t.by ?? 'someone' : '', costUSD: 0, count: 0, ...(t.slackUserId ? { slackUserId: t.slackUserId } : {}) };
    person.costUSD += r.costUSD;
    person.count += firstOfRun ? 1 : 0;
    people.set(pKey, person);
    const w = workers.get(r.workerId) ?? { workerId: r.workerId, spentUSD: 0, runs: 0, turns: 0, bySource: {}, users: [], otherUSD: 0 };
    w.spentUSD += r.costUSD;
    if (isTurn) w.turns += 1;
    else {
      const ids = runIdsByWorker.get(r.workerId) ?? new Set<string>();
      if (!ids.has(runKey)) { ids.add(runKey); w.runs += 1; }
      runIdsByWorker.set(r.workerId, ids);
    }
    w.bySource[t.source] = (w.bySource[t.source] ?? 0) + r.costUSD;
    if (t.source === 'other') w.otherUSD += r.costUSD;
    workers.set(r.workerId, w);
  }
  const users = usersByWorkerTraced(rows, trace);
  for (const w of workers.values()) w.users = users.get(w.workerId) ?? [];
  const desc = <T extends { costUSD: number }>(xs: Iterable<T>) => [...xs].sort((a, b) => b.costUSD - a.costUSD);
  return {
    totalUSD,
    runs: runs.size,
    turns,
    runsUSD,
    turnsUSD,
    byWorker: [...workers.values()].sort((a, b) => b.spentUSD - a.spentUSD),
    byModel: desc(models.values()),
    byFlow: desc(flows.values()),
    byPerson: desc(people.values()),
    topRuns: desc(runs.values()).slice(0, TOP_RUNS),
  };
}

/// `usersByWorker` with a tracer already made.
function usersByWorkerTraced<R extends { workerId: string; costUSD: number; id?: string; parentOrchestrationId?: string }>(rows: readonly R[], trace: (r: R) => RunTrace): Map<string, WorkerUser[]> {
  const out = new Map<string, Map<string, WorkerUser>>();
  for (const r of rows) {
    const t = trace(r);
    if (t.source === 'other' || !(r.costUSD > 0)) continue;
    const by = t.by ?? 'someone';
    const who = { by, ...(t.slackUserId ? { slackUserId: t.slackUserId } : {}) };
    const key = t.teamName ? `team:${t.teamName}:${personKey(who)}` : personKey(who);
    const users = out.get(r.workerId) ?? new Map<string, WorkerUser>();
    const row = users.get(key) ?? { label: t.teamName ? `${t.teamName}, for ${by}` : by, ...who, ...(t.teamName ? { teamName: t.teamName } : {}), spentUSD: 0, bySource: {} };
    row.spentUSD += r.costUSD;
    row.bySource[t.source] = (row.bySource[t.source] ?? 0) + r.costUSD;
    users.set(key, row);
    out.set(r.workerId, users);
  }
  return new Map([...out].map(([id, users]) => [id, [...users.values()].sort((a, b) => b.spentUSD - a.spentUSD)]));
}

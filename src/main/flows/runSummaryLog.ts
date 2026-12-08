// All-time lightweight summary of every flow run that has ever reached a
// terminal state. The full `flow-runs/<id>.json` files are LRU-evicted by
// the runtime (artifacts, transcripts — the heavy stuff), but the Usage
// page wants accurate all-time totals. This append-only JSONL keeps one
// ~200-byte record per run forever so the totals never regress when an
// old run gets evicted.
//
// Bloat guards:
//   - one line per run id; we guard append on a Set built at first read
//   - read-time dedup by id (last write wins), so a duplicate line from a
//     crashed write doesn't double-count
//   - lazy compaction on first read: if the file is > 1 MB or carries
//     more lines than unique ids × 2, rewrite it deduped

import type { DatedRunCost } from '../../shared/org/spendView';
import fs from 'node:fs';
import path from 'node:path';
import { host } from '../host';
import { log } from '../diagnostics';
import { flowRunOwnerPath, type FlowRun } from '../../shared/flows/schema';
import { LANDED_ARTIFACT, pullRequestsOpened } from '../org/landBranches';
import { workerTurnCostsBetween } from './turnCostLog';
import { costDayEnd, costDaysBetween, type CostByDay } from '../../shared/flows/costDays';
import { activeSpans, clipSpans, costHoursBetween, spreadOverSpans, type CostByHour, type Span } from '../../shared/flows/costHours';
import type { DayActivity, DayRun } from '../../shared/org/dayView';

export interface RunSummary {
  id: string;
  flowId: string;
  flowName: string;
  completed: boolean;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  costUSD: number;
  wallClockMs: number;
  /// ms epoch when the run first reached `done`/`archived`.
  terminalAt: number;
  /// Set when a Worker shift launched the run — the key the per-worker
  /// budget rollup groups by.
  workerId?: string;
  /// The batch that launched it, which says why it ran: whose ask, for the
  /// "used by" on spend. Absent on lines written before this field existed.
  parentOrchestrationId?: string;
  /// The project/workspace root the run logically belongs to, per
  /// `flowRunOwnerPath`. A worktree/coordinator run's own `projectPath`
  /// is a throwaway directory, so without this the stats rollup can't
  /// attribute an evicted run to the project that launched it. Absent on
  /// lines written before this field existed.
  ownerPath?: string;
  /// When the run started: the Reports window counts a run by this.
  createdAt?: number;
  /// Pull requests the run opened (its landing note), so the Reports page
  /// still counts them once the run itself is evicted. The note lands after
  /// the run ends, so the line is written again when this changes. Absent on
  /// lines written before this field existed.
  pullRequestsOpened?: number;
  /// `costUSD` by the local day it was spent (`FlowRun.costByDay`), so a
  /// window counts only what was spent inside it. Absent on lines written
  /// before this field existed: those count whole, on `terminalAt`.
  costByDay?: CostByDay;
  /// `costUSD` by model (`FlowRun.costByModel`). Absent before it was kept.
  costByModel?: Record<string, number>;
  /// `costUSD` by UTC hour (`FlowRun.costByHour`). Absent before it was kept.
  costByHour?: CostByHour;
  /// When its steps were working (`costHours.activeSpans`): the Day view's
  /// busy hours, and where cost from before hours were kept is spread.
  activeSpans?: Span[];
}

const COMPACT_BYTES = 1024 * 1024;
const COMPACT_RATIO = 2;

function filePath(): string {
  try {
    return path.join(host().dataDir(), 'flow-run-summaries.jsonl');
  } catch {
    // Tests / CLI runs without Electron's `app`. Returning a path the
    // process can't write to is fine — the append wraps in try/catch.
    return path.join(process.cwd(), '.overcli-test-summaries.jsonl');
  }
}

/// Each logged run id, with the pull requests and cost its line carries:
/// either changing writes the line again.
interface Logged { prs: number; costUSD: number }
let summarizedIds: Map<string, Logged> | null = null;

function ensureIndex(): Map<string, Logged> {
  if (summarizedIds) return summarizedIds;
  const loaded = loadRunSummariesRaw();
  maybeCompact(loaded);
  summarizedIds = new Map();
  // Raw lines oldest first, so the last line for an id wins, as on load.
  for (const s of loaded) summarizedIds.set(s.id, { prs: s.pullRequestsOpened ?? 0, costUSD: s.costUSD });
  return summarizedIds;
}

function openedBy(run: FlowRun): number {
  return pullRequestsOpened(run.artifacts?.[LANDED_ARTIFACT]?.body ?? '');
}

export function summarizeRun(run: FlowRun): RunSummary | null {
  // Aborted runs count too: their tokens were spent all the same, and the
  // per-worker budget exists precisely for the worker whose runs keep
  // failing — a meter that only counts successes never stops that one.
  const isTerminal =
    run.state.kind === 'done' || run.state.kind === 'archived' || run.state.kind === 'aborted';
  if (!isTerminal) return null;
  const flowId = run.flowId || 'unknown';
  const flowName = run.flowSnapshot?.name || flowId;
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUSD = 0;
  let wallClockMs = 0;
  let terminalAt = run.createdAt ?? 0;
  for (const a of run.attempts ?? []) {
    turns += 1;
    if (a.usage) {
      inputTokens += a.usage.inputTokens;
      outputTokens += a.usage.outputTokens;
    }
    // costUSD on an attempt is the CLI's cumulative-per-conversation
    // snapshot, so the run's true cost is the MAX across attempts, not
    // the sum. Same rule the FlowImpact aggregator uses.
    if (typeof a.costUSD === 'number' && a.costUSD > costUSD) costUSD = a.costUSD;
    if (a.endedAt && a.startedAt && a.endedAt > a.startedAt) {
      wallClockMs += a.endedAt - a.startedAt;
      if (a.endedAt > terminalAt) terminalAt = a.endedAt;
    }
  }
  // The run's own total, accrued by increment as each turn reported, is the
  // whole-run figure (FlowRun.costUSD) and the one the runs list shows. An
  // attempt's figure is its CONVERSATION's running total, which counts
  // whatever that conversation spent before this run if it was resumed, so
  // the max of those is only the fallback for runs that predate the field.
  if (typeof run.costUSD === 'number' && run.costUSD > 0) costUSD = run.costUSD;
  const spans = activeSpans(run.attempts ?? []);
  return {
    id: run.id,
    flowId,
    flowName,
    completed: run.state.kind !== 'aborted',
    turns,
    inputTokens,
    outputTokens,
    costUSD,
    wallClockMs,
    terminalAt,
    workerId: run.workerId,
    ...(run.parentOrchestrationId ? { parentOrchestrationId: run.parentOrchestrationId } : {}),
    ownerPath: flowRunOwnerPath(run),
    ...(run.createdAt ? { createdAt: run.createdAt } : {}),
    pullRequestsOpened: openedBy(run),
    ...(run.costByDay && Object.keys(run.costByDay).length ? { costByDay: { ...run.costByDay } } : {}),
    ...(run.costByModel && Object.keys(run.costByModel).length ? { costByModel: { ...run.costByModel } } : {}),
    ...(run.costByHour && Object.keys(run.costByHour).length ? { costByHour: { ...run.costByHour } } : {}),
    ...(spans.length ? { activeSpans: spans } : {}),
  };
}

/// Idempotent. Appends a summary line for `run` if it isn't already in
/// the log. Callers wire this into the runs-store save path so terminal
/// runs are captured once per id, even across restarts — and once more when
/// its landing note arrives (after the run ended) or changes how many pull
/// requests it opened, or when it spends more after it ended (a follow-up
/// in its conversation), so that cost lands on the day it was spent. Load
/// keeps the last line per id.
export function appendRunSummary(run: FlowRun): void {
  const ids = ensureIndex();
  const logged = ids.get(run.id);
  if (logged !== undefined && logged.prs === openedBy(run) && (run.costUSD === undefined || logged.costUSD === run.costUSD)) return;
  const summary = summarizeRun(run);
  if (!summary) return;
  if (logged !== undefined && logged.prs === summary.pullRequestsOpened && logged.costUSD === summary.costUSD) return;
  try {
    fs.appendFileSync(filePath(), JSON.stringify(summary) + '\n', 'utf-8');
    ids.set(run.id, { prs: summary.pullRequestsOpened ?? 0, costUSD: summary.costUSD });
  } catch (err) {
    log('error', 'flows.appendRunSummary', `failed to append summary for ${run.id}`, err);
  }
}

/// Deduped, authoritative all-time list. Last write wins per id, so a
/// run that gets resaved (rare — only via a manual surgery) reflects the
/// latest snapshot rather than the first.
export function loadRunSummaries(): RunSummary[] {
  ensureIndex();
  const all = loadRunSummariesRaw();
  const byId = new Map<string, RunSummary>();
  for (const s of all) byId.set(s.id, s);
  return Array.from(byId.values());
}

/// What a run's line charges to [fromMs, toMs): the days of its cost that
/// fall in the window, or, for a line from before costs were kept by day,
/// its whole cost when it ended inside the window.
export function chargedBetween(s: RunSummary, fromMs: number, toMs = Infinity): Array<{ at: number; costUSD: number }> {
  if (s.costByDay && Object.keys(s.costByDay).length) {
    // Each day placed at its midday, clipped into the window, so a viewer a
    // few hours either side of the server still sees it on the same date.
    return costDaysBetween(s.costByDay, fromMs, toMs).map((d) => ({ at: Math.min(Math.max(d.at + 43_200_000, fromMs), toMs - 1), costUSD: d.costUSD }));
  }
  return s.terminalAt >= fromMs && s.terminalAt < toMs && s.costUSD > 0 ? [{ at: s.terminalAt, costUSD: s.costUSD }] : [];
}

function chargedTotal(s: RunSummary, fromMs: number, toMs = Infinity): number {
  return chargedBetween(s, fromMs, toMs).reduce((sum, c) => sum + c.costUSD, 0);
}

/// What a worker's runs spent at or after `sinceMs` — the monthly budget
/// rollup. Reads the same all-time log the Usage page trusts, so the number
/// can't disagree with what the user sees there. A run counts only what it
/// spent inside the window (`chargedBetween`), so last month's run picked up
/// again this month brings only its new cost.
export function workerSpendSince(workerId: string, sinceMs: number): number {
  let total = 0;
  for (const s of loadRunSummaries()) {
    if (s.workerId === workerId) total += chargedTotal(s, sinceMs);
  }
  for (const t of workerTurnCostsBetween(sinceMs)) if (t.workerId === workerId) total += t.costUSD;
  return total;
}

/// The same rollup for EVERY worker at once, in one pass.
///
/// The treasury has to price the whole roster before it can tell any single
/// worker whether it may spend, and calling `workerSpendSince` per worker
/// would re-read and re-dedupe the entire log once per head.
export function workerSpendByWorkerSince(sinceMs: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of loadRunSummaries()) {
    if (!s.workerId) continue;
    const charged = chargedTotal(s, sinceMs);
    if (charged > 0) out.set(s.workerId, (out.get(s.workerId) ?? 0) + charged);
  }
  // Its planning and desk turns too (turnCostLog.ts).
  for (const t of workerTurnCostsBetween(sinceMs)) out.set(t.workerId!, (out.get(t.workerId!) ?? 0) + t.costUSD);
  return out;
}

/// Each worker run's cost since then, with what launched it.
export function workerRunCostsSince(sinceMs: number): Array<{ id: string; workerId: string; costUSD: number; parentOrchestrationId?: string }> {
  return loadRunSummaries().flatMap((s) => {
    const costUSD = s.workerId ? chargedTotal(s, sinceMs) : 0;
    return costUSD > 0 ? [{ id: s.id, workerId: s.workerId!, costUSD, ...(s.parentOrchestrationId ? { parentOrchestrationId: s.parentOrchestrationId } : {}) }] : [];
  }).concat(workerTurnCostsBetween(sinceMs).map((t) => ({ id: `turn:${t.id}`, workerId: t.workerId!, costUSD: t.costUSD })));
}

/// Each worker run's cost and when it was spent, in [fromMs, toMs): the
/// spend report. A run that spent on several days gives one row a day. Each
/// row says what it was (the flow, or the turn's kind) and its cost by model
/// where that was kept, scaled to the row.
export function workerRunCostsBetween(fromMs: number, toMs: number): DatedRunCost[] {
  return workerRunCostsIn([[fromMs, toMs]])[0];
}

/// `workerRunCostsBetween` for several ranges, from one read of the run log:
/// the spend report wants its range and the days before it. Each range's
/// rows are what that call alone would give, so nothing moves between them.
export function workerRunCostsIn(ranges: ReadonlyArray<readonly [number, number]>): DatedRunCost[][] {
  const summaries = loadRunSummaries();
  return ranges.map(([fromMs, toMs]) => runCostsOf(summaries, fromMs, toMs));
}

function runCostsOf(summaries: RunSummary[], fromMs: number, toMs: number): DatedRunCost[] {
  return summaries.flatMap((s): DatedRunCost[] => {
    if (!s.workerId) return [];
    const kept = s.costByModel ? Object.values(s.costByModel).reduce((n, v) => n + v, 0) : 0;
    return chargedBetween(s, fromMs, toMs).map((c) => ({
      id: s.id,
      workerId: s.workerId!,
      costUSD: c.costUSD,
      at: c.at,
      kind: 'run' as const,
      name: s.flowName,
      ...(s.parentOrchestrationId ? { parentOrchestrationId: s.parentOrchestrationId } : {}),
      ...(kept > 0 ? { models: modelShares(s.costByModel!, kept, c.costUSD) } : {}),
    }));
  }).concat(workerTurnCostsBetween(fromMs, toMs).map((t): DatedRunCost => ({
    id: `turn:${t.id}`,
    workerId: t.workerId!,
    costUSD: t.costUSD,
    at: t.at,
    kind: 'turn' as const,
    name: t.kind,
    ...(t.model || t.backend ? { models: { [t.model || t.backend]: t.costUSD } } : {}),
  })));
}

/// Every worker run and turn that touched [fromMs, toMs): the Reports Day
/// view. A run comes back when it started, ended, worked or spent inside
/// the window, with its cost there by hour. Cost kept by hour is exact; the
/// rest (spent before hours were kept) is spread over the run's working
/// time on the day it was spent, and marked as estimated.
export function workerDayActivity(fromMs: number, toMs: number): DayActivity {
  const runs: DayRun[] = [];
  for (const s of loadRunSummaries()) {
    if (!s.workerId) continue;
    const spans = s.activeSpans?.length ? s.activeSpans : s.createdAt && s.terminalAt > s.createdAt ? [[s.createdAt, s.terminalAt] as Span] : [];
    const costs = chargedByHour(s, spans, fromMs, toMs);
    const inside = clipSpans(spans, fromMs, toMs);
    const started = s.createdAt !== undefined && s.createdAt >= fromMs && s.createdAt < toMs;
    const ended = s.terminalAt >= fromMs && s.terminalAt < toMs;
    if (!costs.length && !inside.length && !started && !ended) continue;
    runs.push({
      id: s.id,
      workerId: s.workerId,
      name: s.flowName,
      ...(s.createdAt ? { startedAt: s.createdAt } : {}),
      endedAt: s.terminalAt,
      completed: s.completed,
      totalUSD: s.costUSD,
      pullRequests: s.pullRequestsOpened ?? 0,
      ...(s.parentOrchestrationId ? { parentOrchestrationId: s.parentOrchestrationId } : {}),
      spans: inside,
      costs,
    });
  }
  const turns = workerTurnCostsBetween(fromMs, toMs).map((t) => ({ id: `turn:${t.id}`, workerId: t.workerId!, kind: t.kind, at: t.at, costUSD: t.costUSD }));
  return { runs, turns };
}

/// A run's cost in [fromMs, toMs), by when it was spent.
function chargedByHour(s: RunSummary, spans: readonly Span[], fromMs: number, toMs: number): DayRun['costs'] {
  const exact = s.costByHour ? costHoursBetween(s.costByHour, fromMs, toMs).map((c) => ({ at: c.at + 1_800_000, costUSD: c.costUSD, exact: true })) : [];
  const kept = s.costByHour ? Object.values(s.costByHour).reduce((n, v) => n + v, 0) : 0;
  const rest = s.costUSD - kept;
  if (!(rest > 0.000_001)) return exact;
  const guess = (usd: number, within: readonly Span[], fallbackAt: number) => {
    const spread = spreadOverSpans(usd, within, fromMs, toMs);
    if (spread.length || within.some(([a, b]) => b > a)) return spread;
    return fallbackAt >= fromMs && fallbackAt < toMs ? [{ at: fallbackAt, costUSD: usd }] : [];
  };
  let est: Array<{ at: number; costUSD: number }>;
  if (s.costByDay && Object.keys(s.costByDay).length && !kept) {
    // Each day's cost over the time the run worked that day, else at noon.
    est = costDaysBetween(s.costByDay, fromMs, toMs).flatMap((d) => guess(d.costUSD, clipSpans(spans, d.at, costDayEnd(d.day)), d.at + 43_200_000));
  } else {
    est = guess(rest, spans, s.terminalAt);
  }
  return exact.concat(est.map((c) => ({ ...c, exact: false })));
}

/// A row's cost split the way its run's kept cost by model splits.
function modelShares(byModel: Record<string, number>, kept: number, rowUSD: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [m, v] of Object.entries(byModel)) if (v > 0) out[m] = (v / kept) * rowUSD;
  return out;
}

/// One worker's spend in [fromMs, toMs), itemised: every run line charged
/// to it, with its whole cost beside what fell in the window and when it
/// started and ended, and every turn outside a run. What a budget is made of,
/// including runs whose records have since been evicted.
export interface WorkerSpendItem {
  kind: 'run' | 'turn';
  id: string;
  /// The flow's name for a run; the turn's kind for a turn.
  name: string;
  chargedUSD: number;
  totalUSD: number;
  startedAt?: number;
  endedAt: number;
  /// Days the charged cost fell on, for runs that kept them.
  days?: Array<{ day: string; costUSD: number }>;
  /// A line from before costs were kept by day: charged whole on the day it ended.
  wholeOnEnd?: boolean;
  parentOrchestrationId?: string;
  model?: string;
}

/// Every row, biggest first: the totals need them all. What leaves the
/// server is cut to the biggest (`OrgService.workerSpend`).
export function workerSpendItems(workerId: string, fromMs: number, toMs = Infinity): WorkerSpendItem[] {
  const runs: WorkerSpendItem[] = loadRunSummaries().flatMap((s) => {
    if (s.workerId !== workerId) return [];
    const chargedUSD = chargedTotal(s, fromMs, toMs);
    if (!(chargedUSD > 0)) return [];
    const byDay = s.costByDay && Object.keys(s.costByDay).length ? costDaysBetween(s.costByDay, fromMs, toMs) : null;
    return [{
      kind: 'run' as const,
      id: s.id,
      name: s.flowName,
      chargedUSD,
      totalUSD: s.costUSD,
      ...(s.createdAt ? { startedAt: s.createdAt } : {}),
      endedAt: s.terminalAt,
      ...(byDay ? { days: byDay.map((d) => ({ day: d.day, costUSD: d.costUSD })) } : { wholeOnEnd: true }),
      ...(s.parentOrchestrationId ? { parentOrchestrationId: s.parentOrchestrationId } : {}),
    }];
  });
  const turns: WorkerSpendItem[] = workerTurnCostsBetween(fromMs, toMs)
    .filter((t) => t.workerId === workerId)
    .map((t) => ({ kind: 'turn' as const, id: t.id, name: t.kind, chargedUSD: t.costUSD, totalUSD: t.costUSD, endedAt: t.at, model: t.model }));
  return [...runs, ...turns].sort((a, b) => b.chargedUSD - a.chargedUSD || b.endedAt - a.endedAt);
}

function loadRunSummariesRaw(): RunSummary[] {
  const p = filePath();
  if (!fs.existsSync(p)) return [];
  let raw = '';
  try {
    raw = fs.readFileSync(p, 'utf-8');
  } catch (err) {
    log('warn', 'flows.loadRunSummaries', 'failed to read summaries', err);
    return [];
  }
  const out: RunSummary[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as RunSummary;
      if (parsed && typeof parsed.id === 'string') out.push(parsed);
    } catch {
      // skip a corrupt line — the next compaction drops it
    }
  }
  return out;
}

function maybeCompact(loaded: RunSummary[]): void {
  const p = filePath();
  let size = 0;
  try {
    size = fs.statSync(p).size;
  } catch {
    return;
  }
  const uniqueIds = new Set(loaded.map((s) => s.id));
  const overSize = size > COMPACT_BYTES;
  const overRatio = loaded.length > uniqueIds.size * COMPACT_RATIO;
  if (!overSize && !overRatio) return;
  const byId = new Map<string, RunSummary>();
  for (const s of loaded) byId.set(s.id, s);
  const compacted = Array.from(byId.values());
  const tmp = p + '.tmp';
  try {
    fs.writeFileSync(tmp, compacted.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf-8');
    fs.renameSync(tmp, p);
  } catch (err) {
    log('warn', 'flows.compactRunSummaries', 'failed to compact', err);
  }
}

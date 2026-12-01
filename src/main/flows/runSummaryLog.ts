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

import fs from 'node:fs';
import path from 'node:path';
import { host } from '../host';
import { log } from '../diagnostics';
import { flowRunOwnerPath, type FlowRun } from '../../shared/flows/schema';
import { LANDED_ARTIFACT, pullRequestsOpened } from '../org/landBranches';
import { workerTurnCostsBetween } from './turnCostLog';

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

/// Each logged run id, with the pull requests its line says it opened.
let summarizedIds: Map<string, number> | null = null;

function ensureIndex(): Map<string, number> {
  if (summarizedIds) return summarizedIds;
  const loaded = loadRunSummariesRaw();
  maybeCompact(loaded);
  summarizedIds = new Map();
  // Raw lines oldest first, so the last line for an id wins, as on load.
  for (const s of loaded) summarizedIds.set(s.id, s.pullRequestsOpened ?? 0);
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
  };
}

/// Idempotent. Appends a summary line for `run` if it isn't already in
/// the log. Callers wire this into the runs-store save path so terminal
/// runs are captured once per id, even across restarts — and once more when
/// its landing note arrives (after the run ended) or changes how many pull
/// requests it opened. Load keeps the last line per id.
export function appendRunSummary(run: FlowRun): void {
  const ids = ensureIndex();
  const logged = ids.get(run.id);
  if (logged !== undefined && logged === openedBy(run)) return;
  const summary = summarizeRun(run);
  if (!summary) return;
  try {
    fs.appendFileSync(filePath(), JSON.stringify(summary) + '\n', 'utf-8');
    ids.set(run.id, summary.pullRequestsOpened ?? 0);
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

/// Total cost of a worker's runs that reached a terminal state at or after
/// `sinceMs` — the monthly budget rollup. Reads the same all-time log the
/// Usage page trusts, so the number can't disagree with what the user sees
/// there. (The shift-planner turn itself isn't in this log — one-shots don't
/// produce a FlowRun — so the ceiling is enforced on the expensive half.)
export function workerSpendSince(workerId: string, sinceMs: number): number {
  let total = 0;
  for (const s of loadRunSummaries()) {
    if (s.workerId === workerId && s.terminalAt >= sinceMs) total += s.costUSD;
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
    if (!s.workerId || s.terminalAt < sinceMs) continue;
    out.set(s.workerId, (out.get(s.workerId) ?? 0) + s.costUSD);
  }
  // Its planning and desk turns too (turnCostLog.ts).
  for (const t of workerTurnCostsBetween(sinceMs)) out.set(t.workerId!, (out.get(t.workerId!) ?? 0) + t.costUSD);
  return out;
}

/// Each worker run's cost since then, with what launched it.
export function workerRunCostsSince(sinceMs: number): Array<{ id: string; workerId: string; costUSD: number; parentOrchestrationId?: string }> {
  return loadRunSummaries().flatMap((s) =>
    s.workerId && s.terminalAt >= sinceMs ? [{ id: s.id, workerId: s.workerId, costUSD: s.costUSD, ...(s.parentOrchestrationId ? { parentOrchestrationId: s.parentOrchestrationId } : {}) }] : [],
  ).concat(workerTurnCostsBetween(sinceMs).map((t) => ({ id: `turn:${t.id}`, workerId: t.workerId!, costUSD: t.costUSD })));
}

/// Each worker run's cost and when it finished, for runs that ended in
/// [fromMs, toMs): the spend-by-day chart.
export function workerRunCostsBetween(fromMs: number, toMs: number): Array<{ id: string; workerId: string; costUSD: number; at: number; parentOrchestrationId?: string }> {
  return loadRunSummaries().flatMap((s) =>
    s.workerId && s.terminalAt >= fromMs && s.terminalAt < toMs ? [{ id: s.id, workerId: s.workerId, costUSD: s.costUSD, at: s.terminalAt, ...(s.parentOrchestrationId ? { parentOrchestrationId: s.parentOrchestrationId } : {}) }] : [],
  ).concat(workerTurnCostsBetween(fromMs, toMs).map((t) => ({ id: `turn:${t.id}`, workerId: t.workerId!, costUSD: t.costUSD, at: t.at })));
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

// What every one-off model turn cost: a worker planning a shift or answering
// at its desk, a supervisor's reply, a team-room turn, the Slack front door,
// the small helpers (a job rewrite, a picture pick).
//
// None of these make a flow run, so none of them reached the run summaries
// that budgets, the spend page and Tuning read (runSummaryLog.ts). For a
// worker that mostly answers questions that was most of what it cost. Each
// priced turn now leaves one line here, and the worker's spend counts the
// ones made for it.
//
// Append-only JSONL beside the run summaries. Read back whole and cached by
// size, since nothing but an append changes it; trimmed to a year when it
// grows past a few MB.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { host } from '../host';
import { log } from '../diagnostics';

/// What the turn was for.
export type TurnKind = 'planning' | 'supervisor' | 'team' | 'slack' | 'helper' | 'other';

/// What a caller says about a turn before it runs, so its cost lands on the
/// right worker.
export interface TurnCostTag {
  kind: TurnKind;
  workerId?: string;
}

export interface TurnCost extends TurnCostTag {
  id: string;
  at: number;
  costUSD: number;
  backend: string;
  model: string;
  /// The session the turn ended on, so the next turn that resumes it can be
  /// charged only what it added.
  sessionId?: string;
  /// The backend's running total for that session after this turn. A
  /// resumed conversation reports what it has EVER spent, not what this turn
  /// spent; `costUSD` is the step from the last turn's total.
  cumulativeUSD?: number;
}

/// A turn's cost as the backend reported it: its session's running total,
/// and the session it resumed, if any.
export interface ReportedTurnCost extends TurnCostTag {
  cumulativeUSD: number;
  backend: string;
  model: string;
  sessionId?: string;
  resumedFrom?: string;
  at?: number;
}

const MAX_BYTES = 4 * 1024 * 1024;
const KEEP_MS = 366 * 86_400_000;

/// How long an old planning row may follow the previous one and still be
/// read as the same conversation by repairRunningTotals. Three hours covers
/// an afternoon of desk back-and-forth with a lunch-length pause. A longer
/// gap starts a new chain, which at worst leaves that one row at the full
/// total it already showed; joining two fresh conversations instead would
/// hide real spend, which is the worse error for a budget.
const REPAIR_CHAIN_GAP_MS = 3 * 60 * 60 * 1000;

function filePath(): string {
  try {
    return path.join(host().dataDir(), 'turn-costs.jsonl');
  } catch {
    return path.join(process.cwd(), '.overcli-test-turn-costs.jsonl');
  }
}

let cache: { file: string; size: number; rows: TurnCost[] } | null = null;

/// The running total last recorded for `sessionId`, or undefined if no row
/// carries that session.
function lastTotalFor(rows: TurnCost[], sessionId: string): number | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.sessionId === sessionId && typeof r.cumulativeUSD === 'number') return r.cumulativeUSD;
  }
  return undefined;
}

/// Where a resumed session most likely stood when no row names it: a
/// conversation that was already running when this version was installed
/// left only rows without session ids. Of those, for the same worker,
/// backend, model and kind, take the largest running total not above this
/// turn's, the same rule the old-row repair uses, since several conversations
/// can interleave and the newest row may belong to a smaller one. Rows that
/// carry some other session id are never used: they belong to a conversation
/// that is not this one. Undefined when nothing fits.
function legacyTotalFor(rows: TurnCost[], entry: ReportedTurnCost, at: number): number | undefined {
  let best: number | undefined;
  for (const r of rows) {
    if (r.sessionId || typeof r.cumulativeUSD !== 'number' || r.at > at) continue;
    if (r.workerId !== entry.workerId || r.backend !== entry.backend || r.model !== entry.model || r.kind !== entry.kind) continue;
    if (r.cumulativeUSD <= entry.cumulativeUSD && (best === undefined || r.cumulativeUSD > best)) best = r.cumulativeUSD;
  }
  return best;
}

/// Record a turn from its session's running total: charged the step from the
/// total its resumed session last reached, or the whole total for a fresh
/// session (or one that started counting again, which reads lower).
///
/// A resumed session the log has never seen is charged from the best old row
/// that fits (legacyTotalFor). With nothing safe to measure from, it is
/// charged nothing and only its total is kept, so the next turn has a
/// baseline. Charging the whole total there would bill every earlier turn of
/// that conversation a second time, once per live session after an upgrade.
export function appendReportedTurnCost(entry: ReportedTurnCost): void {
  const total = entry.cumulativeUSD;
  if (!(total > 0) || !Number.isFinite(total)) return;
  const at = entry.at ?? Date.now();
  let costUSD = total;
  if (entry.resumedFrom) {
    const rows = loadTurnCosts();
    const before = lastTotalFor(rows, entry.resumedFrom);
    if (before !== undefined) {
      costUSD = total >= before ? total - before : total;
    } else {
      const legacy = legacyTotalFor(rows, entry, at);
      costUSD = legacy !== undefined ? total - legacy : 0;
    }
  }
  const sessionId = entry.sessionId ?? entry.resumedFrom;
  writeRow({
    costUSD,
    backend: entry.backend,
    model: entry.model,
    kind: entry.kind,
    ...(entry.workerId ? { workerId: entry.workerId } : {}),
    at,
    ...(sessionId ? { sessionId } : {}),
    cumulativeUSD: total,
  });
}

export function appendTurnCost(entry: Omit<TurnCost, 'id' | 'at'> & { at?: number }): void {
  if (!(entry.costUSD > 0) || !Number.isFinite(entry.costUSD)) return;
  writeRow(entry);
}

function writeRow(entry: Omit<TurnCost, 'id' | 'at'> & { at?: number }): void {
  // A turn that added nothing still keeps its session's total, or the next
  // turn would be charged from an older one.
  if (!(entry.costUSD >= 0) || !Number.isFinite(entry.costUSD)) return;
  if (entry.costUSD === 0 && entry.cumulativeUSD === undefined) return;
  const row: TurnCost = {
    id: randomUUID(),
    at: entry.at ?? Date.now(),
    costUSD: entry.costUSD,
    backend: entry.backend,
    model: entry.model,
    kind: entry.kind,
    ...(entry.workerId ? { workerId: entry.workerId } : {}),
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.cumulativeUSD !== undefined ? { cumulativeUSD: entry.cumulativeUSD } : {}),
  };
  const file = filePath();
  const line = JSON.stringify(row) + '\n';
  try {
    fs.appendFileSync(file, line, 'utf-8');
  } catch (err) {
    log('warn', 'flows.turnCosts', 'could not record a turn’s cost', err);
    return;
  }
  // Keep the cache in step with the append, so the next resumed turn does
  // not parse the whole log again. Only when the file grew by exactly this
  // line: anything else (another writer, a trim) leaves the size mismatched
  // and the next read parses it afresh.
  if (cache && cache.file === file) {
    try {
      const size = fs.statSync(file).size;
      if (size === cache.size + Buffer.byteLength(line, 'utf-8')) {
        cache = { file, size, rows: cache.rows.concat(row) };
      }
    } catch {
      // unreadable now: the next read finds out
    }
  }
}

function parse(raw: string): TurnCost[] {
  const out: TurnCost[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const r = JSON.parse(line) as TurnCost;
      if (r && typeof r.id === 'string' && typeof r.at === 'number' && typeof r.costUSD === 'number') out.push(r);
    } catch {
      // a torn line from a crash mid-write: skip it
    }
  }
  return out;
}

/// Every recorded turn, oldest first.
export function loadTurnCosts(): TurnCost[] {
  const file = filePath();
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return [];
  }
  if (cache && cache.file === file && cache.size === size) return cache.rows;
  let rows: TurnCost[];
  try {
    rows = parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    log('warn', 'flows.turnCosts', 'could not read turn costs', err);
    return [];
  }
  const repaired = repairRunningTotals(rows);
  // Past the size limit, rows older than a year go. Rewrite only when that
  // or the repair actually changed something: a big log that is all recent
  // would otherwise be rewritten on every read.
  let trimmed = false;
  if (size > MAX_BYTES) {
    const since = Date.now() - KEEP_MS;
    const kept = rows.filter((r) => r.at >= since);
    trimmed = kept.length < rows.length;
    rows = kept;
  }
  if (trimmed || repaired) {
    try {
      // Written beside it and swapped in, so a crash mid-write leaves the
      // old file whole rather than a truncated one. A turn appended since the
      // read above is carried over rather than lost to the swap.
      const tmp = `${file}.tmp`;
      let tail: TurnCost[] = [];
      try {
        const now = fs.statSync(file).size;
        if (now > size) {
          const fd = fs.openSync(file, 'r');
          try {
            const buf = Buffer.alloc(now - size);
            fs.readSync(fd, buf, 0, buf.length, size);
            tail = parse(buf.toString('utf-8'));
          } finally {
            fs.closeSync(fd);
          }
        }
      } catch {
        // gone or unreadable: nothing to carry over
      }
      rows = rows.concat(tail);
      fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf-8');
      fs.renameSync(tmp, file);
      size = fs.statSync(file).size;
    } catch (err) {
      log('warn', 'flows.turnCosts', 'could not trim turn costs', err);
    }
  }
  cache = { file, size, rows };
  return rows;
}

/// Planning turns written before running totals were kept recorded each
/// resumed conversation's whole running total as the turn's cost, so a
/// worker answering all afternoon in one planning conversation was charged
/// $9.40, $9.45, $9.50... for turns that cost about 5¢ each. Rewrite those
/// rows, once, to the step each one added.
///
/// Rows carry no session, so the chains are rebuilt: per worker, backend and
/// model (and session, should a row have one), in time order, a row continues
/// the open chain whose last total is the largest one not above it (several
/// conversations can interleave), or starts a new chain. Every repaired row
/// keeps its total as `cumulativeUSD`, which is also what marks it done, so
/// this runs once. Mutates `rows`; true when it changed any.
///
/// A chain only continues within REPAIR_CHAIN_GAP_MS of its last row. Without
/// that, two separate fresh conversations hours apart ($0.30, then $0.35)
/// read as one ($0.30, then 5¢) and real spend vanishes. See the constant for
/// why that window.
export function repairRunningTotals(rows: TurnCost[]): boolean {
  const chains = new Map<string, Array<{ total: number; at: number }>>();
  let changed = false;
  for (const r of [...rows].sort((a, b) => a.at - b.at)) {
    if (r.kind !== 'planning' || !r.workerId || r.cumulativeUSD !== undefined) continue;
    const key = `${r.workerId}\u0000${r.backend}\u0000${r.model}\u0000${r.sessionId ?? ''}`;
    // Chains gone quiet for longer than the window are closed.
    const open = (chains.get(key) ?? []).filter((c) => r.at - c.at <= REPAIR_CHAIN_GAP_MS);
    let best = -1;
    for (let i = 0; i < open.length; i++) if (open[i].total <= r.costUSD && (best < 0 || open[i].total > open[best].total)) best = i;
    const total = r.costUSD;
    if (best >= 0) {
      r.costUSD = total - open[best].total;
      open[best] = { total, at: r.at };
    } else {
      open.push({ total, at: r.at });
    }
    r.cumulativeUSD = total;
    chains.set(key, open);
    changed = true;
  }
  return changed;
}

/// Turns made for a worker in [fromMs, toMs).
export function workerTurnCostsBetween(fromMs: number, toMs = Infinity): TurnCost[] {
  return loadTurnCosts().filter((r) => !!r.workerId && r.costUSD > 0 && r.at >= fromMs && r.at < toMs);
}

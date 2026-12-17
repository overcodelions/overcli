// On-disk store for Orchestration (batch) records. Each batch is written to
// <userData>/orchestrations/<id>.json so a batch the user kicked off survives
// an app restart and its ledger ("what did this ProductBoard pull produce")
// stays around. Mirrors runsStore's atomic-write + load-all shape, but a
// batch record is tiny (a handful of items, each a pointer to a child run),
// so there's no artifact-size compaction to do.

import fs from 'node:fs';
import path from 'node:path';
import { host } from '../host';
import { log } from '../diagnostics';
import { isSafeIdSegment } from '../../shared/flows/safeId';
import type { PrunedWorkerBatch } from '../../shared/flows/workerReport';

import { runExists } from './runsStore';

import type { Orchestration } from '../../shared/flows/orchestration';

/// Worker batches are exempt from the residue sweep by design, so nothing
/// else bounds this directory. Completed batches past this count are dropped
/// at hydrate time — the worker journal keeps the durable history.
const MAX_RETAINED_ORCHESTRATIONS = 600;

/// How long queued work outlives a restart, as long as a run one cut short
/// does (serve.ts `carryOnInterrupted`). Older, nobody expects it any more.
const KEEP_QUEUED_MS = 24 * 3_600_000;

/// Throttle for the write-time prune below — a burst of saves (a shift
/// dispatching several items in a row) should not re-scan and re-evict the
/// whole directory on every single one of them.
let lastPruneAt = 0;

function dir(): string {
  return path.join(host().dataDir(), 'orchestrations');
}

function pathFor(id: string): string {
  if (!isSafeIdSegment(id)) throw new Error(`Unsafe orchestration id: ${id}`);
  return path.join(dir(), `${id}.json`);
}

function ensureDir(): void {
  try {
    fs.mkdirSync(dir(), { recursive: true });
  } catch {
    // best-effort — write below surfaces the real error
  }
}

/// Persist a batch atomically (temp file + rename) so a crash mid-write
/// can't leave a half-written JSON the next startup chokes on.
export function saveOrchestration(o: Orchestration): void {
  ensureDir();
  const target = pathFor(o.id);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(o), 'utf8');
    fs.renameSync(tmp, target);
  } catch (err) {
    log('warn', 'orchestrations', `Failed to persist ${o.id}: ${String(err)}`);
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
  }
  // Evicted at boot already, but a long-running session that never restarts
  // would otherwise grow this directory without bound. At most once a minute.
  const now = Date.now();
  if (now - lastPruneAt > 60_000) {
    lastPruneAt = now;
    // One readdir instead of up to 600 JSON.parse calls: pruneOrchestrations
    // is a no-op below the cap, so there is nothing to load until we are over.
    let count = 0;
    try {
      count = fs.readdirSync(dir()).filter((n) => n.endsWith('.json')).length;
    } catch {
      count = 0;
    }
    if (count > MAX_RETAINED_ORCHESTRATIONS) pruneOrchestrations(loadAllOrchestrations());
  }
}

/// What a restart does to one item that never reached a terminal state.
///
/// Pure and separately exported because these three rules are the whole
/// difference between a batch that reads as history and one that lies about
/// itself on every launch — and because `loadAllOrchestrations` around them
/// is all electron paths and fs, which is why they went untested for as long
/// as they did. `exists` answers whether a child run's file is still there.
/// `settledAt` stands in for a finish time the item never recorded. It is the
/// batch's own `createdAt`, NOT the clock: stamping boot time onto a week-old
/// item files it as having finished the moment you launched the app, which
/// puts last Tuesday's abandoned work at the top of today's list and counts
/// it in "finished today". The item's own `startedAt` is better still when it
/// has one — that is at least the right era, and usually the right hour.
export function settleItemOnLoad(
  item: Orchestration['items'][number],
  exists: (runId: string) => boolean,
  settledAt: number = Date.now(),
  batchPaused = false,
  /// Queued at or after this: kept in the queue. Absent: nothing is.
  keepQueuedSince?: number,
): boolean {
  const ended = () => item.finishedAt ?? item.startedAt ?? settledAt;
  if (item.status === 'running' && item.runId && exists(item.runId)) {
    // Its subprocess died with the app, but the run itself is kept, paused
    // where it stopped (runsStore demotes it the same way), and a worker's
    // run carries on by itself after a restart. Failing the item here wrote
    // off work that went on to finish: a team moved past a member whose
    // piece landed minutes later, and built on an empty folder. Paused, the
    // item follows its run to the end like any parked item.
    item.status = 'paused';
    item.note = 'Stopped by a restart; it carries on from where it was.';
    return true;
  }
  if (item.status === 'running') {
    // Its run is gone too: nothing will finish it.
    item.status = 'failed';
    item.note = item.note ?? 'Interrupted by app restart.';
    item.finishedAt = ended();
    return true;
  }
  if (item.status === 'paused' && item.runId && !exists(item.runId)) {
    // A parked item whose child run has been deleted (evicted by the
    // retention cap, cleaned up with its worktree, removed by hand).
    // `paused` promises the user can continue it, and there is nothing left
    // to continue — so it sat in the Workers work queue asking for a decision
    // that could never be taken, for as long as the batch survived.
    //
    // `failed`, deliberately, and NOT `cancelled`: a cancelled item is
    // journaled as a REJECTION and counts toward the worker's demotion streak
    // (see workerEngine's reconcile). Losing a run file is the app's doing,
    // not a verdict on the worker's judgement.
    item.status = 'failed';
    item.note = item.note ?? 'Run no longer exists.';
    item.finishedAt = ended();
    return true;
  }
  // On the org server a queue can be long, since work waits for a place there
  // (pools.ts), and a deploy must not empty it: what was queued was approved,
  // and `carryOnQueued` starts it. A day old or more, the rule below.
  if (item.status === 'queued' && keepQueuedSince !== undefined && (item.queuedAt ?? settledAt) >= keepQueuedSince) return false;
  // A paused batch's queue is kept: nothing launches until a person presses
  // Resume, which is the approval the rule below exists to wait for.
  if (item.status === 'queued' && !batchPaused) {
    // Orchestrations do NOT auto-resume on restart: relaunching a child flow
    // run forks a worktree and spawns an AI subprocess (burning tokens) with
    // no user present to approve it. Settle anything that never launched so
    // the batch becomes a read-only ledger instead of re-pumping on boot.
    item.status = 'cancelled';
    item.note = item.note ?? 'Not resumed after app restart.';
    item.finishedAt = ended();
    // Not a verdict on the work: the app closed, that is all. Without this
    // the worker journal reads the cancellation as a rejection and counts it
    // toward a demotion.
    item.settledByRestart = true;
    return true;
  }
  return false;
}

/// Load every persisted batch, settling anything a restart has invalidated
/// (see `settleItemOnLoad` for the three rules and why each one is what it
/// is).
///
/// `proposed` items pass through untouched. A schedule can park a batch at
/// 8am and the user might not open the app until the afternoon; settling the
/// proposal on boot would throw away the entire point of scheduling it.
///
/// `keepQueue`: work queued in the last day stays queued (the org server).
export function loadAllOrchestrations(opts: { keepQueue?: boolean } = {}): Orchestration[] {
  ensureDir();
  const keepQueuedSince = opts.keepQueue ? Date.now() - KEEP_QUEUED_MS : undefined;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir()).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: Orchestration[] = [];
  for (const name of names) {
    try {
      const raw = fs.readFileSync(path.join(dir(), name), 'utf8');
      const o = JSON.parse(raw) as Orchestration;
      if (!o || typeof o.id !== 'string' || !Array.isArray(o.items)) continue;
      let mutated = false;
      for (const item of o.items) {
        if (settleItemOnLoad(item, runExists, o.createdAt, !!o.pausedAt, keepQueuedSince)) mutated = true;
      }
      if (
        mutated &&
        o.items.every(
          (i) => i.status === 'done' || i.status === 'failed' || i.status === 'cancelled',
        )
      ) {
        o.completedAt = o.completedAt ?? Date.now();
      }
      out.push(o);
    } catch (err) {
      log('warn', 'orchestrations', `Skipping unreadable ${name}: ${String(err)}`);
    }
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return pruneOrchestrations(out);
}

/// Which batches past the cap go, given newest first. A batch goes once it is
/// finished: stamped complete, or a worker's desk turn that proposed nothing
/// (written only after its turn ended, and never stamped, since nothing in it
/// ever settles). Those used to be kept forever, so hundreds of them held the
/// cap's slots while finished work behind them was deleted on every boot.
export function prunePlan(all: Orchestration[], cap = MAX_RETAINED_ORCHESTRATIONS): { kept: Orchestration[]; gone: Orchestration[] } {
  const kept: Orchestration[] = [];
  const gone: Orchestration[] = [];
  if (all.length <= cap) return { kept: all, gone };
  all.forEach((o, index) => (index < cap || !(o.completedAt || o.items.length === 0) ? kept : gone).push(o));
  return { kept, gone };
}

/// Evict finished batches past `MAX_RETAINED_ORCHESTRATIONS`, oldest first.
/// Never evicts a batch still holding proposals or live items. Shared by the
/// loader (every boot) and `saveOrchestration` (every write, throttled), so a
/// session that never restarts still gets bounded. A worker's batch with work
/// in it goes into the all-time log first, so the Reports page still counts
/// its jobs.
export function pruneOrchestrations(all: Orchestration[]): Orchestration[] {
  const { kept, gone } = prunePlan(all);
  if (!gone.length) return kept;
  appendPrunedBatches(gone.flatMap((o) => prunedRecord(o) ?? []));
  for (const o of gone) deleteOrchestration(o.id);
  log('info', 'orchestrations', `Pruned ${gone.length} finished batches`);
  return kept;
}

/// What the all-time log keeps of a worker batch: its items' outcomes.
/// Nothing for another kind of batch, or one that launched nothing.
export function prunedRecord(o: Orchestration): PrunedWorkerBatch | null {
  if (o.origin?.kind !== 'worker' || !o.items.length) return null;
  return {
    id: o.id,
    workerId: o.origin.workerId,
    createdAt: o.createdAt,
    items: o.items.map((i) => ({ status: i.status, ...(i.finishedAt ? { finishedAt: i.finishedAt } : {}) })),
  };
}

function prunedLogPath(): string {
  return path.join(host().dataDir(), 'worker-batches.jsonl');
}

/// The parsed log, kept between calls: `loadPrunedBatches` runs on every
/// worker report, and the file only ever grows. Valid while the file's size
/// and mtime are what they were when it was read (or last appended to here),
/// so an edit from outside is still picked up.
interface PrunedCache {
  file: string;
  size: number;
  mtimeMs: number;
  byId: Map<string, PrunedWorkerBatch>;
  list: PrunedWorkerBatch[] | null;
}
let prunedCache: PrunedCache | null = null;

/// Rewrite the log deduped once it holds this many times more lines than
/// batches, and at least `COMPACT_MIN_LINES` of them.
const COMPACT_RATIO = 2;
const COMPACT_MIN_LINES = 200;

function statOf(file: string): { size: number; mtimeMs: number } | null {
  try {
    const st = fs.statSync(file);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function cacheFresh(file: string, st: { size: number; mtimeMs: number } | null): boolean {
  return !!prunedCache && !!st && prunedCache.file === file && prunedCache.size === st.size && prunedCache.mtimeMs === st.mtimeMs;
}

/// Append records to the all-time log. Exported for tests.
export function appendPrunedBatches(records: PrunedWorkerBatch[]): void {
  if (!records.length) return;
  const file = prunedLogPath();
  const fresh = cacheFresh(file, statOf(file));
  const payload = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  try {
    fs.appendFileSync(file, payload, 'utf8');
  } catch (err) {
    log('warn', 'orchestrations', `Failed to log pruned batches: ${String(err)}`);
    prunedCache = null;
    return;
  }
  // Our own append: fold it into the cache rather than reading it all back,
  // as long as the file grew by exactly what we wrote.
  const st = statOf(file);
  if (fresh && prunedCache && st && st.size === prunedCache.size + Buffer.byteLength(payload, 'utf8')) {
    for (const r of records) prunedCache.byId.set(r.id, r);
    prunedCache.list = null;
    prunedCache.size = st.size;
    prunedCache.mtimeMs = st.mtimeMs;
  } else {
    prunedCache = null;
  }
}

/// Every worker batch ever pruned, one per id (the last line wins).
export function loadPrunedBatches(): PrunedWorkerBatch[] {
  const file = prunedLogPath();
  const st = statOf(file);
  if (!st) {
    prunedCache = null;
    return [];
  }
  if (!cacheFresh(file, st)) {
    let raw = '';
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      prunedCache = null;
      return [];
    }
    const byId = new Map<string, PrunedWorkerBatch>();
    let lines = 0;
    for (const line of raw.split('\n')) {
      if (!line) continue;
      lines++;
      try {
        const r = JSON.parse(line) as PrunedWorkerBatch;
        if (r && typeof r.id === 'string' && typeof r.workerId === 'string' && Array.isArray(r.items)) byId.set(r.id, r);
      } catch {
        // a torn line from a crash mid-append: skip it
      }
    }
    let size = st.size;
    let mtimeMs = st.mtimeMs;
    if (lines >= COMPACT_MIN_LINES && lines > byId.size * COMPACT_RATIO) {
      const compacted = compactPrunedLog(file, byId);
      if (compacted) ({ size, mtimeMs } = compacted);
    }
    prunedCache = { file, size, mtimeMs, byId, list: null };
  }
  const cache = prunedCache!;
  cache.list ??= [...cache.byId.values()];
  return [...cache.list];
}

/// Rewrite the log with one line per batch, atomically. Nothing is lost: the
/// last line per id is the one that counts, and that is the one kept.
function compactPrunedLog(file: string, byId: Map<string, PrunedWorkerBatch>): { size: number; mtimeMs: number } | null {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const body = [...byId.values()].map((r) => JSON.stringify(r)).join('\n');
    fs.writeFileSync(tmp, body ? body + '\n' : '', 'utf8');
    fs.renameSync(tmp, file);
    return statOf(file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best-effort
    }
    log('warn', 'orchestrations', `Failed to compact the pruned batch log: ${String(err)}`);
    return null;
  }
}

export function deleteOrchestration(id: string): void {
  try {
    fs.rmSync(pathFor(id), { force: true });
  } catch {
    // best-effort
  }
}

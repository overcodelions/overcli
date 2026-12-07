// Append-only episodic memory for Workers — one JSONL line per event
// (shift worked, candidate proposed, verdict, outcome). The workerEngine
// writes it and feeds a digest of it into every shift-planning turn.

import fs from 'node:fs';
import path from 'node:path';
import { host } from '../host';
import { log } from '../diagnostics';

import type { WorkerJournalEntry } from '../../shared/flows/worker';

// The entry types live in shared (the renderer renders the journal); re-export
// so main-side callers and tests keep importing them from here.
export type { WorkerJournalEntry, WorkerJournalKind } from '../../shared/flows/worker';

/// How much of what happened is kept, PER WORKER. It was one cap on the
/// whole shared file, so a busy worker pushed a quiet one's history out, and
/// with it the rejections that stop it proposing the same thing again.
/// Notes don't count against it and are never trimmed: they are what the
/// worker was told to remember, and go only when someone takes them back.
export const WORKER_JOURNAL_MAX_ENTRIES = 2000;
export const WORKER_JOURNAL_DIGEST_LIMIT = 40;

const COMPACT_BYTES = 1024 * 1024;

function filePath(): string {
  try {
    return path.join(host().dataDir(), 'worker-journal.jsonl');
  } catch {
    return path.join(process.cwd(), '.overcli-test-worker-journal.jsonl');
  }
}

let journalIds: Set<string> | null = null;
/// Parsed alongside the id index. `report()` asks for every worker's entries
/// in one pass, and re-reading + re-parsing the whole shared file N times for
/// N workers is the same file read N times.
let journalEntries: WorkerJournalEntry[] | null = null;
/// The same entries by worker, built when first asked for: a worker's journal
/// is read without going through every other worker's.
let journalByWorker: Map<string, WorkerJournalEntry[]> | null = null;
let appendsSinceCompaction = 0;

function dropIndex(): void {
  journalEntries = null;
  journalIds = null;
  journalByWorker = null;
}

function entriesOf(workerId: string): WorkerJournalEntry[] {
  ensureIndex();
  if (!journalByWorker) {
    // The last line written for an id is the entry.
    const byId = new Map<string, WorkerJournalEntry>();
    for (const entry of journalEntries ?? []) byId.set(entry.id, entry);
    journalByWorker = new Map();
    for (const entry of byId.values()) {
      const list = journalByWorker.get(entry.workerId);
      if (list) list.push(entry);
      else journalByWorker.set(entry.workerId, [entry]);
    }
  }
  return journalByWorker.get(workerId) ?? [];
}

function ensureIndex(): Set<string> {
  if (journalIds) return journalIds;
  const loaded = loadWorkerJournalRaw();
  const entries = maybeCompact(loaded);
  journalEntries = entries;
  journalByWorker = null;
  journalIds = new Set(entries.map((entry) => entry.id));
  return journalIds;
}

/// Idempotent. Appends an entry if it isn't already in the journal. Returns
/// whether this call actually wrote — the engine keys exactly-once side
/// effects (a demotion, a notification) off a first-time append.
export function appendWorkerJournalEntry(entry: WorkerJournalEntry): boolean {
  const ids = ensureIndex();
  if (ids.has(entry.id)) return false;
  try {
    fs.appendFileSync(filePath(), JSON.stringify(entry) + '\n', 'utf-8');
    ids.add(entry.id);
    journalEntries?.push(entry);
    if (journalByWorker) {
      const list = journalByWorker.get(entry.workerId);
      if (list) list.push(entry);
      else journalByWorker.set(entry.workerId, [entry]);
    }
    if (++appendsSinceCompaction >= 200) {
      appendsSinceCompaction = 0;
      dropIndex();
      ensureIndex();
    }
    return true;
  } catch (err) {
    log('error', 'flows.appendWorkerJournalEntry', `failed to append journal entry for ${entry.id}`, err);
    return false;
  }
}

/// Membership only: one yes/no answer, without a worker's entries sorted.
export function hasWorkerJournalEntry(entryId: string): boolean {
  return ensureIndex().has(entryId);
}

/// One worker's entries, newest first, from what is already read: the cost
/// is that worker's entries, not the whole journal's.
export function loadWorkerJournal(workerId: string): WorkerJournalEntry[] {
  return [...entriesOf(workerId)].sort((a, b) => b.at - a.at);
}

/// This is what stops a worker re-proposing what was already turned down.
export function workerRejectedTitles(workerId: string): string[] {
  const titles = loadWorkerJournal(workerId)
    .filter((entry) => entry.kind === 'rejected')
    .map((entry) => entry.title.trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set(titles));
}

export function digestWorkerJournal(workerId: string): string {
  // What someone other than its manager told it waits for the manager: it
  // isn't memory until kept, so no turn reads it.
  const all = loadWorkerJournal(workerId).filter((e) => e.kind !== 'suggested');
  const recent = all.slice(0, WORKER_JOURNAL_DIGEST_LIMIT);
  const olderNotes = all.slice(WORKER_JOURNAL_DIGEST_LIMIT).filter((e) => e.kind === 'note');
  const entries = [...recent, ...olderNotes].sort((a, b) => b.at - a.at);
  if (entries.length === 0) return '';
  return entries
    .map((entry) => `${new Date(entry.at).toISOString().slice(0, 10)} ${entry.kind}: ${entry.title || entry.note || ''}`)
    .join('\n');
}

function loadWorkerJournalRaw(): WorkerJournalEntry[] {
  const p = filePath();
  if (!fs.existsSync(p)) return [];
  let raw = '';
  try {
    raw = fs.readFileSync(p, 'utf-8');
  } catch (err) {
    log('warn', 'flows.loadWorkerJournal', 'failed to read journal', err);
    return [];
  }
  const out: WorkerJournalEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as WorkerJournalEntry;
      if (parsed && typeof parsed.id === 'string') out.push(parsed);
    } catch {
      // skip a corrupt line — the next compaction drops it
    }
  }
  return out;
}

/// Forget everything this worker has done. The journal is one shared file, so
/// this is a filtered rewrite: every OTHER worker's entries survive verbatim.
/// Returns how many entries were dropped, and THROWS if the rewrite could not
/// land: a caller that resets shift numbering on the strength of a clear that
/// silently failed would leave the worker's next shift #1 colliding with the
/// old one's journal id, and idempotent append would drop it on the floor.
///
/// This is the whole of a worker's episodic memory, so it is also what bans
/// re-proposing a rejected title (`workerRejectedTitles`) and what feeds the
/// demotion streak. A reset therefore un-bans old rejections by design — the
/// caller is asking the worker to start fresh, not to keep its grudges. Trust
/// level lives on the worker record and is deliberately left alone: it was the
/// user's explicit act, not a memory.
export function clearWorkerJournal(workerId: string): number {
  const loaded = loadWorkerJournalRaw();
  const kept = loaded.filter((entry) => entry.workerId !== workerId);
  const dropped = loaded.length - kept.length;
  if (dropped === 0) return 0;
  if (!rewrite(kept)) throw new Error('Could not rewrite the worker journal.');
  // The append-dedupe index is keyed by entry id with no worker dimension, so
  // it cannot be filtered in place — drop it and let the next append reload.
  dropIndex();
  return dropped;
}

/// Atomic whole-file replacement, shared by the entry-cap compaction and
/// reset. Returns
/// whether the swap landed — a failed rewrite must leave the index alone.
function rewrite(entries: WorkerJournalEntry[]): boolean {
  const p = filePath();
  const tmp = p + '.tmp';
  try {
    fs.writeFileSync(tmp, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf-8');
    fs.renameSync(tmp, p);
    return true;
  } catch (err) {
    log('warn', 'flows.rewriteWorkerJournal', 'failed to rewrite journal', err);
    return false;
  }
}

/// Returns the entries actually left after compaction — `loaded` itself, byte-
/// for-byte, when nothing needed to shrink. Callers that cache the return
/// value must not cache `loaded` instead: that reflects the pre-compaction
/// file, not what's on disk once this returns.
function maybeCompact(loaded: WorkerJournalEntry[]): WorkerJournalEntry[] {
  const p = filePath();
  let size = 0;
  try {
    size = fs.statSync(p).size;
  } catch {
    return loaded;
  }
  if (size <= COMPACT_BYTES && loaded.length <= WORKER_JOURNAL_MAX_ENTRIES) return loaded;
  // Journal ids are unique by construction, so dedupe alone can never shrink
  // the file — the entry cap is what bounds it, matching SCHEDULE_HISTORY_LIMIT
  // (src/shared/flows/schedule.ts:177). The cap is each worker's own, and a
  // note is kept whatever its age.
  const byId = new Map<string, WorkerJournalEntry>();
  for (const entry of loaded) byId.set(entry.id, entry);
  const sorted = Array.from(byId.values()).sort((a, b) => a.at - b.at);
  const counted = new Map<string, number>();
  const keep = new Array<boolean>(sorted.length).fill(true);
  for (let i = sorted.length - 1; i >= 0; i--) {
    const entry = sorted[i];
    // Nor does what waits for its manager: it is capped where it is taken,
    // and trimming it would lose a question before it was answered.
    if (entry.kind === 'note' || entry.kind === 'suggested') continue;
    const n = (counted.get(entry.workerId) ?? 0) + 1;
    counted.set(entry.workerId, n);
    if (n > WORKER_JOURNAL_MAX_ENTRIES) keep[i] = false;
  }
  const compacted = sorted.filter((_, i) => keep[i]);
  // Nothing to drop: the file stays as it is, not rewritten on every load.
  if (compacted.length === loaded.length) return loaded;
  rewrite(compacted);
  return compacted;
}

/// Forget ONE turn — every entry the projection wrote for a single shift or
/// errand — leaving the rest of this worker's memory, and every other
/// worker's, exactly as it was.
///
/// Matched by `orchestrationId` (which is what `syncOrchestration` stamps on
/// every entry it folds) plus any explicit ids the caller knows about: the
/// shift NOTE for a shift whose planning turn failed carries no batch id,
/// because there is no batch.
///
/// THROWS rather than returning false if the rewrite could not land, for the
/// same reason `clearWorkerJournal` does — a caller that rolls shift numbering
/// back on the strength of a delete that silently failed would have the redo's
/// entries collide with the old ones and be dropped by idempotent append.
export function deleteWorkerJournalEntries(
  workerId: string,
  match: { orchestrationId?: string; ids?: string[] },
): number {
  const ids = new Set(match.ids ?? []);
  const loaded = loadWorkerJournalRaw();
  const kept = loaded.filter(
    (entry) =>
      entry.workerId !== workerId ||
      !(
        (match.orchestrationId !== undefined && entry.orchestrationId === match.orchestrationId) ||
        ids.has(entry.id)
      ),
  );
  const dropped = loaded.length - kept.length;
  if (dropped === 0) return 0;
  if (!rewrite(kept)) throw new Error('Could not rewrite the worker journal.');
  // The append-dedupe index is keyed by entry id with no worker dimension, so
  // it cannot be filtered in place — drop it and let the next append reload.
  // This is what lets a re-run reuse the shift number it just gave back.
  dropIndex();
  return dropped;
}

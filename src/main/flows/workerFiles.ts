// A worker's own directory on disk — its filing cabinet.
//
// Two things live here, and the second is why it is a directory rather than a
// list of run artifacts:
//
//   1. DELIVERABLES the engine files automatically. A flow run's artifacts are
//      deleted with the run (`MAX_RETAINED_RUNS = 50`, checkpoint and all), so
//      a worker's output was on a timer measured in days. Copying the final
//      artifact here at completion is what makes "what did this worker produce
//      last month" answerable at all.
//   2. WHATEVER THE WORKER WRITES ITSELF during a shift or errand. The journal
//      records what happened; this is where the worker keeps what it needs to
//      do the job — a running baseline to diff against, a tally, notes it
//      leaves for its next shift. Memory it can read back, not just a log the
//      user reads.
//
// It lives under userData, not in the project: worker output is not source,
// and a daily-report worker would otherwise litter every repo it touches. It
// survives firing, matching the existing rule that removing a worker removes
// the persona, not its output.

import fs from 'node:fs';
import path from 'node:path';
import { host } from '../host';
import { log } from '../diagnostics';
import { WORKER_ARCHIVE_DIR } from '../../shared/flows/workerCompaction';
import { isSafeIdSegment } from '../../shared/flows/safeId';

/// Biggest file we will read back into the renderer. A worker told to keep a
/// baseline can write something enormous; the list still shows it, but the
/// viewer refuses rather than shipping 40MB over IPC.
export const WORKER_FILE_MAX_BYTES = 2 * 1024 * 1024;

/// Short-lived cache of directory scans, so a Files tab or desk that reads
/// `deliverableFiles` for several items in a row doesn't re-stat the same
/// job folder over and over. Cleared on any write so a fresh delete/archive
/// can't be masked by a stale listing.
const DIR_CACHE_MS = 5000;
const dirCache = new Map<string, { at: number; entries: fs.Dirent[] }>();
function readdirCached(dir: string): fs.Dirent[] {
  const hit = dirCache.get(dir);
  const now = Date.now();
  if (hit && now - hit.at < DIR_CACHE_MS) return hit.entries;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  dirCache.set(dir, { at: now, entries });
  return entries;
}

export interface WorkerFileEntry {
  /// Path relative to the worker's root, POSIX-separated. Doubles as the id.
  name: string;
  /// Absolute path, so the renderer can hand it to the ordinary file preview
  /// instead of a bespoke viewer. Worker files, unlike flow artifacts, are
  /// real files on disk — there is no reason to invent a second way to read
  /// a markdown file.
  path: string;
  bytes: number;
  modifiedAt: number;
}

function workersRoot(): string {
  try {
    return path.join(host().dataDir(), 'worker-files');
  } catch {
    return path.join(process.cwd(), '.overcli-test-worker-files');
  }
}

/// Where every worker's own directory lives — the one place a worker may look
/// around with read-only shell commands on a server that otherwise refuses them.
export function workerFilesRoot(): string {
  return workersRoot();
}

/// The absolute path a worker owns. Handed to the worker in its own prompt, so
/// its flow steps can read and write it with ordinary tools — no mounting into
/// the worktree, no runtime change. The id is a UUID, so it is already safe as
/// a path segment; guard anyway rather than trust a caller.
export function workerFilesDir(workerId: string): string {
  if (!isSafeIdSegment(workerId)) throw new Error(`Unsafe worker id: ${workerId}`);
  return path.join(workersRoot(), workerId);
}

export function ensureWorkerFilesDir(workerId: string): string {
  const dir = workerFilesDir(workerId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/// Everything the worker has, newest first, walking subdirectories — a worker
/// that organises its own notes into folders should not have them vanish from
/// the list because the reader only looked one level deep.
export function listWorkerFiles(workerId: string): WorkerFileEntry[] {
  const root = workerFilesDir(workerId);
  const out: WorkerFileEntry[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // never written to — an empty cabinet, not an error
    }
    for (const entry of entries) {
      // Finder writes .DS_Store into any directory the user browses, and it
      // was showing up in the Files tab as one of the worker's own notes.
      // Nothing a worker files starts with a dot.
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const stat = fs.statSync(full);
        out.push({ name: rel, path: full, bytes: stat.size, modifiedAt: stat.mtimeMs });
      } catch {
        // Raced with a delete; skip it.
      }
    }
  };
  walk(root, '');
  return out.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

/// The absolute path `name` refers to, or null if it leaves the worker's own
/// directory. `name` is caller-supplied and therefore hostile.
///
/// Containment is checked against REAL paths, not lexical ones. `path.resolve`
/// alone answers `../../` correctly and answers a SYMLINK wrongly — and the
/// worker itself can create one, because its own flow steps are handed this
/// directory and a shell. A link named `notes` pointing at `~/.ssh` would pass
/// a lexical check and then be read (or deleted through) as if it were the
/// worker's own file.
///
/// The target's PARENT is realpath'd rather than the target: a symlink in the
/// middle of the path is a way out and must be caught, but a symlink as the
/// final component is a file in this directory — reading it is refused by the
/// `isFile` check below, and deleting it unlinks the link itself, not whatever
/// it points at.
function containedPath(root: string, name: string): string | null {
  const realRoot = realOrSelf(root);
  const target = path.resolve(realRoot, name);
  if (target === realRoot) return null;
  const full = path.join(realOrSelf(path.dirname(target)), path.basename(target));
  return full.startsWith(realRoot + path.sep) ? full : null;
}

/// A path's real form, or the path itself when it does not exist. A directory
/// that isn't there yet cannot be a symlink to anywhere, so the lexical form is
/// sound — and returning null instead would report "outside the worker's
/// files" for a worker that has simply never filed anything.
function realOrSelf(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return target;
  }
}

/// Read one file back, refusing anything that resolves outside the worker's
/// own directory.
/// A worker's file as bytes, for sending as itself (an HTML report, an
/// image), contained the same way as `readWorkerFile`. Null: outside, gone,
/// not a file, or bigger than `maxBytes`.
export function readWorkerFileBytes(workerId: string, name: string, maxBytes: number): Buffer | null {
  const full = containedPath(workerFilesDir(workerId), name);
  if (!full) return null;
  try {
    const stat = fs.statSync(full);
    return stat.isFile() && stat.size <= maxBytes ? fs.readFileSync(full) : null;
  } catch {
    return null;
  }
}

/// The worker's own copy of a file one of its runs left at a workspace or
/// coordinator root: a finished run's loose files are filed under the worker
/// (`fileWorkerDeliverable`), while its answer names where it first wrote them.
/// Only ever a path in this worker's own files; the newest of that name. Null:
/// not such a path, or nothing filed.
export function filedCopyOf(workerId: string, file: string): string | null {
  for (const bucket of ['workspaces', 'coordinators']) {
    const rel = path.relative(path.join(host().dataDir(), bucket), path.resolve(file));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const inRoot = rel.split(path.sep).slice(1);
    if (!inRoot.length) return null;
    const name = safeBase(inRoot.join('/'));
    // In a job's folder: a note the worker keeps at its top level under the
    // same name is not what the run wrote.
    return listWorkerFiles(workerId).find((f) => f.name.includes('/') && path.basename(f.path) === name)?.path ?? null;
  }
  return null;
}

export function readWorkerFile(
  workerId: string,
  name: string,
): { ok: true; body: string } | { ok: false; error: string } {
  const root = workerFilesDir(workerId);
  const full = containedPath(root, name);
  if (!full) {
    return { ok: false, error: 'That path is outside the worker’s files.' };
  }
  try {
    const stat = fs.statSync(full);
    if (!stat.isFile()) return { ok: false, error: 'Not a file.' };
    if (stat.size > WORKER_FILE_MAX_BYTES) {
      return {
        ok: false,
        error: `Too big to preview (${Math.round(stat.size / 1024)}KB). Open it on disk.`,
      };
    }
    return { ok: true, body: fs.readFileSync(full, 'utf-8') };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/// File a finished run's deliverable under the worker. Named for what produced
/// it — `shift-007-…`, `errand-…` — so the directory reads as a work history
/// rather than a pile of ids.
///
/// Never overwrites: if the same name is already there, the copy is skipped.
/// This is called from the journal fold, which re-runs on every orchestration
/// update and at startup, so it has to be idempotent for the same reason the
/// journal's append is.
export function fileWorkerDeliverable(args: {
  workerId: string;
  task: 'shift' | 'errand';
  /// The batch's ledger title — `[Shift 3] Warden` or `[Errand] <what you asked>`.
  label: string;
  title: string;
  at: number;
  /// Every artifact the run produced, in step order. The last is the answer;
  /// the earlier ones are what it was built from — a report that cites
  /// `raw_test_output.md` is not much use with that file deleted alongside the
  /// run, so the whole set comes across together.
  ///
  /// An entry is either a step's recorded output (`body`) or a real file the
  /// run wrote to disk (`sourcePath`), which is copied rather than read: the
  /// run may well have produced a PNG or a PDF, and round-tripping those
  /// through a UTF-8 string would file a corrupted copy.
  artifacts: Array<{ name: string; body?: string; sourcePath?: string }>;
}): { written: boolean; name: string } {
  if (args.artifacts.length === 0) return { written: false, name: '' };
  // A write path too, same as deleteDeliverable/archiveWorkerFiles: without
  // this, the existingJobStem pre-write check below would cache the
  // directory as it looked BEFORE this file lands, and a `deliverableFiles`
  // read moments later (same 5s window) would miss it.
  dirCache.clear();
  const dir = ensureWorkerFilesDir(args.workerId);
  // Compaction may already have archived this job. Check there too before
  // deciding this is new work — otherwise a re-fold (every orchestration
  // update, every startup) would file a second copy at the top level.
  const archiveDir = path.join(dir, WORKER_ARCHIVE_DIR);
  const atRoot = existingJobStem(dir, args);
  const inArchive = atRoot ? null : existingJobStem(archiveDir, args);
  const root = inArchive ? archiveDir : dir;
  const stem = atRoot ?? inArchive ?? deliverableName({ ...args, extension: '' });

  // One artifact is a file; several are a folder, so the supporting material
  // travels with the answer instead of scattering four rows across the list
  // for every run.
  if (args.artifacts.length === 1) {
    const only = args.artifacts[0];
    const name = `${stem}${extensionOf(only.name)}`;
    const result = fileOnce(path.join(root, name), only, name);
    // Clear again after writing: a `deliverableFiles` read moments later must
    // not still see the pre-write listing this call itself just cached.
    dirCache.clear();
    return result;
  }

  const folder = path.join(root, stem);
  let wroteAny = false;
  for (const artifact of args.artifacts) {
    const base = safeBase(artifact.name);
    try {
      fs.mkdirSync(folder, { recursive: true });
    } catch (err) {
      log('error', 'worker-files', `could not create ${stem}`, err);
      return { written: false, name: stem };
    }
    if (fileOnce(path.join(folder, base), artifact, base).written) wroteAny = true;
  }
  // A job that was filed as ONE file and has since grown a second artifact
  // crosses from the file shape to the folder shape. Both are named after the
  // same stem, so without this the old `stem.md` sits beside the new `stem/`
  // holding a stale copy of one thing now inside it — the same job listed
  // twice, and the wrong one newer.
  supersedeSingleFile(root, stem);
  dirCache.clear();
  return { written: wroteAny, name: stem };
}

/// Remove `<stem>.<ext>` now that `<stem>/` holds this job. Only ever called
/// once the folder's writes have gone through, so nothing is dropped on the
/// way to a folder that failed to appear.
function supersedeSingleFile(root: string, stem: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const dot = entry.name.lastIndexOf('.');
    if (dot <= 0 || entry.name.slice(0, dot) !== stem) continue;
    try {
      fs.rmSync(path.join(root, entry.name));
    } catch (err) {
      log('warn', 'worker-files', `could not remove the superseded ${entry.name}`, err);
    }
  }
}

/// The folder (or file stem) this job was ALREADY filed under, if any.
///
/// The fold re-files on every orchestration update and at startup, and it is
/// idempotent by filename — so a change to how the subject is slugged would
/// otherwise re-file every still-retained run under a second name, and the
/// Files tab would show one errand twice.
///
/// Matching is stamp + kind AND one subject being a prefix of the other, not
/// stamp + kind alone: two different jobs can finish inside the same minute,
/// and folding those together would file one run's output into another run's
/// folder — a far worse failure than a duplicate. Every slug change so far has
/// been a truncation of the same cleaned string, which is what makes the
/// prefix test sufficient.
function existingJobStem(
  dir: string,
  args: { task: 'shift' | 'errand'; label: string; title: string; at: number },
): string | null {
  const want = deliverableName({ ...args, extension: '' });
  try {
    for (const entry of readdirCached(dir)) {
      const base = entry.isDirectory()
        ? entry.name
        : entry.name.lastIndexOf('.') > 0
          ? entry.name.slice(0, entry.name.lastIndexOf('.'))
          : entry.name;
      if (base === want) return base;
      // The prefix rule exists ONLY so a name shortened by an older SLUG_MAX
      // still matches. A short slug is never a truncation, so "fix-auth" must
      // not swallow "fix-auth-middleware" — a DIFFERENT job in the same minute.
      const [shorter, longer] = base.length < want.length ? [base, want] : [want, base];
      const shorterSlug = shorter.replace(FILED_DELIVERABLE, '');
      if (
        longer.startsWith(shorter) &&
        longer[shorter.length] === '-' &&
        shorterSlug.length >= TRUNCATED_SLUG_MIN &&
        longer.length - shorter.length <= 8
      ) {
        return base;
      }
    }
  } catch {
    // Nothing filed yet.
  }
  return null;
}

/// Writes when the content is new OR has changed, and never otherwise.
///
/// What the journal fold needs from this is idempotence — it re-runs on every
/// orchestration update and at startup — and comparing content gives that
/// just as well as refusing to overwrite did. Refusing was too strong: a
/// job's output is not settled the moment its last step ends. The run pane's
/// composer goes on talking to the run afterwards ("make that shorter", "add
/// the appendix"), and a cabinet that turned the second version away would
/// keep a draft and file it as the deliverable.
function writeOnce(full: string, body: string, name: string): { written: boolean; name: string } {
  try {
    if (fs.existsSync(full) && fs.readFileSync(full, 'utf-8') === body) return { written: false, name };
    fs.writeFileSync(full, body, 'utf-8');
    return { written: true, name };
  } catch (err) {
    log('error', 'worker-files', `could not file ${name}`, err);
    return { written: false, name };
  }
}

function statOrNull(full: string): fs.Stats | null {
  try {
    return fs.statSync(full);
  } catch {
    return null;
  }
}

/// One artifact, filed however it exists: recorded text gets written, a file
/// on disk gets copied byte for byte. Same write-when-changed rule as
/// `writeOnce` — and a `sourcePath` that has already been cleaned up (the
/// coordinator root is deleted with its run) is not an error, just nothing
/// left to copy.
function fileOnce(
  full: string,
  artifact: { body?: string; sourcePath?: string },
  name: string,
): { written: boolean; name: string } {
  if (artifact.sourcePath) {
    const src = statOrNull(artifact.sourcePath);
    // The run root dies with its run. A source that is gone leaves the copy
    // already in the cabinet as the whole point of having made it.
    if (!src) return { written: false, name };
    const dst = statOrNull(full);
    // A copy is stamped when it was MADE, which is always after the mtime of
    // what it was made from — so "the source is newer" is false immediately
    // after a copy and true only once the run has written to it again. Size
    // catches a same-millisecond rewrite of equal-length content.
    if (dst && dst.size === src.size && src.mtimeMs <= dst.mtimeMs) return { written: false, name };
    try {
      fs.copyFileSync(artifact.sourcePath, full);
      return { written: true, name };
    } catch (err) {
      log('error', 'worker-files', `could not copy ${name}`, err);
      return { written: false, name };
    }
  }
  return writeOnce(full, artifact.body ?? '', name);
}

/// An artifact's own name becomes a filename, so it has to be a safe basename.
function safeBase(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  return cleaned || 'artifact.md';
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot) : '';
  return /^\.[a-z0-9]{1,8}$/i.test(ext) ? ext : '.md';
}

/// The shape `deliverableName` produces. Compaction moves ONLY these: a
/// worker is told to keep baselines, tallies and notes of its own in this
/// directory under names it chooses, and hiding one of those in `archive/`
/// would break the job rather than speed it up.
const FILED_DELIVERABLE = /^\d{4}-\d{2}-\d{2}-\d{4}-(?:shift-\d+|shift|errand)-/;

/// `2026-08-16-1031-errand-why-is-ci-slow.md`
///
/// Date first so the directory sorts chronologically in any file manager and
/// answers "when" without opening anything — these are an archive, and the
/// question you bring to an archive is usually a date.
///
/// Then what produced it, then the subject, and nothing else. The old scheme
/// slugged the whole ledger title into the name, which gave you
/// `shift-shift-3-warden-…`: the word "shift" twice and the worker's own name
/// repeated inside the worker's own directory.
export function deliverableName(args: {
  task: 'shift' | 'errand';
  label: string;
  title: string;
  at: number;
  extension?: string;
}): string {
  const stamp = timestamp(args.at);
  // A shift's number is the only part of its label worth keeping; an errand's
  // subject is already the candidate title.
  const shiftNumber = /\[Shift\s+(\d+)\]/i.exec(args.label)?.[1];
  const kind = args.task === 'shift' && shiftNumber ? `shift-${shiftNumber}` : args.task;
  return `${stamp}-${kind}-${slug(args.title)}${args.extension ?? ''}`;
}

/// Local time, not UTC: the filename is read by a person looking for what
/// happened on their Tuesday morning.
function timestamp(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}`
  );
}

/// A filename-safe subject, cut at a WORD boundary.
///
/// A hard slice mid-word produced `…-payments-parser-test-c`, which reads as a
/// typo rather than an abbreviation and is worse than the shorter honest form.
/// The cut stays a pure truncation of the same cleaned string — see
/// `existingJobStem`, which relies on an older, shorter name still being a
/// prefix of the one this would produce today.
function slug(text: string): string {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) return 'untitled';
  if (cleaned.length <= SLUG_MAX) return cleaned;
  const cut = cleaned.slice(0, SLUG_MAX + 1);
  const lastDash = cut.lastIndexOf('-');
  // No dash in the window means one very long word; keeping the hard cut is
  // better than returning nothing.
  return lastDash > 0 ? cut.slice(0, lastDash) : cleaned.slice(0, SLUG_MAX);
}

const SLUG_MAX = 48;

/// Shortest slug a `SLUG_MAX` truncation can plausibly have produced. A
/// heuristic, not a proof: a legacy truncation shorter than this (its only
/// dash inside the cut window fell early) goes unrecognised. The failure mode
/// is a second folder for the same job, never a merge with an unrelated one —
/// a duplicate, not data loss.
const TRUNCATED_SLUG_MIN = SLUG_MAX - 16;

/// The files a finished item was filed as — the on-disk copies, not the run's
/// artifacts.
///
/// The desk asks for these by the same four facts the filing used, so the
/// naming rule stays in ONE place: the renderer would otherwise have to
/// reproduce `deliverableName` exactly, and any drift between the two would
/// show up as a deliverable that silently refuses to open. Returns empty when
/// nothing was filed (a run that predates filing, or one that produced
/// nothing), which the caller can render honestly rather than as a dead link.
export function deliverableFiles(args: {
  workerId: string;
  task: 'shift' | 'errand';
  label: string;
  title: string;
  at: number;
}): WorkerFileEntry[] {
  const dir = workerFilesDir(args.workerId);
  // Compaction moves filed work into `archive/`; a deliverable link that
  // worked last week has to keep working this week.
  for (const relRoot of ['', WORKER_ARCHIVE_DIR]) {
    const found = deliverablesUnder(relRoot ? path.join(dir, relRoot) : dir, relRoot, args);
    if (found.length > 0) return found;
  }
  return [];
}

function deliverablesUnder(
  root: string,
  relRoot: string,
  args: { task: 'shift' | 'errand'; label: string; title: string; at: number },
): WorkerFileEntry[] {
  // Whatever the job is actually filed under — which for anything filed before
  // a naming change is not what `deliverableName` would produce today.
  const stem = existingJobStem(root, args) ?? deliverableName({ ...args, extension: '' });
  const prefix = relRoot ? `${relRoot}/` : '';
  const folder = path.join(root, stem);
  const out: WorkerFileEntry[] = [];
  try {
    if (fs.existsSync(folder) && fs.statSync(folder).isDirectory()) {
      for (const entry of readdirCached(folder)) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const full = path.join(folder, entry.name);
        const stat = fs.statSync(full);
        out.push({
          name: `${prefix}${stem}/${entry.name}`,
          path: full,
          bytes: stat.size,
          modifiedAt: stat.mtimeMs,
        });
      }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    }
    // A single-artifact run is filed as one file, not a folder — its extension
    // came from the artifact's own name, so look for any of them.
    for (const entry of readdirCached(root)) {
      if (!entry.isFile()) continue;
      if (entry.name !== stem && !entry.name.startsWith(`${stem}.`)) continue;
      const full = path.join(root, entry.name);
      const stat = fs.statSync(full);
      out.push({ name: `${prefix}${entry.name}`, path: full, bytes: stat.size, modifiedAt: stat.mtimeMs });
    }
  } catch {
    // Never filed, or the directory is gone. An empty list is the truth.
  }
  return out;
}

/// Delete one job — a folder and everything in it, or a single loose file.
///
/// Same containment rule as the reader, which also refuses the worker's own
/// root: a `..` that resolved to the parent would otherwise take out every
/// worker's files, and a bare `.` would empty this one's.
/// Empty the worker's filing cabinet — the second half of a memory reset.
/// Removes the directory rather than walking it: `ensureWorkerFilesDir` recreates
/// it on demand, and the worker's prompt already tells it to create the directory
/// if it does not exist. Returns the same recursive file count the Files tab
/// showed before the reset, so the confirmation does not call a folder holding
/// five artifacts "one file".
export function clearWorkerFiles(workerId: string): { ok: true; removed: number } | { ok: false; error: string } {
  const root = workerFilesDir(workerId);
  try {
    if (!fs.existsSync(root)) return { ok: true, removed: 0 };
    const removed = listWorkerFiles(workerId).length;
    fs.rmSync(root, { recursive: true, force: true });
    return { ok: true, removed };
  } catch (err) {
    log('error', 'worker-files', `could not clear files for ${workerId}`, err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function deleteWorkerFile(
  workerId: string,
  name: string,
): { ok: true; removed: string } | { ok: false; error: string } {
  dirCache.clear();
  const root = workerFilesDir(workerId);
  const full = containedPath(root, name);
  if (!full) {
    return { ok: false, error: 'That path is outside the worker’s files.' };
  }
  try {
    if (!fs.existsSync(full)) return { ok: false, error: 'Already gone.' };
    fs.rmSync(full, { recursive: true, force: true });
    return { ok: true, removed: name };
  } catch (err) {
    log('error', 'worker-files', `could not delete ${name}`, err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/// Un-file ONE job — the on-disk copies of a single finished item, addressed
/// by the same four facts that filed them (see `deliverableFiles`, which this
/// is the destructive twin of).
///
/// Looks in `archive/` as well as at the top level, because compaction may
/// already have moved the job: a delete that only swept the top level would
/// report success and leave the output sitting one directory down, which is
/// the one outcome worse than refusing.
///
/// Only the job is removed. Whatever the worker wrote for ITSELF — baselines,
/// tallies, notes for its next shift — is not named by the deliverable scheme
/// and is deliberately left alone: re-running a shift should let it read back
/// what it knew, not amnesia.
export function deleteDeliverable(args: {
  workerId: string;
  task: 'shift' | 'errand';
  label: string;
  title: string;
  at: number;
}): { removed: number } {
  dirCache.clear();
  const root = workerFilesDir(args.workerId);
  let removed = 0;
  for (const relRoot of ['', WORKER_ARCHIVE_DIR]) {
    const base = relRoot ? path.join(root, relRoot) : root;
    const stem = existingJobStem(base, args);
    if (!stem) continue;
    try {
      const folder = path.join(base, stem);
      if (fs.existsSync(folder) && fs.statSync(folder).isDirectory()) {
        removed += countFilesUnder(folder);
        fs.rmSync(folder, { recursive: true, force: true });
        continue;
      }
      // A single-artifact run is one loose file whose extension came from the
      // artifact's own name — same wildcard the reader uses.
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (entry.name !== stem && !entry.name.startsWith(`${stem}.`)) continue;
        fs.rmSync(path.join(base, entry.name), { force: true });
        removed += 1;
      }
    } catch (err) {
      log('error', 'worker-files', `could not un-file ${stem}`, err);
    }
  }
  return { removed };
}

/// How many files a job folder holds, so a delete can report "4 files" rather
/// than "1 folder". Recursive: a run that wrote a subdirectory still filed
/// every file in it.
function countFilesUnder(dir: string): number {
  let count = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) count += countFilesUnder(path.join(dir, entry.name));
      else if (entry.isFile()) count += 1;
    }
  } catch {
    // Raced with a delete; whatever we could not read is already gone.
  }
  return count;
}

/// Move filed deliverables older than `cutoffAt` into `archive/`. Nothing is
/// deleted, and nothing the worker wrote itself is touched.
export function archiveWorkerFiles(workerId: string, cutoffAt: number): { moved: number } {
  dirCache.clear();
  const root = workerFilesDir(workerId);
  if (!fs.existsSync(root)) return { moved: 0 };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { moved: 0 };
  }
  let moved = 0;
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.name === WORKER_ARCHIVE_DIR) continue;
    if (!FILED_DELIVERABLE.test(entry.name)) continue;
    const full = path.join(root, entry.name);
    try {
      if (fs.statSync(full).mtimeMs >= cutoffAt) continue;
      const destDir = path.join(root, WORKER_ARCHIVE_DIR);
      const dest = path.join(destDir, entry.name);
      if (fs.existsSync(dest)) continue;
      fs.mkdirSync(destDir, { recursive: true });
      fs.renameSync(full, dest);
      moved += 1;
    } catch (err) {
      log('warn', 'worker-files', `could not archive ${entry.name}`, err);
    }
  }
  return { moved };
}

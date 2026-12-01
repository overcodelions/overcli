// Snapshot and restore a worktree around a worker's in-place errand, and
// bring a worker's own branch into a thread's worktree.
//
// A snapshot is a commit of everything in the worktree, untracked files
// included (ignored ones aren't), built through a scratch index so the
// user's own index and files are never touched. It sits under
// `refs/overcli/snapshots/` so gc keeps it while it can still be put back:
// its ref goes when it's used, when nothing can use it any more
// (`dropSnapshots`), or once it's two weeks old (`pruneSnapshots`), so the
// untracked files it holds don't stay reachable in `.git` for good.
// Restoring puts HEAD, tracked files and untracked files back as they were;
// the user's changes come back unstaged. Ignored files and
// staged-vs-unstaged state aren't part of it.
//
// Everything here is async: these walk the whole tree, and on a big repo a
// synchronous git call freezes the app's main process.

import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rm, rmdir, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { WorktreeSnapshot } from '../shared/workerMentions';

const execFileAsync = promisify(execFile);

/// The snapshot commit's identity. It's an internal ref nobody pushes, so it
/// shouldn't borrow the user's.
const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: 'overcli',
  GIT_AUTHOR_EMAIL: 'overcli@localhost',
  GIT_COMMITTER_NAME: 'overcli',
  GIT_COMMITTER_EMAIL: 'overcli@localhost',
};

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/// Like `git`, but a non-zero exit is an answer, not an error.
async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

function gitError(e: unknown): string {
  const err = e as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
  const out = `${String(err.stdout ?? '')}\n${String(err.stderr ?? '')}`;
  const line = out.split('\n').map((l) => l.trim()).find((l) => /conflict|error|fatal/i.test(l)) ?? out.trim().split('\n')[0];
  return line?.trim() || err.message || 'git failed';
}

const SNAPSHOT_REFS = 'refs/overcli/snapshots/';

export function snapshotRef(commit: string): string {
  return `${SNAPSHOT_REFS}${commit.slice(0, 12)}`;
}

/// How long a save nobody used is kept.
export const SNAPSHOT_KEEP_MS = 14 * 24 * 60 * 60_000;

/// Drop the saves in this repo older than `keepMs`: an Undo that old is no
/// longer offered as the newest in any thread that's still in use, and each
/// save keeps a copy of every untracked file reachable. Returns how many went.
export async function pruneSnapshots(cwd: string, now: number = Date.now(), keepMs: number = SNAPSHOT_KEEP_MS, except?: string): Promise<number> {
  let listed: string;
  try {
    listed = await git(cwd, ['for-each-ref', '--format=%(refname) %(committerdate:unix)', SNAPSHOT_REFS]);
  } catch {
    return 0;
  }
  let dropped = 0;
  for (const line of listed.split('\n')) {
    const [ref, at] = line.trim().split(' ');
    if (!ref?.startsWith(SNAPSHOT_REFS) || ref === except || !(Number(at) > 0) || now - Number(at) * 1000 < keepMs) continue;
    if (await gitOk(cwd, ['update-ref', '-d', ref])) dropped++;
  }
  return dropped;
}

/// Drop saves nothing can put back any more (superseded by a newer save, or
/// taken for an ask that started nothing). Only ever a ref under
/// `refs/overcli/snapshots/`, whatever is passed.
export async function dropSnapshots(cwd: string, commits: readonly string[]): Promise<{ ok: true; dropped: number }> {
  let dropped = 0;
  for (const commit of new Set(commits)) {
    if (typeof commit !== 'string' || !/^[0-9a-f]{12,64}$/.test(commit)) continue;
    const ref = snapshotRef(commit);
    if ((await gitOk(cwd, ['rev-parse', '-q', '--verify', ref])) && (await gitOk(cwd, ['update-ref', '-d', ref]))) dropped++;
  }
  return { ok: true, dropped };
}

/// The tree of everything in the worktree right now, untracked files
/// included, written through a scratch index in `dir`.
///
/// The scratch index starts as a copy of the repo's own, which already knows
/// each file's size and times: `git add -A` then re-reads only the files
/// that changed since git last looked, as `git status` does. Starting from
/// HEAD's tree instead knows none of that and hashes every file in the
/// worktree, on every save. That is the fallback, for a repo with no index
/// yet or one git won't take a copy of.
///
/// The copy keeps the original's modified time. Git trusts what an index
/// says about a file only if the file is older than the index itself; a
/// copy stamped "now" would look newer than an edit made in the same second
/// git last looked, and a same-sized edit would be saved as unchanged. The
/// time is cut down to the millisecond, never rounded up, for the same
/// reason.
async function worktreeTree(cwd: string, dir: string, head: string): Promise<string> {
  const index = join(dir, 'index');
  const scratch = { GIT_INDEX_FILE: index };
  try {
    const real = resolve(cwd, (await git(cwd, ['rev-parse', '--git-path', 'index'])).trim());
    const written = Math.floor((await stat(real)).mtimeMs) / 1000;
    await copyFile(real, index);
    await utimes(index, written, written);
    await git(cwd, ['add', '-A'], scratch);
    return (await git(cwd, ['write-tree'], scratch)).trim();
  } catch {
    await rm(index, { force: true });
  }
  await git(cwd, ['read-tree', head], scratch);
  await git(cwd, ['add', '-A'], scratch);
  return (await git(cwd, ['write-tree'], scratch)).trim();
}

/// The branch checked out in `cwd` (`refs/heads/…`), or '' when detached.
async function currentBranchRef(cwd: string): Promise<string> {
  try {
    return (await git(cwd, ['symbolic-ref', '-q', 'HEAD'])).trim();
  } catch {
    return '';
  }
}

const shortBranch = (ref: string) => ref.replace(/^refs\/heads\//, '') || 'a detached HEAD';

export async function snapshotWorktree(cwd: string, now: number = Date.now()): Promise<
  | { ok: true; snapshot: WorktreeSnapshot }
  | { ok: false; error: string }
> {
  const dir = await mkdtemp(join(tmpdir(), 'overcli-snapshot-'));
  try {
    const head = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
    const branch = await currentBranchRef(cwd);
    const tree = await worktreeTree(cwd, dir, head);
    const commit = (await git(cwd, ['commit-tree', tree, '-p', head, '-m', 'overcli: worktree before a worker errand'], SNAPSHOT_IDENTITY)).trim();
    await git(cwd, ['update-ref', snapshotRef(commit), commit]);
    // Old saves go as new ones are made, so they never pile up.
    await pruneSnapshots(cwd, now, SNAPSHOT_KEEP_MS, snapshotRef(commit)).catch(() => 0);
    return { ok: true, snapshot: { head, commit, branch, takenAt: now } };
  } catch (e) {
    return { ok: false, error: `Couldn't save the worktree before the errand: ${gitError(e)}` };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/// Remove `dir` and its parents while they're empty, up to (not including) `root`.
async function pruneEmptyDirs(root: string, dir: string): Promise<void> {
  for (let d = dir; d.length > root.length && d.startsWith(root); d = dirname(d)) {
    try {
      await rmdir(d);
    } catch {
      return; // Not empty, or gone already.
    }
  }
}

/// Remove files an errand created, a batch at a time (a generated folder can
/// hold thousands), then the folders that left empty, each looked at once.
async function removeFiles(root: string, files: readonly string[]): Promise<void> {
  const BATCH = 64;
  for (let i = 0; i < files.length; i += BATCH) {
    await Promise.all(files.slice(i, i + BATCH).map((file) => rm(join(root, file), { force: true })));
  }
  // Deepest first, so a folder is empty by the time its parent is tried.
  const dirs = [...new Set(files.map((file) => dirname(join(root, file))))].sort((a, b) => b.length - a.length);
  for (const dir of dirs) await pruneEmptyDirs(root, dir);
}

/// Put the worktree back as `snapshot` saw it. Commits made since are left
/// in the reflog, not deleted; files the errand created are removed.
///
/// Refuses, touching nothing, when the worktree has moved on in a way the
/// snapshot can't speak for: a different branch checked out, or a branch
/// that no longer descends from where the snapshot was taken.
export async function restoreWorktreeSnapshot(cwd: string, snapshot: Pick<WorktreeSnapshot, 'head' | 'commit' | 'branch'>): Promise<
  | { ok: true }
  | { ok: false; error: string }
> {
  const ref = snapshotRef(snapshot.commit);
  try {
    await git(cwd, ['cat-file', '-e', `${snapshot.commit}^{commit}`]);
    if (snapshot.branch !== undefined) {
      const now = await currentBranchRef(cwd);
      if (now !== snapshot.branch) {
        return {
          ok: false,
          error: `This worktree is on ${shortBranch(now)} now, not ${shortBranch(snapshot.branch)} as when it was saved. Switch back first; nothing was changed.`,
        };
      }
    }
    if (!(await gitOk(cwd, ['merge-base', '--is-ancestor', snapshot.head, 'HEAD']))) {
      return {
        ok: false,
        error: `The branch no longer follows on from where it was saved (it was reset or rewritten since), so Undo would lose work. Nothing was changed; the saved state is at ${ref}.`,
      };
    }
  } catch (e) {
    return { ok: false, error: `Couldn't put the worktree back: ${gitError(e)}` };
  }
  try {
    // Files and index to the snapshot first (restores edits, removes tracked
    // files it didn't have), then move the branch and index back to the
    // saved HEAD without touching files, so the edits come back unstaged.
    // In this order a failure part-way never leaves edits gone from disk.
    await git(cwd, ['read-tree', '-u', '--reset', snapshot.commit]);
    await git(cwd, ['reset', '-q', '--mixed', snapshot.head]);
    const kept = new Set((await git(cwd, ['ls-tree', '-r', '--name-only', '-z', snapshot.commit])).split('\0').filter(Boolean));
    const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
    await removeFiles(cwd, untracked.filter((file) => !kept.has(file)));
  } catch (e) {
    return { ok: false, error: `Couldn't fully put the worktree back (${gitError(e)}). The saved state is at ${ref}.` };
  }
  // Used: let gc have it.
  await gitOk(cwd, ['update-ref', '-d', ref]);
  return { ok: true };
}

/// Merge a worker's branch into the thread's worktree. Only onto the branch
/// it was forked from, only on a clean tree, and with the repo's hooks off:
/// a hook the worker edited on its branch must not run as you. A merge that
/// doesn't go cleanly is backed out; if backing out fails too, that's said.
export async function mergeBranchInto(cwd: string, branch: string, expectBranch?: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    if (expectBranch !== undefined) {
      const now = await currentBranchRef(cwd);
      if (now !== `refs/heads/${expectBranch}`) {
        return { ok: false, error: `This worktree is on ${shortBranch(now)}, not ${expectBranch} that ${branch} was made from. Switch back first; nothing was changed.` };
      }
    }
    if ((await git(cwd, ['status', '--porcelain', '--untracked-files=no'])).trim()) {
      return { ok: false, error: 'This worktree has uncommitted changes. Commit or stash them first; nothing was changed.' };
    }
  } catch (e) {
    return { ok: false, error: `Couldn't apply ${branch}: ${gitError(e)}` };
  }
  try {
    await git(cwd, ['-c', 'core.hooksPath=/dev/null', 'merge', '--no-edit', '--no-verify', branch]);
    return { ok: true };
  } catch (e) {
    const error = gitError(e);
    if (await gitOk(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) {
      await gitOk(cwd, ['merge', '--abort']);
      if (await gitOk(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) {
        return {
          ok: false,
          error: `Couldn't apply ${branch} cleanly, and backing the merge out failed too, so this worktree is mid-merge. Run "git merge --abort" in it. (${error})`,
        };
      }
    }
    return { ok: false, error: `Couldn't apply ${branch} cleanly, so nothing changed: ${error}` };
  }
}

/// Whether the worktree has moved on from `snapshot`: new commits, or files
/// (untracked included, ignored not) that differ. Reads through a scratch
/// index, so nothing of the user's is touched.
export async function changedSinceSnapshot(
  cwd: string,
  snapshot: Pick<WorktreeSnapshot, 'head' | 'commit'>,
): Promise<{ ok: true; changed: boolean } | { ok: false; error: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'overcli-snapshot-'));
  try {
    const head = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
    if (head !== snapshot.head) return { ok: true, changed: true };
    const now = await worktreeTree(cwd, dir, head);
    const then = (await git(cwd, ['rev-parse', `${snapshot.commit}^{tree}`])).trim();
    return { ok: true, changed: now !== then };
  } catch (e) {
    return { ok: false, error: gitError(e) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/// Undo only what changed between two saves of the same worktree (a worker's
/// answer), leaving everything else as it is now: the change is reversed as
/// a patch onto the current files, and onto the index too where it was
/// staged. Refuses, touching nothing, when those lines were changed again
/// since and reversing would clash.
export async function revertSnapshotChange(
  cwd: string,
  before: Pick<WorktreeSnapshot, 'commit'>,
  after: Pick<WorktreeSnapshot, 'commit'>,
): Promise<{ ok: true; files: number } | { ok: false; error: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'overcli-revert-'));
  const patch = join(dir, 'change.patch');
  try {
    await git(cwd, ['cat-file', '-e', `${before.commit}^{commit}`]);
    await git(cwd, ['cat-file', '-e', `${after.commit}^{commit}`]);
    // Git writes the patch itself: read into a string here, a file that
    // isn't UTF-8 (Latin-1 source, say) comes back changed, the patch no
    // longer matches the file, and Undo refuses a change it could reverse.
    await git(cwd, ['diff', '--binary', '--full-index', `--output=${patch}`, before.commit, after.commit]);
    if (!(await stat(patch)).size) return { ok: true, files: 0 };
    if (!(await gitOk(cwd, ['apply', '-R', '--check', patch]))) {
      return {
        ok: false,
        error: 'Those lines were changed again since, so undoing them would clash. Nothing was changed.',
      };
    }
    const files = (await git(cwd, ['diff', '--name-only', '-z', before.commit, after.commit])).split('\0').filter(Boolean);
    // Staged too (a worker that ran `git add`): take it out of the index.
    // All of it at once when the index holds the whole change. Otherwise
    // file by file, wherever the index still holds that file's change; a
    // file the worker never staged (a new untracked one) is left out, rather
    // than failing the lot. Only files the index has differently from the
    // first save can hold any of it, so the rest aren't tried: usually
    // nothing was staged, and that is one git call, not two per file.
    if (await gitOk(cwd, ['apply', '-R', '--cached', '--check', patch])) {
      await git(cwd, ['apply', '-R', '--cached', patch]);
    } else {
      const staged = new Set((await git(cwd, ['diff-index', '--cached', '--name-only', '-z', before.commit])).split('\0').filter(Boolean));
      for (const file of files.filter((f) => staged.has(f))) {
        const one = ['apply', '-R', '--cached', `--include=${file}`];
        if (await gitOk(cwd, [...one, '--check', patch])) await git(cwd, [...one, patch]);
      }
    }
    await git(cwd, ['apply', '-R', patch]);
    await gitOk(cwd, ['update-ref', '-d', snapshotRef(before.commit)]);
    await gitOk(cwd, ['update-ref', '-d', snapshotRef(after.commit)]);
    return { ok: true, files: files.length };
  } catch (e) {
    return { ok: false, error: `Couldn't undo the change: ${gitError(e)}` };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

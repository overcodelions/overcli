// Snapshot and restore a worktree around a worker's in-place errand, and
// bring a worker's own branch into a thread's worktree.
//
// A snapshot is a commit of everything in the worktree, untracked files
// included (ignored ones aren't), built through a scratch index so the
// user's own index and files are never touched. It sits under
// `refs/overcli/snapshots/` so gc keeps it until it's used. Restoring puts
// HEAD, tracked files and untracked files back as they were; the user's
// changes come back unstaged. Ignored files and staged-vs-unstaged state
// aren't part of it.
//
// Everything here is async: these walk the whole tree, and on a big repo a
// synchronous git call freezes the app's main process.

import { execFile } from 'node:child_process';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

export function snapshotRef(commit: string): string {
  return `refs/overcli/snapshots/${commit.slice(0, 12)}`;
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
    const scratch = { GIT_INDEX_FILE: join(dir, 'index') };
    await git(cwd, ['read-tree', head], scratch);
    await git(cwd, ['add', '-A'], scratch);
    const tree = (await git(cwd, ['write-tree'], scratch)).trim();
    const commit = (await git(cwd, ['commit-tree', tree, '-p', head, '-m', 'overcli: worktree before a worker errand'], SNAPSHOT_IDENTITY)).trim();
    await git(cwd, ['update-ref', snapshotRef(commit), commit]);
    return { ok: true, snapshot: { head, commit, branch, takenAt: now } };
  } catch (e) {
    return { ok: false, error: `Couldn't save the worktree before the errand: ${gitError(e)}` };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/// Remove `file`'s now-empty parent directories, up to (not including) `root`.
async function pruneEmptyParents(root: string, file: string): Promise<void> {
  for (let d = dirname(join(root, file)); d.length > root.length && d.startsWith(root); d = dirname(d)) {
    try {
      await rmdir(d);
    } catch {
      return; // Not empty, or gone already.
    }
  }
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
    for (const file of untracked) {
      if (kept.has(file)) continue;
      await rm(join(cwd, file), { force: true });
      await pruneEmptyParents(cwd, file);
    }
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
    const scratch = { GIT_INDEX_FILE: join(dir, 'index') };
    await git(cwd, ['read-tree', head], scratch);
    await git(cwd, ['add', '-A'], scratch);
    const now = (await git(cwd, ['write-tree'], scratch)).trim();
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
    const diff = await git(cwd, ['diff', '--binary', '--full-index', before.commit, after.commit]);
    if (!diff.trim()) return { ok: true, files: 0 };
    await writeFile(patch, diff);
    if (!(await gitOk(cwd, ['apply', '-R', '--check', patch]))) {
      return {
        ok: false,
        error: 'Those lines were changed again since, so undoing them would clash. Nothing was changed.',
      };
    }
    // Staged too (a worker that ran `git add`): take it out of the index,
    // file by file, wherever the index still holds that file's change. A
    // file the worker never staged (a new untracked one) is left out, rather
    // than failing the lot.
    const files = (await git(cwd, ['diff', '--name-only', '-z', before.commit, after.commit])).split('\0').filter(Boolean);
    for (const file of files) {
      const one = ['apply', '-R', '--cached', `--include=${file}`];
      if (await gitOk(cwd, [...one, '--check', patch])) await git(cwd, [...one, patch]);
    }
    await git(cwd, ['apply', '-R', patch]);
    await gitOk(cwd, ['update-ref', '-d', snapshotRef(before.commit)]);
    await gitOk(cwd, ['update-ref', '-d', snapshotRef(after.commit)]);
    return { ok: true, files: (diff.match(/^diff --git /gm) ?? []).length };
  } catch (e) {
    return { ok: false, error: `Couldn't undo the change: ${gitError(e)}` };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

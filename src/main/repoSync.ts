// How a project's own checkout stands against its upstream, and the one safe
// way to move it: fast-forward, on the branch it is on or on its default one.
// Chats and in-place runs read whatever is on disk there, so a checkout nobody
// has pulled in a week answers from old code.
//
// Nothing here can lose work. A checkout with edits, or with commits of its
// own, is reported and left alone; there is no merge, rebase or reset. Edits
// are only stashed when asked, and can be put back. An ignored file in the way
// of an incoming one stops the move: git would replace it without a word.

import { isSafeRefName, runGitAsync } from './git';
import type { RepoEdit, RepoFastForwardResult, RepoSwitchResult, RepoSyncStatus } from '../shared/types';

const FETCH_MS = 45_000;
const NO_PROMPT = { GIT_TERMINAL_PROMPT: '0' };

/// Much of this runs on a timer, with no click behind it, so it must not run
/// a command some nested repo's own config names. fsmonitor is one; the flags
/// below keep git from looking inside nested repos at all, which also covers
/// their filters and ssh commands.
const git: typeof runGitAsync = (args, ...rest) => runGitAsync(['-c', 'core.fsmonitor=false', ...args], ...rest);

/// Edits inside a submodule don't count: no move here touches them, and a
/// stash wouldn't take them. A submodule on another commit still does.
const NOT_INSIDE = '--ignore-submodules=dirty';

/// Reads `git status --porcelain=v2 --branch --untracked-files=no`. Untracked
/// files are not counted: a fast-forward never touches them, and git refuses
/// by itself when an incoming file would land on one.
export function parseSyncStatus(out: string): Omit<RepoSyncStatus, 'isRepo' | 'root'> {
  const status = { branch: '', upstream: null as string | null, ahead: 0, behind: 0, changed: 0 };
  let counted = false;
  for (const line of out.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim();
      status.branch = head === '(detached)' ? '' : head;
    } else if (line.startsWith('# branch.upstream ')) {
      status.upstream = line.slice('# branch.upstream '.length).trim();
    } else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) {
        status.ahead = Number(m[1]);
        status.behind = Number(m[2]);
        counted = true;
      }
    } else if (line && !line.startsWith('#')) {
      status.changed++;
    }
  }
  // Configured, but git printed no counts: the remote branch isn't there.
  if (!counted) status.upstream = null;
  return status;
}

export async function repoSyncStatus(args: { cwd: string; fetch?: boolean }): Promise<RepoSyncStatus> {
  const { cwd } = args;
  const top = await git(['rev-parse', '--show-toplevel'], cwd);
  if (top.exitCode !== 0) {
    return { isRepo: false, root: '', branch: '', upstream: null, ahead: 0, behind: 0, changed: 0 };
  }
  let fetchError: string | undefined;
  if (args.fetch) {
    const remotes = await git(['remote'], cwd);
    if (remotes.stdout.trim()) {
      const fetched = await git(['fetch', '--quiet', '--recurse-submodules=no'], cwd, NO_PROMPT, FETCH_MS);
      if (fetched.exitCode !== 0) fetchError = lastLine(fetched.stderr) || "Couldn't reach the remote.";
    }
  }
  // No optional locks: this runs on a timer, and must not hold index.lock
  // while an agent in the same checkout is trying to commit.
  const root = top.stdout.trim();
  const [res, defaultBranch, setAside] = await Promise.all([
    git(['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=no', NOT_INSIDE], cwd),
    remoteDefault(cwd),
    lastSetAside(cwd, root),
  ]);
  const base = {
    isRepo: true,
    root,
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(setAside ? { setAside } : {}),
    ...(fetchError ? { fetchError } : {}),
  };
  if (res.exitCode !== 0) {
    return { ...base, ...parseSyncStatus(''), fetchError: lastLine(res.stderr) || 'git status failed.' };
  }
  return { ...base, ...parseSyncStatus(res.stdout) };
}

/// Move the checked-out branch up to its upstream as last fetched. Local on
/// purpose: it moves exactly the commits the count offered. The state is read
/// again here, since the count on screen may be minutes old.
///
/// `keepEdits` pulls underneath uncommitted changes. Git checks that itself:
/// it refuses, touching nothing, if an incoming commit changes an edited file.
export async function fastForwardRepo(cwd: string, keepEdits = false): Promise<RepoFastForwardResult> {
  const now = await repoSyncStatus({ cwd });
  if (!now.isRepo) return { ok: false, error: 'Not a git repo.' };
  if (!now.branch) return { ok: false, error: 'Not on a branch.' };
  if (!now.upstream) return { ok: false, error: 'No upstream branch.' };
  if (now.changed > 0 && !keepEdits) return { ok: false, error: 'It has uncommitted changes.' };
  if (now.ahead > 0 && now.behind > 0) return { ok: false, error: `It has diverged from ${now.upstream}.` };
  if (now.behind === 0) return { ok: true, moved: 0 };
  // A user's merge.autoStash would turn git's refusal into a conflict.
  const merged = await git(['-c', 'merge.autoStash=false', 'merge', '--ff-only', '--no-overwrite-ignore', '--quiet', '@{upstream}'], cwd, NO_PROMPT);
  if (merged.exitCode !== 0) {
    return { ok: false, error: merged.stderr.trim() || merged.stdout.trim() || 'git refused the fast-forward.' };
  }
  return { ok: true, moved: now.behind };
}

/// What origin says its default is, or main or master if it has one and
/// never said. Undefined when neither: better no offer than a wrong branch.
async function remoteDefault(cwd: string): Promise<string | undefined> {
  const prefix = 'refs/remotes/origin/';
  const res = await git(
    ['for-each-ref', '--format=%(refname) %(symref)', `${prefix}HEAD`, `${prefix}main`, `${prefix}master`],
    cwd,
  );
  const refs = res.stdout.split('\n').map((l) => l.trim().split(' '));
  const said = refs.find(([name]) => name === `${prefix}HEAD`)?.[1];
  if (said?.startsWith(prefix)) {
    // The remote picked this name, and git would read a leading dash as an option.
    const name = said.slice(prefix.length);
    return isSafeRefName(name) ? name : undefined;
  }
  return ['main', 'master'].find((b) => refs.some(([name]) => name === prefix + b));
}

/// Put the checkout on its default branch and bring that up to date with what
/// has been fetched. The branch it leaves stays where it is, commits and all.
/// Never stashes: edits stay put, so a checkout with any is refused.
export async function switchToDefault(cwd: string): Promise<RepoSwitchResult> {
  const now = await repoSyncStatus({ cwd });
  if (!now.isRepo) return { ok: false, error: 'Not a git repo.' };
  // Commits made on a detached HEAD are on no branch to come back to.
  if (!now.branch) return { ok: false, error: 'Not on a branch.' };
  const to = now.defaultBranch;
  if (!to) return { ok: false, error: "Can't tell which branch is the default." };
  if (now.changed > 0) return { ok: false, error: 'It has uncommitted changes.' };
  if (now.branch !== to) {
    const local = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${to}`], cwd);
    // `switch` rather than `checkout`: it won't leave a merge half done, or
    // take the name for a file.
    const args = local.exitCode === 0 ? ['--no-guess', to] : ['-c', to, '--track', `origin/${to}`];
    const moved = await git(['switch', '--no-overwrite-ignore', ...args], cwd, NO_PROMPT);
    if (moved.exitCode !== 0) {
      const said = moved.stderr.trim();
      const held = /already (?:used by worktree|checked out) at '([^']+)'/.exec(said);
      return { ok: false, error: held ? `${to} is checked out in another worktree: ${held[1]}` : said || 'git refused the switch.' };
    }
  }
  // Switched either way: a default branch with commits of its own is left as
  // it is, and the next status says so.
  const pulled = await fastForwardRepo(cwd);
  return { ok: true, from: now.branch, moved: pulled.ok ? pulled.moved : 0 };
}

/// What is keeping the checkout from moving: every tracked change against
/// HEAD, staged or not, and whether the waiting commits touch the same file.
export async function repoEdits(cwd: string): Promise<RepoEdit[]> {
  const [stat, added, incoming] = await Promise.all([
    git(['--no-optional-locks', 'diff', '--numstat', '-z', '--no-renames', NOT_INSIDE, 'HEAD'], cwd),
    git(['--no-optional-locks', 'diff', '--name-only', '-z', '--no-renames', NOT_INSIDE, '--diff-filter=A', 'HEAD'], cwd),
    // Fails without an upstream, which leaves nothing incoming.
    git(['diff', '--name-only', '-z', '--no-renames', 'HEAD...@{upstream}'], cwd),
  ]);
  const isNew = new Set(splitNul(added.stdout));
  const arriving = new Set(splitNul(incoming.stdout));
  return splitNul(stat.stdout).map((line) => {
    const [plus, minus, ...rest] = line.split('\t');
    const path = rest.join('\t');
    const n = (s: string) => (s === '-' ? null : Number(s));
    return { path, added: isNew.has(path), additions: n(plus), deletions: n(minus), incoming: arriving.has(path) };
  });
}

const DIFF_LINES = 400;
/// A minified file is a few lines of a megabyte each.
const LINE_CHARS = 500;

/// One edited file against HEAD, from its first hunk on.
export async function repoEditDiff(cwd: string, path: string): Promise<string> {
  const res = await git(
    ['--no-optional-locks', 'diff', '--no-color', '--no-ext-diff', '--no-renames', NOT_INSIDE, 'HEAD', '--', `:(top,literal)${path}`],
    cwd,
  );
  if (res.exitCode !== 0) return lastLine(res.stderr);
  const lines = res.stdout.trimEnd().split('\n');
  const first = lines.findIndex((l) => l.startsWith('@@'));
  if (first < 0) return lines.filter((l) => !l.startsWith('index ') && !l.startsWith('diff ')).join('\n');
  const hunks = lines.slice(first).map((l) => (l.length > LINE_CHARS ? `${l.slice(0, LINE_CHARS)}… (${l.length - LINE_CHARS} more characters)` : l));
  return hunks.length > DIFF_LINES
    ? [...hunks.slice(0, DIFF_LINES), `${hunks.length - DIFF_LINES} more lines`].join('\n')
    : hunks.join('\n');
}

/// In the stash's message, with the checkout's folder: a repo's worktrees
/// share one stash list. Kept in git, not in the app, so it survives a
/// restart and goes away if the stash is popped by hand.
const SET_ASIDE = 'overcli sync, from ';

async function lastSetAside(cwd: string, root: string): Promise<RepoSyncStatus['setAside']> {
  // Git squeezes runs of whitespace in the message, so compare it squeezed.
  const label = (SET_ASIDE + root).replace(/[ \t\r\n]+/g, ' ').trim();
  const res = await git(['stash', 'list', '--format=%H %gs'], cwd);
  for (const line of res.stdout.split('\n')) {
    const m = /^(\S+) On ([^:]+): (.*)$/.exec(line);
    if (m && m[3] === label) return { stash: m[1], branch: m[2] };
  }
  return undefined;
}

/// Stash the edits, then make the move they were blocking. Untracked files
/// stay where they are; they never blocked it.
export async function stashAndMove(cwd: string, to: 'upstream' | 'default'): Promise<RepoSwitchResult> {
  const now = await repoSyncStatus({ cwd });
  if (!now.isRepo) return { ok: false, error: 'Not a git repo.' };
  if (!now.branch) return { ok: false, error: 'Not on a branch.' };
  if (now.changed === 0) return { ok: false, error: 'There are no edits left to stash.' };
  const stuck = await cannotStash(cwd);
  if (stuck) return { ok: false, error: stuck };
  const pushed = await git(['stash', 'push', '--quiet', '-m', SET_ASIDE + now.root], cwd, NO_PROMPT);
  const stash = (await lastSetAside(cwd, now.root))?.stash;
  if (pushed.exitCode !== 0) return { ok: false, error: lastLine(pushed.stderr) || "Git couldn't stash these edits." };
  if (!stash || stash === now.setAside?.stash) {
    return { ok: false, error: "Can't find the stash git just made. If your edits are gone from the files, look for them with git stash list." };
  }
  const moved = to === 'default' ? await switchToDefault(cwd) : await fastForwardRepo(cwd);
  if (moved.ok) return { ok: true, from: now.branch, moved: moved.moved };
  const back = await putBackEdits(cwd, stash);
  return back.ok ? moved : { ok: false, error: `${moved.error} Your edits are still stashed: ${back.error}` };
}

/// Why these edits wouldn't come back whole from a stash, if they wouldn't.
async function cannotStash(cwd: string): Promise<string | null> {
  const unfinished = [['MERGE_HEAD', 'merge'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']];
  for (const [ref, what] of unfinished) {
    const found = await git(['rev-parse', '--verify', '--quiet', ref], cwd);
    if (found.exitCode === 0) return `A ${what} is in progress here, and stashing would lose track of it. Commit or abort it first.`;
  }
  // The submodule field of a porcelain v2 entry starts with S for one.
  const res = await git(['--no-optional-locks', 'status', '--porcelain=v2', '--untracked-files=no', NOT_INSIDE], cwd);
  const submodule = res.stdout.split('\n').some((l) => /^[12u] \S+ S/.test(l));
  return submodule ? "A submodule is on a different commit, which a stash can't hold. Commit that or put it back first." : null;
}

/// Go back to the branch the edits came from and apply them there. Anything
/// that would leave conflicts in the files is refused with the stash intact.
export async function putBackEdits(cwd: string, stash: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const now = await repoSyncStatus({ cwd });
  if (!now.setAside || now.setAside.stash !== stash) return { ok: false, error: 'That stash is no longer there.' };
  const { branch } = now.setAside;
  if (!now.branch) return { ok: false, error: 'Not on a branch.' };
  if (now.changed > 0) return { ok: false, error: 'It has other uncommitted changes.' };
  const byHand = `git stash apply ${stash.slice(0, 12)}`;
  const there = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], cwd);
  if (there.exitCode !== 0) {
    return { ok: false, error: `The branch ${branch} is gone. Your edits are still stashed: run ${byHand} on the branch you want them on.` };
  }
  if (!(await appliesCleanly(cwd, stash, `refs/heads/${branch}`))) {
    return { ok: false, error: `They conflict with what is on ${branch} now. Run ${byHand} there to merge them by hand.` };
  }
  if (now.branch !== branch) {
    const moved = await git(['switch', '--no-overwrite-ignore', '--no-guess', branch], cwd, NO_PROMPT);
    if (moved.exitCode !== 0) return { ok: false, error: moved.stderr.trim() || `Couldn't switch to ${branch}.` };
  }
  // --index keeps what was staged staged; git refuses it, before changing
  // anything, when that part no longer fits.
  let applied = await git(['stash', 'apply', '--quiet', '--index', stash], cwd, NO_PROMPT);
  if (applied.exitCode !== 0) applied = await git(['stash', 'apply', '--quiet', stash], cwd, NO_PROMPT);
  if (applied.exitCode !== 0) {
    return { ok: false, error: applied.stderr.trim() || "Git couldn't apply them. They are still stashed." };
  }
  // Dropped by position, the only way git takes it, so look it up by hash.
  const list = (await git(['stash', 'list', '--format=%H'], cwd)).stdout.split('\n');
  const at = list.indexOf(stash);
  if (at >= 0) await git(['stash', 'drop', '--quiet', `stash@{${at}}`], cwd);
  return { ok: true };
}

/// Would these edits merge into `onto`? Asked without touching a file.
async function appliesCleanly(cwd: string, stash: string, onto: string): Promise<boolean> {
  const names = async (a: string, b: string) => {
    const res = await git(['diff', '--name-only', '-z', '--no-renames', a, b], cwd);
    return res.exitCode === 0 ? splitNul(res.stdout) : null;
  };
  const [edited, since] = await Promise.all([names(`${stash}^1`, stash), names(`${stash}^1`, onto)]);
  if (!edited || !since) return false;
  if (!edited.some((f) => since.includes(f))) return true;
  // Needs git 2.40. An older one errors, which reads as a conflict: safe.
  const merged = await git(['merge-tree', '--write-tree', `--merge-base=${stash}^1`, onto, stash], cwd);
  return merged.exitCode === 0;
}

function splitNul(out: string): string[] {
  return out.split('\0').filter(Boolean);
}

function lastLine(text: string): string {
  return text.trim().split('\n').pop()?.trim() ?? '';
}

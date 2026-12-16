// Which pushed branch a worker's new run should build on, if any.
//
// A follow-up on a change the server already pushed (the same worker, place
// and ticket) starts on that change's branch, and its push adds to it
// (BranchLander's `continues`), so the open pull request gets the new
// commits instead of a second one opening beside it. Not once the branch is
// merged or gone: then it starts fresh.
//
// Only the server's own records name the branch: the CI watcher's marker for
// a fix it asked for, the branches earlier runs landed, and the watcher's
// record of what it watched. Prose never does: a branch or ticket a prompt
// merely mentions (a duplicate, the ticket it was cloned from, someone
// else's pull request) would push this run's work into that pull request.
//
// A worker may name one of its own, though: a `[continue-branch: …]` marker
// for a branch this worker's runs pushed in this place counts like the CI
// watcher's, so "add that fix to the PR you opened" lands on that PR and not
// on whichever of the ticket's branches was pushed last. And where a ticket
// has several, a pull request number the ask names picks among them.
//
// When a marker's branch can't be used the run is refused, with why: it used
// to fall through to the ticket's newest branch, or a new one, and push the
// work to the wrong place.

import type { FlowRun } from '../../shared/flows/schema';
import type { CiWatch } from './ciWatch';
import { continueBranchesOf } from './ciWatch';
import { LANDED_ARTIFACT, goneFromOrigin, landedBranches } from './landBranches';
import type { ConnectedRepo } from './repos';
import { ticketKey, ticketOf } from './ticketFollowUp';

export interface ContinueBranchDeps {
  repos(): ConnectedRepo[];
  workspaces(): Array<{ rootPath: string; repos: string[] }>;
  runs(): FlowRun[];
  /// What the CI watcher has watched (ciWatch.ts).
  ciWatches(): CiWatch[];
  /// Whether the watcher asked this worker to fix that branch, lately.
  fixAskedOn(workerId: string, branch: string, repos?: string[]): boolean;
  /// Still there on origin, and not merged into the repo's default branch
  /// (branchOpen). Throws when origin can't be asked.
  open(repo: ConnectedRepo, branch: string): Promise<boolean>;
  /// Whether the server's record says this worker's runs pushed that branch
  /// in that repo (prGate's pushers): runs are pruned, the record lasts.
  pushedByWorker?(workerId: string, repo: ConnectedRepo, branch: string): boolean;
  /// Whether this worker works on the team's open pull requests (WorkerCaps.continueOpenPrs).
  mayContinueOpenPrs?(workerId: string): boolean;
  /// Whether the branch has an open pull request in that repo, asked of its host.
  hasOpenPr?(repo: ConnectedRepo, branch: string): Promise<boolean>;
}

/// The ask marks a branch its work can't go on: the run isn't started.
export interface ContinueRefused {
  refused: string;
}

type Git = (args: string[], cwd: string) => Promise<{ ok: true; stdout: string } | { ok: false; error: string }>;

/// Whether a branch is still on origin and not merged into the default one.
/// The fetch decides: after a branch is deleted there, this clone's copy of it
/// stays, and read alone it made a deleted branch look open.
export async function branchOpen(git: Git, repo: Pick<ConnectedRepo, 'path' | 'defaultBranch'>, branch: string): Promise<boolean> {
  const ref = `refs/remotes/origin/${branch}`;
  const fetched = await git(['fetch', '--quiet', 'origin', `+refs/heads/${branch}:${ref}`], repo.path);
  if (!fetched.ok) {
    if (!goneFromOrigin(fetched.error)) throw new Error(`${branch} couldn't be fetched: ${fetched.error.trim().slice(-300)}`);
    // Dropped, so no checkout starts from it either.
    await git(['update-ref', '-d', ref], repo.path);
    return false;
  }
  return !(await git(['merge-base', '--is-ancestor', ref, `refs/remotes/origin/${repo.defaultBranch}`], repo.path)).ok;
}

/// Shared lines by name: a repo's main lines, and git-flow's release, hotfix
/// and support branches, as `release/1.4` or `release-1.4` (`_`, `.` too, with
/// a version after it: `release-notes` is a feature). Work is never pushed
/// straight onto one, whatever pull request it has open (a standing
/// develop → main one, say).
const SHARED_LINE = /^(?:main|master|trunk|develop|development|dev|next|staging|stage|production|prod|qa|uat|integration|(?:release|releases|hotfix|hotfixes|support)(?:\/.+|[-_.]v?\d.*))$/i;

/// An org's own shared lines, beyond the names above: OVERCLI_PROTECTED_BRANCHES,
/// comma-separated, `*` for any run of characters (`stable`, `env-*`, `rc/*`).
export function protectedBranchPatterns(env: NodeJS.ProcessEnv = process.env): RegExp[] {
  return (env.OVERCLI_PROTECTED_BRANCHES ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i'));
}

/// Whether a branch is one a worker's fixes must never be pushed onto in that repo.
export function isSharedLine(repo: Pick<ConnectedRepo, 'defaultBranch'>, branch: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const b = branch.trim().replace(/^refs\/heads\//, '');
  return !b || b === repo.defaultBranch || SHARED_LINE.test(b) || protectedBranchPatterns(env).some((p) => p.test(b));
}

/// The branch to start on, null to start fresh, or why the branch the ask
/// names can't be used. In a workspace, each repo starts on it where it has
/// it, and from its default branch where not.
export async function continueBranchFor(
  args: { projectPath: string; workerId: string; title: string; prompt: string },
  deps: ContinueBranchDeps,
): Promise<string | null | ContinueRefused> {
  const all = deps.repos();
  const ws = deps.workspaces().find((w) => w.rootPath === args.projectPath);
  const repos = ws ? all.filter((r) => ws.repos.includes(r.name)) : all.filter((r) => r.path === args.projectPath);
  if (!repos.length) return null;
  const names = repos.map((r) => r.name);

  // True in one of this place's repos; else the error of one that couldn't say.
  const somewhere = async (is: (r: ConnectedRepo) => Promise<boolean>): Promise<boolean | Error> => {
    const said = await Promise.allSettled(repos.map(is));
    if (said.some((s) => s.status === 'fulfilled' && s.value)) return true;
    const failed = said.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    return failed ? (failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason))) : false;
  };
  // A branch that's still open in one of this place's repos: the first, in
  // the order given, asked about all at once rather than one fetch at a time.
  const firstOpen = async (branches: string[]): Promise<string | null> => {
    const unique = [...new Set(branches)];
    const open = await Promise.all(unique.map((b) => somewhere((r) => deps.open(r, b))));
    for (const [i, o] of open.entries()) {
      if (o === true) return unique[i];
      // It may well be open: taking the next one would be a guess.
      if (o !== false) throw o;
    }
    return null;
  };

  // What this worker's earlier runs pushed here, newest first. A workspace
  // run works in a folder of its own, and a repo run in a worktree of the
  // repo: either way `sourceProjectPath` is the place, and `projectPath`
  // only once the worktree is gone and the run re-pointed.
  const ownRuns = deps
    .runs()
    .filter(
      (r) =>
        r.workerId === args.workerId &&
        (ws ? !!r.workspaceWorktrees?.length : !r.workspaceWorktrees?.length) &&
        (r.sourceProjectPath ?? r.projectPath) === args.projectPath &&
        !!r.artifacts?.[LANDED_ARTIFACT],
    )
    .sort((a, b) => b.createdAt - a.createdAt);
  const pushedBy = (runs: FlowRun[]) => runs.flatMap((r) => landedPulls(r.artifacts![LANDED_ARTIFACT]!.body ?? ''));

  // A branch named outright: a CI fix the watcher asked this worker for, a
  // branch this worker pushed here itself, or, for a worker that looks after
  // the team's pull requests, anyone's that its host says has one open here.
  // A branch other pull requests merge into is fine when it has one of its
  // own: a stack (feature-b onto feature-a) is still feature work. Never a
  // shared line, in any of this place's repos, whoever names it; an org adds
  // its own (OVERCLI_PROTECTED_BRANCHES).
  const mine = (b: string) => deps.fixAskedOn(args.workerId, b, names) || pushedBy(ownRuns).some((p) => p.branch === b) || repos.some((r) => deps.pushedByWorker?.(args.workerId, r, b) === true);
  const refuse = (why: string): ContinueRefused => ({ refused: `Not started, so its work isn't pushed to the wrong place: ${why}` });
  const use = async (branch: string): Promise<string | ContinueRefused> => {
    if (repos.some((r) => isSharedLine(r, branch))) return refuse(`${branch} is a shared branch, and work is never pushed straight onto one.`);
    if (mine(branch)) return (await firstOpen([branch])) ?? refuse(`${branch} is merged or gone.`);
    if (!deps.mayContinueOpenPrs?.(args.workerId) || !deps.hasOpenPr) {
      return refuse(`there's no record of this worker pushing ${branch}. An admin can let it work on other people's with "Push fixes to the team's open pull requests" in its settings.`);
    }
    const hasPr = deps.hasOpenPr;
    const withPr = await somewhere(async (r) => (await deps.open(r, branch)) && (await hasPr(r, branch)));
    if (withPr instanceof Error) throw withPr;
    return withPr ? branch : refuse(`${branch} has no open pull request here, or its host couldn't be asked.`);
  };
  const marked = new Set(continueBranchesOf(`${args.title}\n${args.prompt}`));
  if (marked.size > 1) return refuse(`the ask names more than one branch to push to (${[...marked].join(', ')}), and a run pushes one. Ask for each on its own.`);
  if (marked.size) return use([...marked][0]);

  // Otherwise the ticket its title names, never one its ask only mentions.
  const ticket = ticketKey(args.title);
  if (!ticket) return null;

  // The branches earlier runs for that ticket landed, newest first; one
  // whose pull request the ask names ("onto PR 26439") ahead of the rest.
  const landed = pushedBy(ownRuns.filter((r) => ticketOf(r) === ticket));
  const asked = `${args.title}\n${args.prompt}`;
  const named = landed.filter((p) => p.pr && new RegExp(`(?:#|\\bPR\\s*#?|pull request\\s*#?)${p.pr}\\b`, 'i').test(asked));
  const fromRuns = await firstOpen([...named, ...landed].map((p) => p.branch));
  if (fromRuns) return fromRuns;

  // Runs are pruned after a while, and the watcher keeps what it watched:
  // the branches it saw pushed for that ticket, in these repos.
  const watched = deps
    .ciWatches()
    .filter((w) => w.workerId === args.workerId && names.includes(w.repo) && ticketKey(w.title) === ticket)
    .sort((a, b) => b.startedAt - a.startedAt)
    .map((w) => w.branch);
  return firstOpen(watched);
}

/// Each branch a run's landed artifact names, with its pull request's number
/// where the line links one.
function landedPulls(text: string): Array<{ branch: string; pr?: string }> {
  return text.split('\n').flatMap((line) => {
    const [branch] = landedBranches(line);
    if (!branch) return [];
    const pr = /\/(?:pull-requests|pull|merge_requests)\/(\d+)/.exec(line)?.[1];
    return [pr ? { branch, pr } : { branch }];
  });
}
